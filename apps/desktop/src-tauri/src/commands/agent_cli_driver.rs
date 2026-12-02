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

#[cfg(not(feature = "mac-app-store"))]
use super::agent_orchestrator_mcp::OrchestratorMode;
#[cfg(any(test, not(feature = "mac-app-store")))]
use super::agent_orchestrator_mcp::ScopedMcpEndpoint;
use super::agent_orchestrator_mcp::{AgentOrchestratorState, OrchestratorTurnConfig};
use super::agent_tools::AgentNativeToolKind;
#[cfg(not(feature = "mac-app-store"))]
use super::agent_tools::{resolve_native_tool_binary, resolved_shell_path_env};
#[cfg(not(feature = "mac-app-store"))]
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
    #[serde(default)]
    pub sandbox_mode: Option<String>,
    #[serde(default)]
    pub orchestration: Option<OrchestratorTurnConfig>,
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
#[derive(Debug, Default)]
pub(crate) struct CliLaunchExtras {
    pub read_only: bool,
    pub mcp_endpoint: Option<ScopedMcpEndpoint>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) struct PreparedCliLaunch {
    pub args: Vec<String>,
    pub extra_env: Vec<(String, String)>,
    pub _temp_files: Vec<tempfile::NamedTempFile>,
}

#[cfg(test)]
pub(crate) fn build_cli_args(
    tool: AgentNativeToolKind,
    prompt: &str,
    provider_session_id: Option<&str>,
) -> Result<Vec<String>, String> {
    prepare_cli_launch(
        tool,
        prompt,
        provider_session_id,
        &CliLaunchExtras::default(),
    )
    .map(|prepared| prepared.args)
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn write_temp_json_config(payload: &serde_json::Value) -> Result<tempfile::NamedTempFile, String> {
    use std::io::Write;
    let mut file = tempfile::Builder::new()
        .prefix("nodal-mcp-")
        .suffix(".json")
        .tempfile()
        .map_err(|e| format!("internal::Failed to create ephemeral MCP config file: {e}"))?;
    let serialized = serde_json::to_vec(payload)
        .map_err(|e| format!("internal::Failed to serialize MCP config: {e}"))?;
    file.write_all(&serialized)
        .map_err(|e| format!("internal::Failed to write ephemeral MCP config: {e}"))?;
    file.flush()
        .map_err(|e| format!("internal::Failed to flush ephemeral MCP config: {e}"))?;
    Ok(file)
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn ensure_loopback_no_proxy(extra_env: &mut Vec<(String, String)>) {
    let existing = std::env::var("NO_PROXY")
        .or_else(|_| std::env::var("no_proxy"))
        .unwrap_or_default();
    let mut parts: Vec<String> = existing
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    for host in ["127.0.0.1", "localhost", "::1"] {
        if !parts.iter().any(|p| p.eq_ignore_ascii_case(host)) {
            parts.push(host.to_string());
        }
    }
    let merged = parts.join(",");
    extra_env.push(("NO_PROXY".into(), merged.clone()));
    extra_env.push(("no_proxy".into(), merged));
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_lines)]
pub(crate) fn prepare_cli_launch(
    tool: AgentNativeToolKind,
    prompt: &str,
    provider_session_id: Option<&str>,
    extras: &CliLaunchExtras,
) -> Result<PreparedCliLaunch, String> {
    let validated_sid = match provider_session_id {
        Some(raw) if !raw.trim().is_empty() => Some(validate_provider_session_id(raw)?),
        _ => None,
    };
    let mut args: Vec<String> = Vec::new();
    let mut extra_env: Vec<(String, String)> = Vec::new();
    let mut temp_files: Vec<tempfile::NamedTempFile> = Vec::new();
    if extras.mcp_endpoint.is_some() {
        ensure_loopback_no_proxy(&mut extra_env);
    }

    match tool {
        AgentNativeToolKind::ClaudeCode => {
            args.extend([
                "-p".into(),
                "--output-format".into(),
                "stream-json".into(),
                "--verbose".into(),
            ]);
            if extras.read_only {
                args.extend(["--permission-mode".into(), "plan".into()]);
            }
            if let Some(ref mcp) = extras.mcp_endpoint {
                let cfg = serde_json::json!({
                    "mcpServers": {
                        "nodal_orchestrator": {
                            "type": "http",
                            "url": mcp.url,
                            "headers": {
                                "Authorization": format!("Bearer {}", mcp.bearer_token)
                            }
                        }
                    }
                });
                let temp = write_temp_json_config(&cfg)?;
                args.extend([
                    "--mcp-config".into(),
                    temp.path().to_string_lossy().to_string(),
                    "--allowedTools".into(),
                    "mcp__nodal_orchestrator__*".into(),
                ]);
                temp_files.push(temp);
            }
            if let Some(sid) = validated_sid {
                args.extend(["--resume".into(), sid.into()]);
            }
            args.extend(["--".into(), prompt.into()]);
        }
        AgentNativeToolKind::Codex => {
            args.push("exec".into());
            let mut codex_overrides: Vec<String> = Vec::new();
            if extras.read_only {
                codex_overrides.push("sandbox_mode=\"read-only\"".into());
            }
            if let Some(ref mcp) = extras.mcp_endpoint {
                codex_overrides.push(format!(
                    "mcp_servers.nodal_orchestrator.url=\"{}\"",
                    mcp.url
                ));
                codex_overrides.push(
                    "mcp_servers.nodal_orchestrator.bearer_token_env_var=\"NODAL_MCP_TOKEN\""
                        .into(),
                );
                codex_overrides.push("mcp_servers.nodal_orchestrator.tool_timeout_sec=1800".into());
                codex_overrides
                    .push("mcp_servers.nodal_orchestrator.startup_timeout_sec=15".into());
                codex_overrides.push("mcp_servers.nodal_orchestrator.enabled=true".into());
                extra_env.push(("NODAL_MCP_TOKEN".into(), mcp.bearer_token.clone()));
            }
            if let Some(sid) = validated_sid {
                args.push("resume".into());
                for ov in codex_overrides {
                    args.extend(["-c".into(), ov]);
                }
                args.extend(["--json".into(), "--skip-git-repo-check".into(), sid.into()]);
            } else {
                for ov in codex_overrides {
                    args.extend(["-c".into(), ov]);
                }
                args.extend(["--json".into(), "--skip-git-repo-check".into()]);
            }
            args.extend(["--".into(), prompt.into()]);
        }
        AgentNativeToolKind::Opencode => {
            args.extend(["run".into(), "--format".into(), "json".into()]);
            if let Some(ref mcp) = extras.mcp_endpoint {
                let cfg = serde_json::json!({
                    "mcp": {
                        "nodal_orchestrator": {
                            "type": "remote",
                            "url": mcp.url,
                            "headers": {
                                "Authorization": format!("Bearer {}", mcp.bearer_token)
                            }
                        }
                    }
                });
                if let Ok(serialized) = serde_json::to_string(&cfg) {
                    extra_env.push(("OPENCODE_CONFIG_CONTENT".into(), serialized));
                }
            }
            if let Some(sid) = validated_sid {
                args.extend(["--session".into(), sid.into()]);
            }
            args.extend(["--".into(), prompt.into()]);
        }
        AgentNativeToolKind::Antigravity => {
            args.extend(["--output-format".into(), "stream-json".into()]);
            if let Some(ref mcp) = extras.mcp_endpoint {
                let cfg = serde_json::json!({
                    "mcpServers": {
                        "nodal_orchestrator": {
                            "url": mcp.url,
                            "headers": {
                                "Authorization": format!("Bearer {}", mcp.bearer_token)
                            }
                        }
                    }
                });
                let temp = write_temp_json_config(&cfg)?;
                args.extend([
                    "--settings".into(),
                    temp.path().to_string_lossy().to_string(),
                ]);
                temp_files.push(temp);
            }
            if let Some(sid) = validated_sid {
                args.extend(["--resume".into(), sid.into()]);
            }
            args.push(format!("-p={prompt}"));
        }
    }
    Ok(PreparedCliLaunch {
        args,
        extra_env,
        _temp_files: temp_files,
    })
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

#[cfg(not(feature = "mac-app-store"))]
fn build_lead_orchestrator_prompt(cfg: &OrchestratorTurnConfig, user_prompt: &str) -> String {
    let roster_lines = cfg
        .roster
        .iter()
        .filter(|m| !m.is_lead && m.id != cfg.lead_role_id)
        .map(|m| {
            let engine = m
                .native_tool
                .map_or_else(|| "none".to_string(), |t| format!("{t:?}"));
            let status = if m.tool_installed {
                "installed"
            } else {
                "unavailable"
            };
            let caps = if m.default_read_only && !m.can_edit_workspace {
                "read-only"
            } else {
                "read/write"
            };
            format!(
                "- id=`{}` | name=`{}` | engine={} ({}) | caps={}{}",
                m.id,
                m.label,
                engine,
                status,
                caps,
                m.mandate
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map_or_else(String::new, |mandate| format!(" | mandate: {mandate}"))
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    let roster_block = if roster_lines.is_empty() {
        "- (No specialist agents configured yet)".to_string()
    } else {
        roster_lines
    };

    let mode_summary = match cfg.orchestrator_mode {
        OrchestratorMode::Auto => {
            "AUTO (answer simple read-only/conceptual Q&A directly; automatically orchestrate via MCP whenever code edits, reviews, or specialist delegation are requested)"
        }
        OrchestratorMode::Orchestrate => {
            "STRICT ORCHESTRATE (ALWAYS establish an Acceptance Contract & plan via nodal_plan_upsert and delegate execution/review/verification to specialists — never skip planning)"
        }
        OrchestratorMode::Direct => "DIRECT",
    };

    let rule_one = match cfg.orchestrator_mode {
        OrchestratorMode::Auto => {
            "1. If the user asks a pure conceptual/read-only question that needs no specialist delegation or code changes, answer concisely directly."
        }
        OrchestratorMode::Orchestrate => {
            "1. Strict Orchestrate mode is active: for any substantive task, ALWAYS create a plan via `nodal_plan_upsert` and delegate work to specialist agents rather than answering solo."
        }
        OrchestratorMode::Direct => "1. Answer directly.",
    };

    let autonomy_summary = match cfg.autonomy_level {
        crate::commands::agent_orchestrator_mcp::AutonomyLevel::L1 => {
            "L1 (Step-by-Step: human approval is required for plans and before every specialist dispatch)"
        }
        crate::commands::agent_orchestrator_mcp::AutonomyLevel::L2 => {
            "L2 (Guided: purely read-only plans auto-approve immediately; plans with write steps pause once for human approval via `nodal_plan_upsert`, then execute automatically)"
        }
        crate::commands::agent_orchestrator_mcp::AutonomyLevel::L3 => {
            "L3 (Autonomous: plans and dispatches auto-approve automatically; only call `nodal_ask_human` on genuine ambiguity or high-risk decisions)"
        }
    };

    format!(
        "[Nodal Studio Lead Orchestrator Contract]\n\
         You are \"{lead_label}\", the Tech Lead / Orchestrator of this project.\n\
         - Operating Mode: {mode_summary}\n\
         - Autonomy Level: {autonomy_summary}\n\
         - Cross-Engine Review Policy: {cross_engine}\n\
         - Connected MCP Server: `nodal_orchestrator` with tools `nodal_roster_list`, `nodal_plan_upsert`, `nodal_step_dispatch`, `nodal_artifact_read`, `nodal_ask_human`, `nodal_task_verdict`.\n\
         - Project Specialist Roster:\n\
         {roster_block}\n\
         \n\
         HARD ORCHESTRATION RULES:\n\
         {rule_one}\n\
         2. If the user asks a named specialist to do work (e.g. \"让代码实现智能体 review...\" / \"@...\"), you MUST actually call `nodal_plan_upsert` and `nodal_step_dispatch` targeting that specialist — NEVER pretend to delegate or do their job yourself.\n\
         3. Respect task constraints strictly: for review-only requests (\"只 review 不要修复\"), dispatch with `mode: \"read_only\"` and pass the prohibition in `constraints`.\n\
         4. For coding requests that modify files: create an Acceptance Contract & DAG via `nodal_plan_upsert`, dispatch implementation (`mode: \"write\"`), then dispatch independent read-only review (preferring a different installed engine when available) and/or independent verification (`mode: \"verify\"`), then finalize with `nodal_task_verdict`.\n\
         5. Never accept self-reported completion without reading real specialist results/evidence.\n\
         6. NEVER run shell commands (`rg`, `grep`, `ls`, `cat`, `find`) to inspect Nodal Studio's own source code or search for `nodal_*` tool implementations — invoke the registered `nodal_orchestrator` MCP tools directly using their schemas.\n\
         [/Nodal Studio Lead Orchestrator Contract]\n\n\
         {user_prompt}",
        lead_label = cfg.lead_label,
        cross_engine = if cfg.prefer_cross_engine_review {
            "ENABLED (prefer a reviewer using a different engine than the implementer when available)"
        } else {
            "OPTIONAL"
        },
    )
}

#[cfg(not(feature = "mac-app-store"))]
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(crate) async fn execute_cli_turn_internal(
    app: AppHandle,
    request_id: String,
    tool: AgentNativeToolKind,
    worktree_path: String,
    prompt: String,
    provider_session_id: Option<String>,
    sandbox_mode: Option<String>,
    mcp_endpoint: Option<ScopedMcpEndpoint>,
) -> Result<AgentCliTurnResult, String> {
    let app_state = app.state::<AppState>();
    let cli_state = app.state::<AgentCliState>();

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

    let request_id = request_id.trim().to_string();
    if request_id.is_empty() {
        return Err("invalid_input::Request ID is required.".into());
    }
    let prompt_trimmed = prompt.trim();
    if prompt_trimmed.is_empty() {
        return Err("invalid_input::Prompt is required.".into());
    }
    let worktree_trimmed = worktree_path.trim();
    if worktree_trimmed.is_empty() || !Path::new(worktree_trimmed).is_dir() {
        return Err("invalid_input::A valid project directory is required.".into());
    }

    let extras = CliLaunchExtras {
        read_only: matches!(sandbox_mode.as_deref(), Some("read_only" | "read-only")),
        mcp_endpoint,
    };
    let prepared = prepare_cli_launch(
        tool,
        prompt_trimmed,
        provider_session_id.as_deref(),
        &extras,
    )?;
    let Some(binary) = resolve_native_tool_binary(tool) else {
        return Err(format!(
            "tool_not_found::The selected CLI tool ({tool:?}) was not found in your system PATH."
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
    cmd.args(&prepared.args)
        .current_dir(worktree_trimmed)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(enriched_path) = resolved_shell_path_env() {
        cmd.env("PATH", enriched_path);
    }
    for (k, v) in &prepared.extra_env {
        cmd.env(k, v);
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
        let mut guard = cli_state
            .active
            .lock()
            .map_err(|_| "internal::Failed to lock CLI agent state.".to_string())?;
        guard.insert(request_id.clone(), cancel_tx);
    }
    let _active_guard = ActiveTurnGuard {
        active: Arc::clone(&cli_state.active),
        request_id: request_id.clone(),
    };

    let mut reader = BufReader::new(stdout).lines();
    let mut accumulated = String::new();
    let mut fallback_done_text: Option<String> = None;
    let mut latest_session_id = provider_session_id;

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
                        for ev in parse_cli_output_line(&request_id, tool, &line) {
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

    // Keep temp MCP config files alive until child process has exited.
    drop(prepared);

    Ok(AgentCliTurnResult {
        request_id,
        provider_session_id: latest_session_id,
        content: final_content,
        exit_code: status.code(),
        completed_at: Utc::now().to_rfc3339(),
    })
}

#[tauri::command]
pub(crate) async fn run_agent_cli_turn(
    app: AppHandle,
    orchestrator_state: State<'_, AgentOrchestratorState>,
    input: RunAgentCliTurnInput,
) -> Result<AgentCliTurnResult, String> {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (
            app,
            orchestrator_state,
            &input.request_id,
            &input.tool,
            &input.worktree_path,
            &input.prompt,
            &input.provider_session_id,
            &input.sandbox_mode,
            &input.orchestration,
        );
        Err("sandbox_restricted::Direct CLI agent execution is unavailable in the Mac App Store edition.".into())
    }

    #[cfg(not(feature = "mac-app-store"))]
    {
        let mut effective_prompt = input.prompt;
        let mut effective_sandbox = input.sandbox_mode;
        let mut mcp_endpoint = None;
        let mut _context_guard = None;

        if let Some(orch_cfg) = input.orchestration
            && matches!(
                orch_cfg.orchestrator_mode,
                OrchestratorMode::Auto | OrchestratorMode::Orchestrate
            )
        {
            let (endpoint, guard) = orchestrator_state
                .register_turn_context(
                    Some(app.clone()),
                    input.worktree_path.clone(),
                    input.tool,
                    orch_cfg.clone(),
                )
                .await?;
            effective_prompt = build_lead_orchestrator_prompt(&orch_cfg, &effective_prompt);
            // Enforce Lead read-only boundary in Orchestrate mode.
            effective_sandbox = Some("read_only".to_string());
            mcp_endpoint = Some(endpoint);
            _context_guard = Some(guard);
        }

        execute_cli_turn_internal(
            app,
            input.request_id,
            input.tool,
            input.worktree_path,
            effective_prompt,
            input.provider_session_id,
            effective_sandbox,
            mcp_endpoint,
        )
        .await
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
        assert!(codex_resume.contains(&"--skip-git-repo-check".to_string()));
        assert_eq!(codex_resume[4], "thr_42");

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

    #[test]
    fn prepares_mcp_injection_and_readonly_flags_for_all_four_engines() {
        let endpoint = ScopedMcpEndpoint {
            url: "http://127.0.0.1:4242/mcp/ctx_1".into(),
            bearer_token: "tok_secret_123".into(),
        };
        let extras = CliLaunchExtras {
            read_only: true,
            mcp_endpoint: Some(endpoint),
        };

        let codex = prepare_cli_launch(AgentNativeToolKind::Codex, "plan", None, &extras).unwrap();
        assert!(codex.args.iter().any(|a| a == "sandbox_mode=\"read-only\""));
        assert!(
            codex
                .args
                .iter()
                .any(|a| a
                    == "mcp_servers.nodal_orchestrator.url=\"http://127.0.0.1:4242/mcp/ctx_1\"")
        );
        assert!(
            codex
                .extra_env
                .iter()
                .any(|(k, v)| k == "NODAL_MCP_TOKEN" && v == "tok_secret_123")
        );

        let claude =
            prepare_cli_launch(AgentNativeToolKind::ClaudeCode, "plan", None, &extras).unwrap();
        assert!(claude.args.contains(&"--permission-mode".to_string()));
        assert!(claude.args.contains(&"plan".to_string()));
        assert!(claude.args.contains(&"--mcp-config".to_string()));

        let agy =
            prepare_cli_launch(AgentNativeToolKind::Antigravity, "plan", None, &extras).unwrap();
        assert!(agy.args.contains(&"--settings".to_string()));
        assert!(
            agy.extra_env
                .iter()
                .any(|(k, v)| k == "NO_PROXY" && v.contains("127.0.0.1"))
        );

        let opencode =
            prepare_cli_launch(AgentNativeToolKind::Opencode, "plan", None, &extras).unwrap();
        assert!(
            opencode
                .extra_env
                .iter()
                .any(|(k, v)| k == "OPENCODE_CONFIG_CONTENT" && v.contains("nodal_orchestrator"))
        );
    }
}
