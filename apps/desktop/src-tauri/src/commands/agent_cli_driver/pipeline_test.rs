//! Executes the user-configured project test directly inside the approved checkout.

use std::{
    path::Path,
    process::{ExitStatus, Stdio},
    time::Duration,
};

use chrono::Utc;
use snapshot_store::pipeline_store::PipelineTestCommand;
use tauri::{AppHandle, Manager};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::{Child, Command},
    sync::oneshot,
};

use super::{
    ActiveCliEntry, AgentCliState, AgentCliTurnResult, GRACEFUL_INTERRUPT_TIMEOUT, ProcessLaunch,
    interrupt_then_kill_child, resolved_shell_path_env, wait_for_cli_cancel,
};

const MAX_LOG_BYTES: usize = 24 * 1024;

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

async fn drain_log(mut reader: impl AsyncRead + Unpin) -> std::io::Result<String> {
    let mut chunk = [0; 4096];
    let mut captured = Vec::new();
    let mut truncated = false;
    loop {
        let read = reader.read(&mut chunk).await?;
        if read == 0 {
            break;
        }
        let discard = (captured.len() + read).saturating_sub(MAX_LOG_BYTES);
        if discard > 0 {
            captured.drain(..discard);
            truncated = true;
        }
        captured.extend_from_slice(&chunk[..read]);
    }
    let log = String::from_utf8_lossy(&captured);
    Ok(if truncated {
        format!("[Earlier output truncated]\n{log}")
    } else {
        log.into_owned()
    })
}

async fn collect_test(child: &mut Child) -> std::io::Result<(ExitStatus, String, String)> {
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| std::io::Error::other("No test stdout"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| std::io::Error::other("No test stderr"))?;
    tokio::try_join!(child.wait(), drain_log(stdout), drain_log(stderr))
}

pub(crate) async fn run_configured_test(
    app: &AppHandle,
    request_id: &str,
    worktree_path: &str,
    config: &PipelineTestCommand,
    launch: ProcessLaunch<'_>,
    timeout: Duration,
) -> Result<AgentCliTurnResult, String> {
    let checkout = crate::file_access::normalize_path(Path::new(worktree_path));
    let mut command = command_in_checkout(config, &checkout);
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
    run_tracked(app, request_id, worktree_path, command, launch, timeout).await
}

pub(crate) async fn run_tracked(
    app: &AppHandle,
    request_id: &str,
    worktree_path: &str,
    mut command: Command,
    launch: ProcessLaunch<'_>,
    timeout: Duration,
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
        outcome = tokio::time::timeout(timeout, collect_test(&mut child)) => {
            outcome.map_err(|_| "timeout::Project tests timed out.".to_string())
                .and_then(|result| result.map_err(|error| format!("process_failed::Failed to collect project test output: {error}")))
        }
        () = wait_for_cli_cancel(&mut cancel_rx, Some(&launch)) => {
            Err("cancelled::Project tests were cancelled.".to_string())
        }
    };
    let (status, stdout, stderr) = match collected {
        Ok(output) => output,
        Err(error) => {
            interrupt_then_kill_child(&mut child, GRACEFUL_INTERRUPT_TIMEOUT, true).await;
            return Err(error);
        }
    };
    Ok(AgentCliTurnResult {
        request_id: request_id.into(),
        provider_session_id: None,
        content: format!("{stdout}\n{stderr}"),
        thinking_text: None,
        tools_used: vec![],
        tool_activities: vec![],
        exit_code: status.code(),
        completed_at: Utc::now().to_rfc3339(),
        native_prompt_digest: None,
        native_turn_id: None,
        native_messages: vec![],
        native_approvals: vec![],
    })
}

/// Runs an approved project test command inside an isolated integration worktree,
/// reusing P0 environment scrubbing, process-group isolation, bounded 24 KiB log capture,
/// and timeout/kill enforcement (never using unbounded `std::process::Command::output`).
pub(crate) async fn run_bounded_test_command(
    config: &PipelineTestCommand,
    checkout: &Path,
    timeout: Duration,
) -> Result<(Option<i32>, String), String> {
    if config.program.trim().is_empty() || config.program.contains(['\0', '\r', '\n']) {
        return Err("invalid_test_command::Configured test program is invalid.".into());
    }
    let normalized = crate::file_access::normalize_path(checkout);
    let mut command = command_in_checkout(config, &normalized);
    let mut child = command
        .spawn()
        .map_err(|err| format!("integration_test_spawn_failed::{err}"))?;
    let collected = match tokio::time::timeout(timeout, collect_test(&mut child)).await {
        Ok(Ok(output)) => output,
        Ok(Err(err)) => {
            interrupt_then_kill_child(&mut child, GRACEFUL_INTERRUPT_TIMEOUT, true).await;
            return Err(format!("integration_test_collect_failed::{err}"));
        }
        Err(_) => {
            interrupt_then_kill_child(&mut child, GRACEFUL_INTERRUPT_TIMEOUT, true).await;
            return Err("timeout::Milestone integration tests timed out.".into());
        }
    };
    let (status, stdout, stderr) = collected;
    let combined = match (stdout.trim().is_empty(), stderr.trim().is_empty()) {
        (true, true) => {
            if status.success() {
                "Integration tests passed with exit code 0.".to_owned()
            } else {
                format!(
                    "Integration tests failed with exit code {}.",
                    status.code().unwrap_or(-1)
                )
            }
        }
        (false, true) => stdout.trim().to_owned(),
        (true, false) => stderr.trim().to_owned(),
        (false, false) => format!("{}\n{}", stdout.trim(), stderr.trim()),
    };
    Ok((status.code(), combined))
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
