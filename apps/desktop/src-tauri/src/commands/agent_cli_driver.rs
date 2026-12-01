//! Structured streaming CLI driver for locally installed coding agents
//! (`claude`, `codex`, `opencode`) — reuses local subscriptions with zero API keys.

#[cfg(not(feature = "mac-app-store"))]
use chrono::Utc;
use serde::{Deserialize, Serialize};
#[cfg(not(feature = "mac-app-store"))]
use std::collections::HashMap;
#[cfg(not(feature = "mac-app-store"))]
use std::path::Path;
#[cfg(not(feature = "mac-app-store"))]
use std::process::Stdio;
#[cfg(not(feature = "mac-app-store"))]
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, State};
#[cfg(not(feature = "mac-app-store"))]
use tauri::{Emitter, Manager};
#[cfg(not(feature = "mac-app-store"))]
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
#[cfg(not(feature = "mac-app-store"))]
use tokio::sync::oneshot;

use super::agent_tools::AgentNativeToolKind;
#[cfg(not(feature = "mac-app-store"))]
use super::agent_tools::{resolve_native_tool_binary, resolved_shell_path_env};
use crate::AppState;
#[cfg(not(feature = "mac-app-store"))]
use crate::effective_settings;

#[cfg(not(feature = "mac-app-store"))]
const CLI_TURN_EVENT_NAME: &str = "agent-cli-turn-event";
#[cfg(not(feature = "mac-app-store"))]
const MAX_STDERR_BYTES: usize = 16 * 1024;
#[cfg(any(test, not(feature = "mac-app-store")))]
const MAX_SESSION_ID_LEN: usize = 128;

#[derive(Default)]
pub(crate) struct AgentCliState {
    #[cfg(not(feature = "mac-app-store"))]
    active: Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>,
}

#[cfg(not(feature = "mac-app-store"))]
struct ActiveTurnGuard {
    active: Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>,
    request_id: String,
}

#[cfg(not(feature = "mac-app-store"))]
impl Drop for ActiveTurnGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.active.lock() {
            guard.remove(&self.request_id);
        }
    }
}

pub(crate) fn close_on_exit(app: &AppHandle) {
    #[cfg(not(feature = "mac-app-store"))]
    if let Some(state) = app.try_state::<AgentCliState>()
        && let Ok(mut guard) = state.active.lock()
    {
        for (_, tx) in guard.drain() {
            let _ = tx.send(());
        }
    }
    #[cfg(feature = "mac-app-store")]
    let _ = app;
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunAgentCliTurnInput {
    pub request_id: String,
    pub tool: AgentNativeToolKind,
    pub worktree_path: String,
    pub prompt: String,
    pub provider_session_id: Option<String>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentCliEventPayload {
    pub request_id: String,
    pub kind: String, // "session" | "delta" | "tool" | "done" | "error"
    pub text: Option<String>,
    pub tool_name: Option<String>,
    pub provider_session_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentCliTurnResult {
    pub request_id: String,
    pub provider_session_id: Option<String>,
    pub content: String,
    pub exit_code: Option<i32>,
    pub completed_at: String,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn delta_event(request_id: &str, text: String) -> AgentCliEventPayload {
    AgentCliEventPayload {
        request_id: request_id.into(),
        kind: "delta".into(),
        text: Some(text),
        tool_name: None,
        provider_session_id: None,
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn tool_event(request_id: &str, tool_name: String) -> AgentCliEventPayload {
    AgentCliEventPayload {
        request_id: request_id.into(),
        kind: "tool".into(),
        text: None,
        tool_name: Some(tool_name),
        provider_session_id: None,
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn validate_provider_session_id(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SESSION_ID_LEN {
        return Err("invalid_input::Invalid provider session ID length.".into());
    }
    if trimmed.starts_with('-') {
        return Err("invalid_input::Provider session ID cannot start with '-'.".into());
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | ':' | '-'))
    {
        return Err("invalid_input::Provider session ID contains unsupported characters.".into());
    }
    Ok(trimmed)
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn build_cli_args(
    tool: AgentNativeToolKind,
    prompt: &str,
    provider_session_id: Option<&str>,
) -> Result<Vec<String>, String> {
    let validated_sid = match provider_session_id {
        Some(raw) if !raw.trim().is_empty() => Some(validate_provider_session_id(raw)?),
        _ => None,
    };
    let mut args: Vec<String> = Vec::new();
    match tool {
        AgentNativeToolKind::ClaudeCode => {
            args.extend([
                "-p".into(),
                "--output-format".into(),
                "stream-json".into(),
                "--verbose".into(),
            ]);
            if let Some(sid) = validated_sid {
                args.extend(["--resume".into(), sid.into()]);
            }
            args.extend(["--".into(), prompt.into()]);
        }
        AgentNativeToolKind::Codex => {
            args.push("exec".into());
            if let Some(sid) = validated_sid {
                args.extend(["resume".into(), "--json".into(), sid.into()]);
            } else {
                args.extend(["--json".into(), "--skip-git-repo-check".into()]);
            }
            args.extend(["--".into(), prompt.into()]);
        }
        AgentNativeToolKind::Opencode => {
            args.extend(["run".into(), "--format".into(), "json".into()]);
            if let Some(sid) = validated_sid {
                args.extend(["--session".into(), sid.into()]);
            }
            args.extend(["--".into(), prompt.into()]);
        }
        AgentNativeToolKind::Antigravity => {
            args.extend(["--output-format".into(), "stream-json".into()]);
            if let Some(sid) = validated_sid {
                args.extend(["--resume".into(), sid.into()]);
            }
            args.push(format!("-p={prompt}"));
        }
    }
    Ok(args)
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn parse_claude_json(
    request_id: &str,
    val: &serde_json::Value,
    events: &mut Vec<AgentCliEventPayload>,
) {
    let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if kind == "content_block_delta"
        && let Some(text) = val
            .get("delta")
            .and_then(|d| d.get("text"))
            .and_then(|t| t.as_str())
        && !text.is_empty()
    {
        events.push(delta_event(request_id, text.into()));
    } else if kind == "assistant"
        && let Some(items) = val
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(|c| c.as_array())
    {
        for item in items {
            let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if item_type == "text"
                && let Some(text) = item.get("text").and_then(|v| v.as_str())
                && !text.is_empty()
            {
                events.push(delta_event(request_id, text.into()));
            } else if item_type == "tool_use"
                && let Some(name) = item.get("name").and_then(|v| v.as_str())
            {
                events.push(tool_event(request_id, name.into()));
            }
        }
    } else if kind == "result"
        && let Some(result_text) = val.get("result").and_then(|v| v.as_str())
        && !result_text.is_empty()
    {
        events.push(AgentCliEventPayload {
            request_id: request_id.into(),
            kind: "done".into(),
            text: Some(result_text.into()),
            tool_name: None,
            provider_session_id: None,
        });
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn parse_codex_json(
    request_id: &str,
    val: &serde_json::Value,
    events: &mut Vec<AgentCliEventPayload>,
) {
    let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if kind == "item.completed"
        && let Some(item) = val.get("item")
    {
        let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if (item_type == "agent_message" || item_type == "message")
            && let Some(text) = item.get("text").and_then(|v| v.as_str())
            && !text.is_empty()
        {
            events.push(delta_event(request_id, format!("{text}\n")));
        } else if matches!(
            item_type,
            "command_execution" | "mcp_tool_call" | "file_change" | "web_search"
        ) {
            let label = item
                .get("command")
                .or_else(|| item.get("tool"))
                .and_then(|v| v.as_str())
                .unwrap_or(item_type);
            events.push(tool_event(request_id, label.chars().take(60).collect()));
        }
    } else if kind == "item.started"
        && let Some(item) = val.get("item")
    {
        let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if matches!(
            item_type,
            "command_execution" | "mcp_tool_call" | "file_change" | "web_search"
        ) {
            let label = item
                .get("command")
                .or_else(|| item.get("tool"))
                .and_then(|v| v.as_str())
                .unwrap_or(item_type);
            events.push(tool_event(request_id, label.chars().take(60).collect()));
        }
    } else if kind == "error" || kind == "turn.failed" {
        let msg = val
            .get("message")
            .or_else(|| val.get("error").and_then(|e| e.get("message")))
            .and_then(|v| v.as_str())
            .unwrap_or("Codex turn failed.");
        events.push(AgentCliEventPayload {
            request_id: request_id.into(),
            kind: "error".into(),
            text: Some(msg.into()),
            tool_name: None,
            provider_session_id: None,
        });
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn parse_opencode_json(
    request_id: &str,
    val: &serde_json::Value,
    events: &mut Vec<AgentCliEventPayload>,
) {
    if let Some(part) = val.get("part") {
        let part_type = part.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if part_type == "text"
            && let Some(text) = part.get("text").and_then(|v| v.as_str())
            && !text.is_empty()
        {
            events.push(delta_event(request_id, text.into()));
        } else if part_type == "tool"
            && let Some(name) = part.get("tool").and_then(|v| v.as_str())
        {
            events.push(tool_event(request_id, name.into()));
        }
    } else if let Some(text) = val.get("text").and_then(|v| v.as_str())
        && !text.is_empty()
    {
        events.push(delta_event(request_id, text.into()));
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn parse_antigravity_json(
    request_id: &str,
    val: &serde_json::Value,
    events: &mut Vec<AgentCliEventPayload>,
) {
    let Some(event_name) = val.get("event").and_then(|v| v.as_str()) else {
        parse_claude_json(request_id, val, events);
        return;
    };

    if event_name == "step_update" {
        let step = val.get("step_update").unwrap_or(val);
        let step_type = step.get("step_type").and_then(|v| v.as_str()).unwrap_or("");
        if step_type != "user_input"
            && let Some(text) = step.get("text_delta").and_then(|v| v.as_str())
            && !text.is_empty()
        {
            events.push(delta_event(request_id, text.into()));
        }
        if let Some(tool_name) = step.get("tool_name").and_then(|v| v.as_str())
            && !tool_name.is_empty()
        {
            events.push(tool_event(request_id, tool_name.into()));
        }
    } else if event_name == "result" {
        let result = val.get("result").unwrap_or(val);
        let status = result.get("status").and_then(|v| v.as_str()).unwrap_or("");
        if matches!(status, "ERROR" | "FAILED" | "CANCELLED") {
            let msg = result
                .get("error")
                .or_else(|| result.get("message"))
                .or_else(|| result.get("response"))
                .and_then(|v| v.as_str())
                .unwrap_or("Antigravity turn failed.");
            events.push(AgentCliEventPayload {
                request_id: request_id.into(),
                kind: "error".into(),
                text: Some(msg.into()),
                tool_name: None,
                provider_session_id: None,
            });
        } else if let Some(response) = result.get("response").and_then(|v| v.as_str())
            && !response.is_empty()
        {
            events.push(AgentCliEventPayload {
                request_id: request_id.into(),
                kind: "done".into(),
                text: Some(response.into()),
                tool_name: None,
                provider_session_id: None,
            });
        }
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn parse_cli_output_line(
    request_id: &str,
    tool: AgentNativeToolKind,
    line: &str,
) -> Vec<AgentCliEventPayload> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return vec![delta_event(request_id, format!("{trimmed}\n"))];
    };

    let mut events: Vec<AgentCliEventPayload> = Vec::new();
    if let Some(session_id) = val
        .get("session_id")
        .or_else(|| val.get("sessionID"))
        .or_else(|| val.get("conversation_id"))
        .or_else(|| val.get("conversationId"))
        .or_else(|| val.get("thread_id"))
        .or_else(|| val.get("result").and_then(|r| r.get("conversation_id")))
        .and_then(|v| v.as_str())
        .and_then(|s| validate_provider_session_id(s).ok())
    {
        events.push(AgentCliEventPayload {
            request_id: request_id.into(),
            kind: "session".into(),
            text: None,
            tool_name: None,
            provider_session_id: Some(session_id.into()),
        });
    }

    match tool {
        AgentNativeToolKind::ClaudeCode => parse_claude_json(request_id, &val, &mut events),
        AgentNativeToolKind::Antigravity => parse_antigravity_json(request_id, &val, &mut events),
        AgentNativeToolKind::Codex => parse_codex_json(request_id, &val, &mut events),
        AgentNativeToolKind::Opencode => parse_opencode_json(request_id, &val, &mut events),
    }

    events
}

#[cfg(not(feature = "mac-app-store"))]
fn spawn_stderr_collector(
    stderr: Option<tokio::process::ChildStderr>,
) -> tokio::task::JoinHandle<String> {
    tokio::spawn(async move {
        let mut collected = Vec::new();
        if let Some(mut err_stream) = stderr {
            let mut buf = [0u8; 2048];
            while let Ok(n) = err_stream.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let remaining = MAX_STDERR_BYTES.saturating_sub(collected.len());
                if remaining > 0 {
                    collected.extend_from_slice(&buf[..n.min(remaining)]);
                }
            }
        }
        String::from_utf8_lossy(&collected).trim().to_string()
    })
}

#[tauri::command]
#[allow(clippy::too_many_lines)]
pub(crate) async fn run_agent_cli_turn(
    app: AppHandle,
    app_state: State<'_, AppState>,
    state: State<'_, AgentCliState>,
    input: RunAgentCliTurnInput,
) -> Result<AgentCliTurnResult, String> {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (
            app,
            app_state,
            state,
            &input.request_id,
            &input.tool,
            &input.worktree_path,
            &input.prompt,
            &input.provider_session_id,
        );
        Err("sandbox_restricted::Direct CLI agent execution is unavailable in the Mac App Store edition.".into())
    }

    #[cfg(not(feature = "mac-app-store"))]
    {
        let effective = effective_settings(&app_state.store, None)
            .await
            .map_err(|e| format!("internal::Failed to read settings: {e}"))?;
        if effective.app.privacy.offline_mode {
            return Err(
                "offline_mode::Remote agent CLI requests are blocked by completely offline mode."
                    .into(),
            );
        }
        let _ = app_state
            .store
            .record_external_access("ai", "attempted")
            .await;

        let request_id = input.request_id.trim().to_string();
        if request_id.is_empty() {
            return Err("invalid_input::Request ID is required.".into());
        }
        let prompt = input.prompt.trim();
        if prompt.is_empty() {
            return Err("invalid_input::Prompt is required.".into());
        }
        let worktree_trimmed = input.worktree_path.trim();
        if worktree_trimmed.is_empty() || !Path::new(worktree_trimmed).is_dir() {
            return Err("invalid_input::A valid project directory is required.".into());
        }

        let args = build_cli_args(input.tool, prompt, input.provider_session_id.as_deref())?;
        let Some(binary) = resolve_native_tool_binary(input.tool) else {
            return Err(format!(
                "tool_not_found::The selected CLI tool ({:?}) was not found in your system PATH.",
                input.tool
            ));
        };

        let mut cmd = tokio::process::Command::new(&binary);
        for (key, _) in std::env::vars_os() {
            if let Some(name) = key.to_str()
                && crate::terminal::shell::is_leaked_launcher_env_key(name)
            {
                cmd.env_remove(&key);
            }
        }
        cmd.args(&args)
            .current_dir(worktree_trimmed)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(enriched_path) = resolved_shell_path_env() {
            cmd.env("PATH", enriched_path);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("launch_failed::Failed to start CLI agent: {e}"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "launch_failed::Could not capture CLI stdout.".to_string())?;
        let stderr_handle = spawn_stderr_collector(child.stderr.take());

        let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
        {
            let mut guard = state
                .active
                .lock()
                .map_err(|_| "internal::Failed to lock CLI agent state.".to_string())?;
            guard.insert(request_id.clone(), cancel_tx);
        }
        let _active_guard = ActiveTurnGuard {
            active: Arc::clone(&state.active),
            request_id: request_id.clone(),
        };

        let mut reader = BufReader::new(stdout).lines();
        let mut accumulated = String::new();
        let mut fallback_done_text: Option<String> = None;
        let mut latest_session_id = input.provider_session_id.clone();

        loop {
            tokio::select! {
                _ = &mut cancel_rx => {
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                    let _ = app.emit(
                        CLI_TURN_EVENT_NAME,
                        AgentCliEventPayload {
                            request_id: request_id.clone(),
                            kind: "error".into(),
                            text: Some("Cancelled by user.".into()),
                            tool_name: None,
                            provider_session_id: latest_session_id,
                        },
                    );
                    return Err("cancelled::Request cancelled by user.".into());
                }
                next_line = reader.next_line() => {
                    match next_line {
                        Ok(Some(line)) => {
                            for ev in parse_cli_output_line(&request_id, input.tool, &line) {
                                if let Some(ref sid) = ev.provider_session_id {
                                    latest_session_id = Some(sid.clone());
                                }
                                if ev.kind == "delta" && let Some(ref txt) = ev.text {
                                    accumulated.push_str(txt);
                                } else if ev.kind == "done" && let Some(ref txt) = ev.text {
                                    fallback_done_text = Some(txt.clone());
                                }
                                let _ = app.emit(CLI_TURN_EVENT_NAME, ev);
                            }
                        }
                        Ok(None) => break,
                        Err(e) => {
                            let _ = child.start_kill();
                            let _ = child.wait().await;
                            return Err(format!("stream_failed::Error reading CLI output: {e}"));
                        }
                    }
                }
            }
        }

        let status = child
            .wait()
            .await
            .map_err(|e| format!("process_failed::Failed waiting for CLI agent: {e}"))?;
        let stderr_text = stderr_handle.await.unwrap_or_default();

        let final_content = if accumulated.trim().is_empty() {
            fallback_done_text.unwrap_or_default()
        } else {
            accumulated
        };

        if !status.success() {
            let reason = if stderr_text.is_empty() {
                format!("CLI exited with status {:?}", status.code())
            } else {
                stderr_text
            };
            let _ = app.emit(
                CLI_TURN_EVENT_NAME,
                AgentCliEventPayload {
                    request_id: request_id.clone(),
                    kind: "error".into(),
                    text: Some(reason.clone()),
                    tool_name: None,
                    provider_session_id: latest_session_id,
                },
            );
            return Err(format!("cli_failed::{reason}"));
        }

        let _ = app.emit(
            CLI_TURN_EVENT_NAME,
            AgentCliEventPayload {
                request_id: request_id.clone(),
                kind: "done".into(),
                text: None,
                tool_name: None,
                provider_session_id: latest_session_id.clone(),
            },
        );

        Ok(AgentCliTurnResult {
            request_id,
            provider_session_id: latest_session_id,
            content: final_content,
            exit_code: status.code(),
            completed_at: Utc::now().to_rfc3339(),
        })
    }
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value, clippy::unnecessary_wraps)]
pub(crate) fn cancel_agent_cli_turn(
    state: State<'_, AgentCliState>,
    request_id: String,
) -> Result<bool, String> {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (state, request_id);
        Ok(false)
    }

    #[cfg(not(feature = "mac-app-store"))]
    {
        let mut guard = state
            .active
            .lock()
            .map_err(|_| "internal::Failed to lock CLI agent state.".to_string())?;
        if let Some(tx) = guard.remove(request_id.trim()) {
            let _ = tx.send(());
            return Ok(true);
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_session_id_against_flag_injection() {
        assert!(validate_provider_session_id("sess_abc-123.45:6").is_ok());
        assert!(validate_provider_session_id("--evil").is_err());
        assert!(validate_provider_session_id("abc; rm -rf /").is_err());
        assert!(validate_provider_session_id("").is_err());
    }

    #[test]
    fn builds_safe_argv_for_claude_codex_and_opencode() {
        let claude_args =
            build_cli_args(AgentNativeToolKind::ClaudeCode, "- fix bug", Some("sid_1")).unwrap();
        assert!(claude_args.contains(&"--resume".to_string()));
        assert_eq!(claude_args[claude_args.len() - 2], "--");
        assert_eq!(claude_args[claude_args.len() - 1], "- fix bug");

        let codex_fresh = build_cli_args(AgentNativeToolKind::Codex, "write spec", None).unwrap();
        assert_eq!(codex_fresh[0], "exec");
        assert!(codex_fresh.contains(&"--json".to_string()));
        assert_eq!(codex_fresh[codex_fresh.len() - 2], "--");

        let codex_resume =
            build_cli_args(AgentNativeToolKind::Codex, "review fix", Some("thr_42")).unwrap();
        assert_eq!(codex_resume[0], "exec");
        assert_eq!(codex_resume[1], "resume");
        assert_eq!(codex_resume[3], "thr_42");

        let opencode_args =
            build_cli_args(AgentNativeToolKind::Opencode, "test", Some("oc_9")).unwrap();
        assert!(opencode_args.contains(&"--session".to_string()));
        assert_eq!(opencode_args[opencode_args.len() - 2], "--");

        let agy_args = build_cli_args(
            AgentNativeToolKind::Antigravity,
            "- review diff",
            Some("conv_7"),
        )
        .unwrap();
        assert_eq!(
            agy_args,
            vec![
                "--output-format",
                "stream-json",
                "--resume",
                "conv_7",
                "-p=- review diff",
            ]
        );
    }

    #[test]
    fn parses_claude_codex_and_opencode_ndjson_events() {
        let claude_line = r#"{"type":"assistant","session_id":"cl_1","message":{"content":[{"type":"text","text":"Hello"},{"type":"tool_use","name":"Read"}]}}"#;
        let claude_events =
            parse_cli_output_line("req_1", AgentNativeToolKind::ClaudeCode, claude_line);
        assert!(
            claude_events
                .iter()
                .any(|e| e.kind == "session" && e.provider_session_id.as_deref() == Some("cl_1"))
        );
        assert!(
            claude_events
                .iter()
                .any(|e| e.kind == "delta" && e.text.as_deref() == Some("Hello"))
        );
        assert!(
            claude_events
                .iter()
                .any(|e| e.kind == "tool" && e.tool_name.as_deref() == Some("Read"))
        );

        let codex_thread = r#"{"type":"thread.started","thread_id":"th_99"}"#;
        let codex_ev1 = parse_cli_output_line("req_2", AgentNativeToolKind::Codex, codex_thread);
        assert_eq!(codex_ev1[0].provider_session_id.as_deref(), Some("th_99"));

        let codex_msg =
            r#"{"type":"item.completed","item":{"type":"agent_message","text":"Done!"}}"#;
        let codex_ev2 = parse_cli_output_line("req_2", AgentNativeToolKind::Codex, codex_msg);
        assert_eq!(codex_ev2[0].kind, "delta");
        assert_eq!(codex_ev2[0].text.as_deref(), Some("Done!\n"));

        let opencode_line = r#"{"sessionID":"oc_7","part":{"type":"text","text":"Checked"}}"#;
        let oc_ev = parse_cli_output_line("req_3", AgentNativeToolKind::Opencode, opencode_line);
        assert!(
            oc_ev
                .iter()
                .any(|e| e.provider_session_id.as_deref() == Some("oc_7"))
        );
        assert!(oc_ev.iter().any(|e| e.text.as_deref() == Some("Checked")));

        let agy_init = r#"{"event":"init","conversation_id":"conv-123","init":{"cwd":"/tmp"}}"#;
        let agy_ev1 = parse_cli_output_line("req_5", AgentNativeToolKind::Antigravity, agy_init);
        assert!(
            agy_ev1.iter().any(
                |e| e.kind == "session" && e.provider_session_id.as_deref() == Some("conv-123")
            )
        );

        let agy_delta = r#"{"event":"step_update","step_update":{"conversation_id":"conv-123","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"ok\n"}}"#;
        let agy_ev2 = parse_cli_output_line("req_5", AgentNativeToolKind::Antigravity, agy_delta);
        assert!(
            agy_ev2
                .iter()
                .any(|e| e.kind == "delta" && e.text.as_deref() == Some("ok\n"))
        );

        let agy_tool = r#"{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"view_file"}}"#;
        let agy_ev3 = parse_cli_output_line("req_5", AgentNativeToolKind::Antigravity, agy_tool);
        assert!(
            agy_ev3
                .iter()
                .any(|e| e.kind == "tool" && e.tool_name.as_deref() == Some("view_file"))
        );

        let agy_result = r#"{"event":"result","result":{"conversation_id":"conv-123","status":"SUCCESS","response":"ok\n"}}"#;
        let agy_ev4 = parse_cli_output_line("req_5", AgentNativeToolKind::Antigravity, agy_result);
        assert!(
            agy_ev4.iter().any(
                |e| e.kind == "session" && e.provider_session_id.as_deref() == Some("conv-123")
            )
        );
        assert!(
            agy_ev4
                .iter()
                .any(|e| e.kind == "done" && e.text.as_deref() == Some("ok\n"))
        );
    }

    #[test]
    fn falls_back_to_plain_text_delta_for_non_json_lines() {
        let ev = parse_cli_output_line("req_4", AgentNativeToolKind::Codex, "Plain output line");
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0].kind, "delta");
        assert_eq!(ev[0].text.as_deref(), Some("Plain output line\n"));
    }
}
