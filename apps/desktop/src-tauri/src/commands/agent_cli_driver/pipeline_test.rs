//! Executes the user-configured project test directly inside the approved checkout.

use std::{
    fs::{self, OpenOptions},
    io::Write as _,
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    time::Duration,
};

use chrono::Utc;
use sha2::{Digest, Sha256};
use snapshot_store::pipeline_store::PipelineTestCommand;
use tauri::{AppHandle, Manager};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::{Child, Command},
    sync::oneshot,
};
use uuid::Uuid;

use super::{
    ActiveCliEntry, AgentCliState, AgentCliTurnResult, GRACEFUL_INTERRUPT_TIMEOUT, ProcessLaunch,
    interrupt_then_kill_child, resolved_shell_path_env, wait_for_cli_cancel,
};

const MAX_LOG_BYTES: usize = 24 * 1024;
const MAX_CONTROLLED_REPORT_BYTES: usize = 16 * 1024 * 1024;

/// Complete, controlled report files written outside the task worktree so large
/// test suites never suffer 24 KiB stdout/stderr truncation and never dirty Git.
#[derive(Debug, Clone)]
pub(crate) struct ControlledTestReportCapture {
    pub(crate) run_dir: PathBuf,
    pub(crate) combined_log_path: PathBuf,
    pub(crate) structured_report_path: PathBuf,
    pub(crate) artifacts_dir: PathBuf,
    pub(crate) combined_sha256: String,
    pub(crate) truncated: bool,
}

impl ControlledTestReportCapture {
    fn prepare() -> Result<Self, String> {
        let base = std::env::temp_dir().join("nodal-controlled-test-runs");
        fs::create_dir_all(&base)
            .map_err(|err| format!("controlled_report_io::Unable to prepare report root: {err}"))?;
        let run_dir = base.join(format!("run-{}", Uuid::new_v4().simple()));
        fs::create_dir(&run_dir).map_err(|err| {
            format!("controlled_report_io::Unable to create run directory: {err}")
        })?;
        let artifacts_dir = run_dir.join("artifacts");
        fs::create_dir(&artifacts_dir).map_err(|err| {
            format!("controlled_report_io::Unable to create artifacts directory: {err}")
        })?;
        let combined_log_path = run_dir.join("combined.log");
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&combined_log_path)
            .map_err(|err| format!("controlled_report_io::Unable to create combined log: {err}"))?;
        let structured_report_path = run_dir.join("report.json");
        Ok(Self {
            run_dir,
            combined_log_path,
            structured_report_path,
            artifacts_dir,
            combined_sha256: String::new(),
            truncated: false,
        })
    }

    /// Reads the structured report file if the test runner wrote one; if the structured report path
    /// exists on disk yet is unsafe, empty, oversized, or unreadable UTF-8, this returns an error
    /// and NEVER silently falls back to stdout/combined logs. Only when `report.json` does not exist
    /// does it read the complete controlled combined log (up to 16 MiB).
    pub(crate) fn read_effective_report(&self) -> Result<(String, PathBuf, bool), String> {
        let max_bytes = u64::try_from(MAX_CONTROLLED_REPORT_BYTES).unwrap_or(u64::MAX);
        match fs::symlink_metadata(&self.structured_report_path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(
                        "controlled_report_unsafe::Structured report path is a symlink or non-regular file."
                            .into(),
                    );
                }
                if meta.len() == 0 {
                    return Err(
                        "controlled_report_empty::Structured report file exists but is empty."
                            .into(),
                    );
                }
                if meta.len() > max_bytes {
                    return Err(
                        "controlled_report_too_large::Structured report file exceeds 16 MiB limit."
                            .into(),
                    );
                }
                let text = fs::read_to_string(&self.structured_report_path).map_err(|err| {
                    format!(
                        "controlled_report_unreadable::Structured report file could not be read as UTF-8: {err}"
                    )
                })?;
                if text.trim().is_empty() {
                    return Err(
                        "controlled_report_empty::Structured report file contains only whitespace."
                            .into(),
                    );
                }
                return Ok((text, self.structured_report_path.clone(), false));
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(format!(
                    "controlled_report_io::Unable to inspect structured report file: {err}"
                ));
            }
        }
        let meta = fs::symlink_metadata(&self.combined_log_path).map_err(|err| {
            format!("controlled_report_missing::Controlled combined report missing: {err}")
        })?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(
                "controlled_report_unsafe::Controlled report path is not a regular file.".into(),
            );
        }
        if meta.len() > max_bytes {
            return Err(
                "controlled_report_too_large::Controlled combined report exceeds 16 MiB limit."
                    .into(),
            );
        }
        let text = fs::read_to_string(&self.combined_log_path).map_err(|err| {
            format!("controlled_report_io::Unable to read controlled combined report: {err}")
        })?;
        Ok((text, self.combined_log_path.clone(), self.truncated))
    }

    pub(crate) fn cleanup(&self) {
        let _ = fs::remove_dir_all(&self.run_dir);
    }
}

// Project tests execute arbitrary project code. Keep the user's build toolchain,
// but do not forward agent credentials, CI tokens or launcher overrides.
fn private_environment_key(key: &str) -> bool {
    let key = key.to_ascii_uppercase();
    crate::terminal::shell::is_leaked_launcher_env_key(&key)
        || [
            "_TOKEN",
            "_API_KEY",
            "_SECRET",
            "_PASSWORD",
            "_PRIVATE_KEY",
            "_ACCESS_KEY_ID",
            "_SECRET_ACCESS_KEY",
        ]
        .iter()
        .any(|suffix| key.ends_with(suffix))
        || matches!(
            key.as_str(),
            "SSH_AUTH_SOCK"
                | "GIT_ASKPASS"
                | "GIT_DIR"
                | "GIT_WORK_TREE"
                | "GIT_INDEX_FILE"
                | "GIT_CONFIG_COUNT"
                | "GIT_CONFIG_PARAMETERS"
                | "NPM_CONFIG_USERCONFIG"
        )
}

fn command_in_checkout(config: &PipelineTestCommand, checkout: &Path) -> Command {
    let program = Path::new(&config.program);
    let executable = if program.is_relative() && program.components().count() > 1 {
        checkout.join(program)
    } else {
        program.to_path_buf()
    };
    let mut command = Command::new(executable);
    command
        .args(&config.args)
        .current_dir(checkout)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    if let Some(path) = resolved_shell_path_env() {
        command.env("PATH", path);
    }
    for (key, _) in std::env::vars_os() {
        if key.to_str().is_some_and(private_environment_key) {
            command.env_remove(key);
        }
    }
    command
}

async fn drain_log_with_full(
    mut reader: impl AsyncRead + Unpin,
) -> std::io::Result<(String, Vec<u8>, bool)> {
    let mut chunk = [0; 4096];
    let mut tail = Vec::new();
    let mut full = Vec::new();
    let mut tail_truncated = false;
    let mut full_truncated = false;
    loop {
        let read = reader.read(&mut chunk).await?;
        if read == 0 {
            break;
        }
        let discard = (tail.len() + read).saturating_sub(MAX_LOG_BYTES);
        if discard > 0 {
            tail.drain(..discard);
            tail_truncated = true;
        }
        tail.extend_from_slice(&chunk[..read]);

        if !full_truncated {
            if full.len().saturating_add(read) <= MAX_CONTROLLED_REPORT_BYTES {
                full.extend_from_slice(&chunk[..read]);
            } else {
                let remaining = MAX_CONTROLLED_REPORT_BYTES.saturating_sub(full.len());
                if remaining > 0 {
                    full.extend_from_slice(&chunk[..remaining]);
                }
                full_truncated = true;
            }
        }
    }
    let log = String::from_utf8_lossy(&tail);
    let tail_str = if tail_truncated {
        format!("[Earlier output truncated]\n{log}")
    } else {
        log.into_owned()
    };
    Ok((tail_str, full, full_truncated))
}

struct CollectedTestStreams {
    status: ExitStatus,
    stdout_tail: String,
    stderr_tail: String,
    stdout_full: Vec<u8>,
    stderr_full: Vec<u8>,
    full_truncated: bool,
}

async fn collect_test_full(child: &mut Child) -> std::io::Result<CollectedTestStreams> {
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| std::io::Error::other("No test stdout"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| std::io::Error::other("No test stderr"))?;
    let (status, (stdout_tail, stdout_full, out_trunc), (stderr_tail, stderr_full, err_trunc)) = tokio::try_join!(
        child.wait(),
        drain_log_with_full(stdout),
        drain_log_with_full(stderr)
    )?;
    Ok(CollectedTestStreams {
        status,
        stdout_tail,
        stderr_tail,
        stdout_full,
        stderr_full,
        full_truncated: out_trunc || err_trunc,
    })
}

#[cfg(all(test, unix))]
async fn collect_test(child: &mut Child) -> std::io::Result<(ExitStatus, String, String)> {
    let collected = collect_test_full(child).await?;
    Ok((
        collected.status,
        collected.stdout_tail,
        collected.stderr_tail,
    ))
}

fn persist_controlled_streams(
    capture: &mut ControlledTestReportCapture,
    collected: &CollectedTestStreams,
) -> Result<(), String> {
    let mut combined =
        Vec::with_capacity(collected.stdout_full.len() + collected.stderr_full.len() + 2);
    let out_str = String::from_utf8_lossy(&collected.stdout_full);
    let err_str = String::from_utf8_lossy(&collected.stderr_full);
    let joined = match (out_str.trim().is_empty(), err_str.trim().is_empty()) {
        (true, true) => String::new(),
        (false, true) => out_str.into_owned(),
        (true, false) => err_str.into_owned(),
        (false, false) => format!("{out_str}\n{err_str}"),
    };
    combined.extend_from_slice(joined.as_bytes());
    let mut file = OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(&capture.combined_log_path)
        .map_err(|err| format!("controlled_report_io::Unable to open controlled log: {err}"))?;
    file.write_all(&combined)
        .and_then(|()| file.sync_all())
        .map_err(|err| format!("controlled_report_io::Unable to write controlled log: {err}"))?;
    capture.combined_sha256 = format!("{:x}", Sha256::digest(&combined));
    capture.truncated = collected.full_truncated;
    Ok(())
}

pub(crate) async fn run_configured_test_captured(
    app: &AppHandle,
    request_id: &str,
    worktree_path: &str,
    config: &PipelineTestCommand,
    launch: ProcessLaunch<'_>,
    timeout: Duration,
) -> Result<(AgentCliTurnResult, ControlledTestReportCapture), String> {
    let checkout = crate::file_access::normalize_path(Path::new(worktree_path));
    let mut capture = ControlledTestReportCapture::prepare()?;
    let mut command = command_in_checkout(config, &checkout);
    command
        .env("NODAL_TEST_REPORT_FILE", &capture.structured_report_path)
        .env("NODAL_VERIFICATION_ARTIFACTS_DIR", &capture.artifacts_dir);
    if Path::new(&config.program)
        .file_stem()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.starts_with("python"))
        && let Some(dir) = launch.python_dependency_path().await
    {
        let mut paths = vec![dir];
        if let Some(existing) = std::env::var_os("PYTHONPATH") {
            paths.extend(std::env::split_paths(&existing));
        }
        command.env(
            "PYTHONPATH",
            std::env::join_paths(paths).map_err(|_| "Invalid dependency search path.")?,
        );
    }
    let result = run_tracked_captured(
        app,
        request_id,
        worktree_path,
        command,
        launch,
        timeout,
        &mut capture,
    )
    .await;
    match result {
        Ok(turn) => Ok((turn, capture)),
        Err(err) => {
            capture.cleanup();
            Err(err)
        }
    }
}

pub(crate) async fn run_tracked(
    app: &AppHandle,
    request_id: &str,
    worktree_path: &str,
    command: Command,
    launch: ProcessLaunch<'_>,
    timeout: Duration,
) -> Result<AgentCliTurnResult, String> {
    let mut capture = ControlledTestReportCapture::prepare()?;
    let res = run_tracked_captured(
        app,
        request_id,
        worktree_path,
        command,
        launch,
        timeout,
        &mut capture,
    )
    .await;
    capture.cleanup();
    res
}

async fn run_tracked_captured(
    app: &AppHandle,
    request_id: &str,
    worktree_path: &str,
    mut command: Command,
    launch: ProcessLaunch<'_>,
    timeout: Duration,
    capture: &mut ControlledTestReportCapture,
) -> Result<AgentCliTurnResult, String> {
    let state = app.state::<AgentCliState>();
    let checkout = crate::file_access::normalize_path(Path::new(worktree_path));
    let gate = crate::code_view::managed_worktree::WORKTREE_ACTIVITY_GATE
        .lock()
        .await;
    state.check_worktree_launch(&checkout, true, false)?;
    let _worktree_writer = super::WorktreeWriter::acquire(&checkout, false)?;
    launch.start(app, &checkout, None).await?;
    let mut child = Box::pin(launch.spawn(app, &checkout, &mut command, "project tests")).await?;
    let (cancel_tx, mut cancel_rx) = oneshot::channel();
    let tracked = async {
        launch.record_process(child.id()).await?;
        state.track_turn(
            request_id,
            ActiveCliEntry {
                cancel_tx: Some(cancel_tx),
                worktree_path: checkout,
                background: true,
                read_only: false,
                codex_approvals: None,
            },
        )
    }
    .await;
    let _active = match tracked {
        Ok(active) => active,
        Err(error) => {
            interrupt_then_kill_child(&mut child, Duration::ZERO, true).await;
            return Err(error);
        }
    };
    drop(gate);
    let collected = tokio::select! {
        outcome = tokio::time::timeout(timeout, collect_test_full(&mut child)) => {
            outcome.map_err(|_| "timeout::Project tests timed out.".to_string())
                .and_then(|result| result.map_err(|error| format!("process_failed::Failed to collect project test output: {error}")))
        }
        () = wait_for_cli_cancel(&mut cancel_rx, Some(&launch)) => {
            Err("cancelled::Project tests were cancelled.".to_string())
        }
    };
    let collected = match collected {
        Ok(output) => output,
        Err(error) => {
            interrupt_then_kill_child(&mut child, GRACEFUL_INTERRUPT_TIMEOUT, true).await;
            return Err(error);
        }
    };
    persist_controlled_streams(capture, &collected)?;
    Ok(AgentCliTurnResult {
        request_id: request_id.into(),
        provider_session_id: None,
        content: format!("{}\n{}", collected.stdout_tail, collected.stderr_tail),
        thinking_text: None,
        tools_used: vec![],
        tool_activities: vec![],
        exit_code: collected.status.code(),
        completed_at: Utc::now().to_rfc3339(),
        native_prompt_digest: None,
        native_turn_id: None,
        native_messages: vec![],
        native_approvals: vec![],
        db_graph: None,
    })
}

/// Runs an approved project test command inside an isolated integration worktree,
/// writing full output to a controlled temp report file outside the worktree while
/// returning the bounded 24 KiB log tail for display.
pub(crate) async fn run_bounded_test_command_captured(
    config: &PipelineTestCommand,
    checkout: &Path,
    timeout: Duration,
) -> Result<(Option<i32>, String, ControlledTestReportCapture), String> {
    if config.program.trim().is_empty() || config.program.contains(['\0', '\r', '\n']) {
        return Err("invalid_test_command::Configured test program is invalid.".into());
    }
    let normalized = crate::file_access::normalize_path(checkout);
    let mut capture = ControlledTestReportCapture::prepare()?;
    let mut command = command_in_checkout(config, &normalized);
    command
        .env("NODAL_TEST_REPORT_FILE", &capture.structured_report_path)
        .env("NODAL_VERIFICATION_ARTIFACTS_DIR", &capture.artifacts_dir);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            capture.cleanup();
            return Err(format!("integration_test_spawn_failed::{err}"));
        }
    };
    let collected = match tokio::time::timeout(timeout, collect_test_full(&mut child)).await {
        Ok(Ok(output)) => output,
        Ok(Err(err)) => {
            interrupt_then_kill_child(&mut child, GRACEFUL_INTERRUPT_TIMEOUT, true).await;
            capture.cleanup();
            return Err(format!("integration_test_collect_failed::{err}"));
        }
        Err(_) => {
            interrupt_then_kill_child(&mut child, GRACEFUL_INTERRUPT_TIMEOUT, true).await;
            capture.cleanup();
            return Err("timeout::Milestone integration tests timed out.".into());
        }
    };
    if let Err(err) = persist_controlled_streams(&mut capture, &collected) {
        capture.cleanup();
        return Err(err);
    }
    let combined = match (
        collected.stdout_tail.trim().is_empty(),
        collected.stderr_tail.trim().is_empty(),
    ) {
        (true, true) => {
            if collected.status.success() {
                "Integration tests passed with exit code 0.".to_owned()
            } else {
                format!(
                    "Integration tests failed with exit code {}.",
                    collected.status.code().unwrap_or(-1)
                )
            }
        }
        (false, true) => collected.stdout_tail.trim().to_owned(),
        (true, false) => collected.stderr_tail.trim().to_owned(),
        (false, false) => format!(
            "{}\n{}",
            collected.stdout_tail.trim(),
            collected.stderr_tail.trim()
        ),
    };
    Ok((collected.status.code(), combined, capture))
}

/// Runs an approved project test command inside an isolated integration worktree,
/// reusing P0 environment scrubbing, process-group isolation, bounded 24 KiB log capture,
/// and timeout/kill enforcement (never using unbounded `std::process::Command::output`).
#[cfg(test)]
#[allow(dead_code)]
pub(crate) async fn run_bounded_test_command(
    config: &PipelineTestCommand,
    checkout: &Path,
    timeout: Duration,
) -> Result<(Option<i32>, String), String> {
    let (code, combined, capture) =
        run_bounded_test_command_captured(config, checkout, timeout).await?;
    capture.cleanup();
    Ok((code, combined))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn drops_agent_and_git_authority_but_keeps_build_paths() {
        for name in [
            "OPENAI_API_KEY",
            "github_token",
            "GIT_DIR",
            "AWS_SECRET_ACCESS_KEY",
            "SSH_AUTH_SOCK",
        ] {
            assert!(private_environment_key(name));
        }
        for name in ["PATH", "HOME", "CARGO_HOME", "LANG"] {
            assert!(!private_environment_key(name));
        }
    }

    #[tokio::test]
    async fn captures_real_exit_status_and_output_in_the_checkout() {
        let checkout = tempfile::tempdir().unwrap();
        let config = PipelineTestCommand {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                "printf 'Verdict: PASS\n'; pwd; printf 'assertion failed' >&2; exit 7".into(),
            ],
        };
        let mut child = command_in_checkout(&config, checkout.path())
            .spawn()
            .unwrap();
        let (status, stdout, stderr) = collect_test(&mut child).await.unwrap();
        assert_eq!(status.code(), Some(7));
        assert!(stdout.contains("Verdict: PASS"));
        assert!(
            stdout.contains(
                &checkout
                    .path()
                    .canonicalize()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            )
        );
        assert_eq!(stderr, "assertion failed");
    }
}
