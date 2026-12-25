//! macOS terminal focus state publisher for external assistant/input integrations (Schema v1).
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::session::PtySession;

const FOCUS_SCHEMA_VERSION: u32 = 1;
#[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
const FOCUS_DIR_NAME: &str = "com.claycosmos.nodalstudio.terminal-focus";
#[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
const FOCUS_FILE_NAME: &str = "focus.json";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalFocusReport {
    pub terminal: String,
    pub session_id: Option<Uuid>,
    pub focused: bool,
    #[serde(default)]
    pub overlay: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct TerminalFocusPayload {
    pub version: u32,
    pub pid: u32,
    pub window: String,
    pub terminal: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tty: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shell_pid: Option<u32>,
    pub focused: bool,
    pub overlay: bool,
}

#[derive(Debug, Default)]
struct FocusTrackerInner {
    closed: bool,
    last_seq: u64,
    active_session_id: Option<Uuid>,
    last_published: Option<TerminalFocusPayload>,
}

pub(crate) struct TerminalFocusTracker {
    seq: AtomicU64,
    inner: Mutex<FocusTrackerInner>,
    #[cfg(test)]
    test_dir: Option<std::path::PathBuf>,
}

impl Default for TerminalFocusTracker {
    fn default() -> Self {
        Self {
            seq: AtomicU64::new(0),
            inner: Mutex::new(FocusTrackerInner::default()),
            #[cfg(test)]
            test_dir: None,
        }
    }
}

impl TerminalFocusTracker {
    #[cfg(test)]
    pub(crate) fn with_test_dir(dir: std::path::PathBuf) -> Self {
        Self {
            seq: AtomicU64::new(0),
            inner: Mutex::new(FocusTrackerInner::default()),
            test_dir: Some(dir),
        }
    }

    pub(crate) fn next_seq(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub(crate) fn apply_report(
        &self,
        seq: u64,
        window: &str,
        report: &TerminalFocusReport,
        sessions: &Mutex<HashMap<Uuid, Arc<PtySession>>>,
    ) -> Result<(), String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "Terminal focus state lock was poisoned.".to_owned())?;
        if inner.closed || seq < inner.last_seq {
            return Ok(());
        }
        inner.last_seq = seq;

        let resolved_session = report.session_id.and_then(|id| {
            sessions
                .lock()
                .ok()
                .and_then(|guard| guard.get(&id).cloned())
        });

        let next = resolve_payload(
            window,
            report,
            resolved_session.as_deref(),
            inner.last_published.as_ref(),
        );
        let Some(payload) = next else {
            return Ok(());
        };

        let next_active_session = payload.focused.then_some(report.session_id).flatten();
        if inner.last_published.as_ref() == Some(&payload) {
            inner.active_session_id = next_active_session;
            return Ok(());
        }

        self.publish_payload(&payload)?;
        inner.active_session_id = next_active_session;
        inner.last_published = Some(payload);
        Ok(())
    }

    pub(crate) fn on_session_ended(&self, session_id: Uuid) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if inner.closed || inner.active_session_id != Some(session_id) {
            return;
        }
        inner.active_session_id = None;
        let Some(prev) = inner.last_published.as_ref() else {
            return;
        };
        if !prev.focused {
            return;
        }
        let payload = TerminalFocusPayload {
            version: FOCUS_SCHEMA_VERSION,
            pid: std::process::id(),
            window: prev.window.clone(),
            terminal: prev.terminal.clone(),
            tty: None,
            shell_pid: None,
            focused: false,
            overlay: prev.overlay,
        };
        if self.publish_payload(&payload).is_ok() {
            inner.last_published = Some(payload);
        }
    }

    pub(crate) fn clear_on_exit(&self) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        inner.closed = true;
        inner.active_session_id = None;
        inner.last_published = None;
        self.remove_published_file();
    }

    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    #[cfg_attr(not(test), allow(clippy::unused_self))]
    fn target_dir(&self) -> std::io::Result<std::path::PathBuf> {
        #[cfg(test)]
        if let Some(dir) = &self.test_dir {
            return Ok(dir.clone());
        }
        Ok(macos_fs::darwin_user_temp_dir()?.join(FOCUS_DIR_NAME))
    }

    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    fn publish_payload(&self, payload: &TerminalFocusPayload) -> Result<(), String> {
        let bytes = serde_json::to_vec(payload)
            .map_err(|error| format!("Failed to serialize terminal focus payload: {error}"))?;
        let dir = self
            .target_dir()
            .map_err(|error| format!("Failed to resolve macOS temp directory: {error}"))?;
        macos_fs::write_private_file_atomic(&dir, FOCUS_FILE_NAME, &bytes)
            .map_err(|error| format!("Failed to publish terminal focus state: {error}"))
    }

    #[cfg(not(all(target_os = "macos", not(feature = "mac-app-store"))))]
    #[allow(clippy::unnecessary_wraps, clippy::unused_self)]
    fn publish_payload(&self, _payload: &TerminalFocusPayload) -> Result<(), String> {
        #[cfg(test)]
        let _ = &self.test_dir;
        Ok(())
    }

    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    fn remove_published_file(&self) {
        if let Ok(dir) = self.target_dir() {
            let _ = macos_fs::remove_private_file(&dir, FOCUS_FILE_NAME);
        }
    }

    #[cfg(not(all(target_os = "macos", not(feature = "mac-app-store"))))]
    #[allow(clippy::unused_self)]
    fn remove_published_file(&self) {}
}

fn resolve_payload(
    window: &str,
    report: &TerminalFocusReport,
    session: Option<&PtySession>,
    previous: Option<&TerminalFocusPayload>,
) -> Option<TerminalFocusPayload> {
    let window_label = non_empty(window)
        .or_else(|| previous.map(|prev| prev.window.as_str()))
        .unwrap_or("main")
        .to_owned();

    let (focused, tty, shell_pid, terminal_id) = if report.focused {
        match (report.session_id, session) {
            (Some(session_id), Some(active_session)) if active_session.is_active() => {
                let (tty, shell_pid) = active_session.focus_metadata();
                (true, tty, shell_pid, Some(session_id.to_string()))
            }
            (Some(_), _) => {
                // Reported session already exited or was removed before IPC arrived.
                let fallback = non_empty(&report.terminal)
                    .or_else(|| previous.map(|prev| prev.terminal.as_str()))
                    .map(ToOwned::to_owned);
                (false, None, None, fallback)
            }
            (None, _) => {
                let fallback = non_empty(&report.terminal).map(ToOwned::to_owned);
                (fallback.is_some(), None, None, fallback)
            }
        }
    } else {
        let fallback = non_empty(&report.terminal)
            .or_else(|| previous.map(|prev| prev.terminal.as_str()))
            .map(ToOwned::to_owned);
        (false, None, None, fallback)
    };

    // Never emit an initial focus file before any terminal has ever been focused.
    let terminal = terminal_id?;
    if !focused && previous.is_none() {
        return None;
    }

    Some(TerminalFocusPayload {
        version: FOCUS_SCHEMA_VERSION,
        pid: std::process::id(),
        window: window_label,
        terminal,
        tty,
        shell_pid,
        focused,
        overlay: report.overlay,
    })
}

fn non_empty(value: &str) -> Option<&str> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then_some(trimmed)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    use uuid::Uuid;

    use super::{TerminalFocusPayload, TerminalFocusReport, TerminalFocusTracker};
    use crate::terminal::session::{PtySession, valid_macos_tty_path};
    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    use crate::terminal::{
        TerminalCwdSource, TerminalInterruptMode, TerminalSessionKind, session::SessionMetadata,
    };

    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    fn test_metadata(kind: TerminalSessionKind) -> SessionMetadata {
        SessionMetadata {
            session_kind: kind,
            cwd_source: TerminalCwdSource::Home,
            interrupt_mode: TerminalInterruptMode::TtySignal,
            job_control: true,
            terminal_home: None,
            authorized_roots: Vec::new(),
            access_guards: Vec::new(),
        }
    }

    #[test]
    fn valid_macos_tty_path_matches_protocol_regex() {
        assert_eq!(
            valid_macos_tty_path(Some("/dev/ttys005".into())),
            Some("/dev/ttys005".to_owned())
        );
        assert_eq!(
            valid_macos_tty_path(Some("/dev/ttysA0".into())),
            Some("/dev/ttysA0".to_owned())
        );
        assert_eq!(valid_macos_tty_path(Some("/dev/ttys".into())), None);
        assert_eq!(valid_macos_tty_path(Some("/dev/pts/0".into())), None);
        assert_eq!(
            valid_macos_tty_path(Some("/dev/ttys005/extra".into())),
            None
        );
        assert_eq!(valid_macos_tty_path(None), None);
    }

    #[test]
    fn skips_initial_unfocused_report_and_deduplicates_identical_updates() {
        let dir = tempfile::tempdir().expect("temp dir");
        let tracker = TerminalFocusTracker::with_test_dir(dir.path().to_path_buf());
        let sessions: Mutex<HashMap<Uuid, Arc<PtySession>>> = Mutex::new(HashMap::new());

        let unfocused = TerminalFocusReport {
            terminal: String::new(),
            session_id: None,
            focused: false,
            overlay: false,
        };
        let seq = tracker.next_seq();
        tracker
            .apply_report(seq, "main", &unfocused, &sessions)
            .expect("initial unfocused should be no-op");
        assert!(!dir.path().join("focus.json").exists());

        let remote_like = TerminalFocusReport {
            terminal: "ssh-term-1".to_owned(),
            session_id: None,
            focused: true,
            overlay: false,
        };
        let seq = tracker.next_seq();
        tracker
            .apply_report(seq, "main", &remote_like, &sessions)
            .expect("publish focused");
        let first = tracker
            .inner
            .lock()
            .expect("lock")
            .last_published
            .clone()
            .expect("should publish");
        assert_eq!(
            first,
            TerminalFocusPayload {
                version: 1,
                pid: std::process::id(),
                window: "main".to_owned(),
                terminal: "ssh-term-1".to_owned(),
                tty: None,
                shell_pid: None,
                focused: true,
                overlay: false,
            }
        );

        // Out-of-order stale report with smaller seq is ignored.
        let stale_blur = TerminalFocusReport {
            terminal: "ssh-term-1".to_owned(),
            session_id: None,
            focused: false,
            overlay: true,
        };
        tracker
            .apply_report(seq - 1, "main", &stale_blur, &sessions)
            .expect("stale seq ignored");
        assert!(
            tracker
                .inner
                .lock()
                .expect("lock")
                .last_published
                .as_ref()
                .is_some_and(|payload| payload.focused && !payload.overlay)
        );
    }

    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    fn spawn_test_pty(kind: TerminalSessionKind) -> (Uuid, Arc<PtySession>) {
        let id = Uuid::new_v4();
        let mut cmd = portable_pty::CommandBuilder::new("/bin/sh");
        cmd.arg("-c");
        cmd.arg("sleep 5");
        let outcome = PtySession::spawn_command(
            id,
            std::env::temp_dir(),
            "sh".to_owned(),
            cmd,
            80,
            24,
            None,
            test_metadata(kind),
            |_| true,
            |_| {},
        )
        .expect("spawn test pty");
        (id, outcome.session)
    }

    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    #[test]
    fn publishes_local_tty_and_clears_on_session_end() {
        let dir = tempfile::tempdir().expect("temp dir");
        let focus_dir = dir.path().join("com.claycosmos.nodalstudio.terminal-focus");
        let tracker = TerminalFocusTracker::with_test_dir(focus_dir.clone());
        let sessions: Mutex<HashMap<Uuid, Arc<PtySession>>> = Mutex::new(HashMap::new());

        let (local_id, local_session) = spawn_test_pty(TerminalSessionKind::Local);
        sessions
            .lock()
            .expect("sessions lock")
            .insert(local_id, Arc::clone(&local_session));

        let seq = tracker.next_seq();
        tracker
            .apply_report(
                seq,
                "main",
                &TerminalFocusReport {
                    terminal: local_id.to_string(),
                    session_id: Some(local_id),
                    focused: true,
                    overlay: false,
                },
                &sessions,
            )
            .expect("publish local focus");

        let focus_file = focus_dir.join("focus.json");
        let raw = std::fs::read_to_string(&focus_file).expect("read focus.json");
        let json: serde_json::Value = serde_json::from_str(&raw).expect("valid json");
        assert_eq!(json["version"], 1);
        assert_eq!(json["pid"], u64::from(std::process::id()));
        assert_eq!(json["window"], "main");
        assert_eq!(json["terminal"], local_id.to_string());
        assert_eq!(json["focused"], true);
        assert_eq!(json["overlay"], false);
        assert!(
            json["tty"]
                .as_str()
                .is_some_and(|tty| tty.starts_with("/dev/ttys"))
        );
        assert!(json["shell_pid"].as_u64().is_some_and(|pid| pid > 1));

        // Ending an unrelated session keeps focus intact.
        tracker.on_session_ended(Uuid::new_v4());
        let raw_after_other = std::fs::read_to_string(&focus_file).expect("read focus.json");
        let json_after_other: serde_json::Value =
            serde_json::from_str(&raw_after_other).expect("valid json");
        assert_eq!(json_after_other["focused"], true);

        // Ending the focused session clears focused, tty, and shell_pid.
        tracker.on_session_ended(local_id);
        let raw_ended = std::fs::read_to_string(&focus_file).expect("read focus.json");
        let json_ended: serde_json::Value = serde_json::from_str(&raw_ended).expect("valid json");
        assert_eq!(json_ended["focused"], false);
        assert!(json_ended.get("tty").is_none());
        assert!(json_ended.get("shell_pid").is_none());

        // A session that has begun closing (even before reaping) must not be reported as focused.
        let _ = local_session.begin_kill();
        let seq = tracker.next_seq();
        tracker
            .apply_report(
                seq,
                "main",
                &TerminalFocusReport {
                    terminal: local_id.to_string(),
                    session_id: Some(local_id),
                    focused: true,
                    overlay: false,
                },
                &sessions,
            )
            .expect("closing session report");
        let raw_closing = std::fs::read_to_string(&focus_file).expect("read focus.json");
        let json_closing: serde_json::Value =
            serde_json::from_str(&raw_closing).expect("valid json");
        assert_eq!(json_closing["focused"], false);
        assert!(json_closing.get("tty").is_none());
        assert!(json_closing.get("shell_pid").is_none());

        local_session.finish_kill();
    }

    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    #[test]
    fn omits_tty_for_ssh_sessions_and_clears_on_exit() {
        let dir = tempfile::tempdir().expect("temp dir");
        let focus_dir = dir.path().join("com.claycosmos.nodalstudio.terminal-focus");
        let tracker = TerminalFocusTracker::with_test_dir(focus_dir.clone());
        let sessions: Mutex<HashMap<Uuid, Arc<PtySession>>> = Mutex::new(HashMap::new());

        let (ssh_id, ssh_session) = spawn_test_pty(TerminalSessionKind::Ssh);
        sessions
            .lock()
            .expect("sessions lock")
            .insert(ssh_id, Arc::clone(&ssh_session));

        let seq = tracker.next_seq();
        tracker
            .apply_report(
                seq,
                "main",
                &TerminalFocusReport {
                    terminal: ssh_id.to_string(),
                    session_id: Some(ssh_id),
                    focused: true,
                    overlay: false,
                },
                &sessions,
            )
            .expect("publish ssh focus");
        let focus_file = focus_dir.join("focus.json");
        let raw_ssh = std::fs::read_to_string(&focus_file).expect("read focus.json");
        let json_ssh: serde_json::Value = serde_json::from_str(&raw_ssh).expect("valid json");
        assert_eq!(json_ssh["focused"], true);
        assert_eq!(json_ssh["terminal"], ssh_id.to_string());
        assert!(json_ssh.get("tty").is_none());
        assert!(json_ssh.get("shell_pid").is_none());

        // Exit removes focus.json and blocks subsequent writes.
        tracker.clear_on_exit();
        assert!(!focus_file.exists());
        let seq = tracker.next_seq();
        tracker
            .apply_report(
                seq,
                "main",
                &TerminalFocusReport {
                    terminal: ssh_id.to_string(),
                    session_id: Some(ssh_id),
                    focused: true,
                    overlay: false,
                },
                &sessions,
            )
            .expect("post-exit no-op");
        assert!(!focus_file.exists());

        ssh_session.kill();
    }
}
