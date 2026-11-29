//! Integrated PTY terminal manager and Tauri IPC commands (non-MAS desktop builds).
mod process;
mod session;
mod shell;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

use crate::code_view::review::ReviewState;
use crate::ops::{
    OpsState, catalog::OpsSshAuth, credentials as ops_credentials, load_host_and_all,
    tunnel::build_ssh_base_args,
};
use session::{PtySession, TerminalStreamEvent};
use shell::{ShellProfile, build_command, list_profiles, resolve_home_dir, resolve_initial_cwd};

const MAX_SESSIONS: usize = 32;

#[derive(Default)]
pub(crate) struct TerminalState {
    sessions: Arc<Mutex<HashMap<Uuid, Arc<PtySession>>>>,
}

impl TerminalState {
    fn get(&self, session_id: Uuid) -> Result<Arc<PtySession>, String> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|_| "Terminal session registry lock was poisoned.".to_owned())?;
        sessions
            .get(&session_id)
            .cloned()
            .ok_or_else(|| format!("Terminal session not found: {session_id}"))
    }

    fn insert(&self, session_id: Uuid, session: Arc<PtySession>) -> Result<(), String> {
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "Terminal session registry lock was poisoned.".to_owned())?;
        if sessions.len() >= MAX_SESSIONS {
            return Err(format!(
                "Maximum number of concurrent terminal sessions ({MAX_SESSIONS}) reached."
            ));
        }
        sessions.insert(session_id, session);
        Ok(())
    }

    fn remove(&self, session_id: Uuid) -> Option<Arc<PtySession>> {
        self.sessions
            .lock()
            .ok()
            .and_then(|mut sessions| sessions.remove(&session_id))
    }

    pub(crate) fn close_all(&self) {
        let drained: Vec<Arc<PtySession>> = self
            .sessions
            .lock()
            .map(|mut sessions| sessions.drain().map(|(_, session)| session).collect())
            .unwrap_or_default();
        for session in drained {
            session.kill();
        }
    }
}

pub(crate) fn close_on_exit(app: &AppHandle) {
    if let Some(state) = app.try_state::<TerminalState>() {
        state.close_all();
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalSpawnInput {
    pub cwd: Option<String>,
    pub relative_path: Option<String>,
    pub shell: Option<String>,
    pub ssh_host_id: Option<Uuid>,
    pub cols: u16,
    pub rows: u16,
    pub env: Option<HashMap<String, String>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalSpawnResult {
    pub session_id: Uuid,
    pub shell_name: String,
    pub initial_cwd: String,
    pub pid: Option<u32>,
}

#[tauri::command]
pub(crate) fn terminal_list_profiles() -> Vec<ShellProfile> {
    list_profiles()
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_spawn(
    app: AppHandle,
    state: State<'_, TerminalState>,
    review: State<'_, ReviewState>,
    ops: State<'_, OpsState>,
    input: TerminalSpawnInput,
    events: Channel<TerminalStreamEvent>,
) -> Result<TerminalSpawnResult, String> {
    {
        let sessions = state
            .sessions
            .lock()
            .map_err(|_| "Terminal session registry lock was poisoned.".to_owned())?;
        if sessions.len() >= MAX_SESSIONS {
            return Err(format!(
                "Maximum number of concurrent terminal sessions ({MAX_SESSIONS}) reached."
            ));
        }
    }

    let session_id = Uuid::new_v4();
    let version = app.package_info().version.to_string();
    let sessions_ref = Arc::clone(&state.sessions);

    let outcome = if let Some(ssh_host_id) = input.ssh_host_id {
        let (host, all_hosts) = load_host_and_all(&app, &ops, ssh_host_id)?;
        let mut args = build_ssh_base_args(&host, &all_hosts, false);
        args.push(format!("{}@{}", host.username, host.host));

        let secret = match host.auth {
            OpsSshAuth::Agent => None,
            OpsSshAuth::PrivateKey | OpsSshAuth::Password => ops_credentials::load_secret(host.id)?,
        };
        let askpass = match secret.as_deref() {
            Some(value) => Some(crate::connection_security::start_ops_askpass(value)?),
            None => None,
        };

        let mut env_map = input.env.unwrap_or_default();
        if let Some(helper) = &askpass {
            env_map.insert(
                "SSH_ASKPASS".to_owned(),
                helper.executable.to_string_lossy().into_owned(),
            );
            env_map.insert("SSH_ASKPASS_REQUIRE".to_owned(), "force".to_owned());
            env_map.insert("DISPLAY".to_owned(), "nodalstudio:0".to_owned());
            env_map.insert("NODAL_SSH_ASKPASS".to_owned(), "1".to_owned());
            env_map.insert(
                "NODAL_SSH_ASKPASS_SOCKET".to_owned(),
                helper.socket.to_string_lossy().into_owned(),
            );
            env_map.insert("NODAL_SSH_ASKPASS_TOKEN".to_owned(), helper.token.clone());
        }

        #[cfg(target_os = "macos")]
        let ssh_program = "/usr/bin/ssh";
        #[cfg(not(target_os = "macos"))]
        let ssh_program = "ssh";

        let cwd = resolve_home_dir();
        let command = build_command(ssh_program, &args, &cwd, &version, Some(&env_map));
        PtySession::spawn_command(
            session_id,
            cwd,
            host.name,
            command,
            input.cols,
            input.rows,
            askpass,
            move |event| events.send(event).is_ok(),
            move |finished_id| {
                if let Ok(mut guard) = sessions_ref.lock() {
                    guard.remove(&finished_id);
                }
            },
        )?
    } else {
        let active_project_root = review.active_project_root();
        let cwd = resolve_initial_cwd(
            input.cwd.as_deref(),
            input.relative_path.as_deref(),
            active_project_root,
        );
        PtySession::spawn(
            session_id,
            cwd,
            input.shell.as_deref(),
            input.cols,
            input.rows,
            &version,
            input.env.as_ref(),
            move |event| events.send(event).is_ok(),
            move |finished_id| {
                if let Ok(mut guard) = sessions_ref.lock() {
                    guard.remove(&finished_id);
                }
            },
        )?
    };

    if let Err(error) = state.insert(session_id, Arc::clone(&outcome.session)) {
        outcome.session.kill();
        return Err(error);
    }

    Ok(TerminalSpawnResult {
        session_id,
        shell_name: outcome.shell_name,
        initial_cwd: outcome.initial_cwd,
        pid: outcome.pid,
    })
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_write(
    state: State<'_, TerminalState>,
    session_id: Uuid,
    data: Vec<u8>,
) -> Result<(), String> {
    let session = state.get(session_id)?;
    session.write(&data)
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_resize(
    state: State<'_, TerminalState>,
    session_id: Uuid,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let session = state.get(session_id)?;
    session.resize(cols, rows)
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_ack(state: State<'_, TerminalState>, session_id: Uuid, bytes: usize) {
    if let Ok(session) = state.get(session_id) {
        session.ack(bytes);
    }
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_kill(state: State<'_, TerminalState>, session_id: Uuid) {
    if let Some(session) = state.remove(session_id) {
        session.kill();
    }
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_get_cwd(
    state: State<'_, TerminalState>,
    session_id: Uuid,
) -> Result<Option<String>, String> {
    let session = state.get(session_id)?;
    Ok(session.current_cwd())
}

#[tauri::command]
pub(crate) fn terminal_open_url(url: &str) -> Result<(), String> {
    process::open_external_url(url)
}

#[cfg(test)]
mod tests {
    use super::session::{FlowControl, HIGH_WATERMARK_BYTES, PtySession, TerminalStreamEvent};
    use super::shell::{expand_tilde, list_profiles, resolve_initial_cwd, shell_display_name};
    use std::path::Path;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use uuid::Uuid;

    #[test]
    fn list_profiles_returns_at_least_one_default() {
        let profiles = list_profiles();
        assert!(!profiles.is_empty());
        assert_eq!(profiles.iter().filter(|p| p.is_default).count(), 1);
    }

    #[test]
    fn resolve_initial_cwd_prefers_requested_then_project_then_home() {
        let temp_a = tempfile::tempdir().expect("tempdir a");
        let temp_b = tempfile::tempdir().expect("tempdir b");
        let sub_dir = temp_b.path().join("Scripts");
        std::fs::create_dir(&sub_dir).expect("create Scripts subdir");
        let nested_file = sub_dir.join("build.sh");
        std::fs::write(&nested_file, "#!/bin/sh\n").expect("create nested file");

        let explicit = resolve_initial_cwd(
            Some(&temp_a.path().to_string_lossy()),
            None,
            Some(temp_b.path().to_path_buf()),
        );
        assert_eq!(explicit, temp_a.path());

        let from_project = resolve_initial_cwd(None, None, Some(temp_b.path().to_path_buf()));
        assert_eq!(from_project, temp_b.path());

        let from_subdir =
            resolve_initial_cwd(None, Some("Scripts"), Some(temp_b.path().to_path_buf()));
        assert_eq!(from_subdir, sub_dir);

        let from_file_uses_parent = resolve_initial_cwd(
            None,
            Some("Scripts/build.sh"),
            Some(temp_b.path().to_path_buf()),
        );
        assert_eq!(from_file_uses_parent, sub_dir);

        let traversal_rejected =
            resolve_initial_cwd(None, Some("../escape"), Some(temp_b.path().to_path_buf()));
        assert_eq!(traversal_rejected, temp_b.path());

        let invalid_falls_back_to_project = resolve_initial_cwd(
            Some("/nonexistent/nodalstudio-terminal-path-xyz"),
            None,
            Some(temp_b.path().to_path_buf()),
        );
        assert_eq!(invalid_falls_back_to_project, temp_b.path());
    }

    #[test]
    fn expand_tilde_handles_home_prefix() {
        let home = Path::new("/Users/tester");
        assert_eq!(expand_tilde("~", home), Path::new("/Users/tester"));
        assert_eq!(
            expand_tilde("~/projects/demo", home),
            Path::new("/Users/tester/projects/demo")
        );
        assert_eq!(expand_tilde("/tmp/demo", home), Path::new("/tmp/demo"));
    }

    #[test]
    fn shell_display_name_extracts_stem() {
        assert_eq!(shell_display_name("/bin/zsh"), "zsh");
        assert_eq!(shell_display_name("/usr/bin/bash"), "bash");
    }

    #[test]
    fn flow_control_tracks_watermarks_and_wakes_on_ack() {
        let flow = Arc::new(FlowControl::new());
        flow.record_sent(HIGH_WATERMARK_BYTES);
        assert_eq!(flow.unacked_bytes(), HIGH_WATERMARK_BYTES);

        let flow_clone = Arc::clone(&flow);
        let waiter = std::thread::spawn(move || flow_clone.wait_for_capacity());
        std::thread::sleep(Duration::from_millis(20));
        flow.acknowledge(HIGH_WATERMARK_BYTES);

        assert!(waiter.join().expect("waiter thread"));
        assert_eq!(flow.unacked_bytes(), 0);
    }

    #[test]
    fn pty_session_spawns_echoes_resizes_and_exits() {
        let temp = tempfile::tempdir().expect("tempdir");
        let output = Arc::new(Mutex::new(Vec::<u8>::new()));
        let exited = Arc::new(Mutex::new(false));
        let output_sink = Arc::clone(&output);
        let exited_sink = Arc::clone(&exited);

        let outcome = PtySession::spawn(
            Uuid::new_v4(),
            temp.path().to_path_buf(),
            Some("/bin/sh"),
            80,
            24,
            "1.7.3",
            None,
            move |event| {
                match event {
                    TerminalStreamEvent::Data { bytes, .. } => {
                        if let Ok(mut buf) = output_sink.lock() {
                            buf.extend_from_slice(&bytes);
                        }
                    }
                    TerminalStreamEvent::Exit { .. } => {
                        if let Ok(mut flag) = exited_sink.lock() {
                            *flag = true;
                        }
                    }
                    TerminalStreamEvent::Error { .. } => {}
                }
                true
            },
            |_| {},
        )
        .expect("spawn /bin/sh PTY");

        outcome.session.resize(100, 30).expect("resize PTY");
        outcome
            .session
            .write(b"echo NODAL_PTY_OK\nexit\n")
            .expect("write to PTY");

        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let done = exited.lock().is_ok_and(|g| *g);
            if done {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }

        let captured = String::from_utf8_lossy(&output.lock().expect("output lock")).into_owned();
        assert!(
            captured.contains("NODAL_PTY_OK"),
            "expected echoed token in PTY output, got: {captured:?}"
        );
        outcome.session.kill();
    }
}
