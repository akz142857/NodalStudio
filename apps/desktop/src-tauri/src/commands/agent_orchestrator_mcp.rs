//! Embedded loopback Streamable HTTP MCP Orchestrator Server for Multi-Agent Collaboration.
//!
//! Supports both:
//! - MCP `2026-07-28` (Stateless Streamable HTTP: `server/discover`, self-contained `_meta`,
//!   `Mcp-Method`/`Mcp-Name` headers, no required `initialize` or session state)
//! - MCP `2025-11-25` / `2025-06-18` / `2025-03-26` (Stateful Streamable HTTP: `initialize`,
//!   `notifications/initialized`, `Mcp-Session-Id`, `tools/list`, `tools/call`, `ping`)
//!
//! Strictly bound to `127.0.0.1:<ephemeral-port>` with per-process random Bearer token and
//! Host header validation against DNS rebinding.

#![cfg_attr(
    feature = "mac-app-store",
    allow(dead_code, unused_variables, clippy::unused_async)
)]

#[cfg(any(test, not(feature = "mac-app-store")))]
use axum::{
    Json, Router,
    extract::{Path as AxumPath, State as AxumState},
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
#[cfg(any(test, not(feature = "mac-app-store")))]
use chrono::Utc;
#[cfg(any(test, not(feature = "mac-app-store")))]
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
#[cfg(any(test, not(feature = "mac-app-store")))]
use serde_json::{Value, json};
#[cfg(any(test, not(feature = "mac-app-store")))]
use sha2::{Digest, Sha256};
#[cfg(any(test, not(feature = "mac-app-store")))]
use std::collections::HashMap;
#[cfg(any(test, not(feature = "mac-app-store")))]
use std::path::Path;
#[cfg(any(test, not(feature = "mac-app-store")))]
use std::sync::{Arc, Mutex};
#[cfg(not(feature = "mac-app-store"))]
use tauri::Emitter;
use tauri::{AppHandle, State};
#[cfg(any(test, not(feature = "mac-app-store")))]
use tokio::sync::{OnceCell, RwLock, oneshot};
#[cfg(any(test, not(feature = "mac-app-store")))]
use uuid::Uuid;

#[cfg(not(feature = "mac-app-store"))]
use super::agent_cli_driver::execute_cli_turn_internal;
use super::agent_tools::AgentNativeToolKind;

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) const ORCHESTRATOR_EVENT_NAME: &str = "agent-orchestrator-event";
#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) const SUPPORTED_MCP_VERSIONS: &[&str] =
    &["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];
#[cfg(any(test, not(feature = "mac-app-store")))]
const MCP_SERVER_NAME: &str = "nodal-orchestrator";
#[cfg(any(test, not(feature = "mac-app-store")))]
const MCP_SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");
#[cfg(any(test, not(feature = "mac-app-store")))]
const MAX_INLINE_REPORT_CHARS: usize = 36_000;
#[cfg(any(test, not(feature = "mac-app-store")))]
const MAX_UNTRACKED_HASH_FILES: usize = 64;
#[cfg(any(test, not(feature = "mac-app-store")))]
const MAX_UNTRACKED_FILE_BYTES: u64 = 512 * 1024;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OrchestratorMode {
    #[default]
    Auto,
    Orchestrate,
    Direct,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
pub(crate) enum AutonomyLevel {
    L1,
    #[default]
    L2,
    L3,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum StepExecutionMode {
    ReadOnly,
    Write,
    Verify,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub(crate) struct OrchestratorRosterMember {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub preset_key: Option<String>,
    #[serde(default)]
    pub mandate: Option<String>,
    #[serde(default)]
    pub is_lead: bool,
    pub native_tool: Option<AgentNativeToolKind>,
    #[serde(default)]
    pub tool_installed: bool,
    #[serde(default)]
    pub provider_session_id: Option<String>,
    #[serde(default)]
    pub default_read_only: bool,
    #[serde(default)]
    pub can_edit_workspace: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrchestratorTurnConfig {
    pub repo_key: String,
    pub lead_session_id: String,
    pub lead_role_id: String,
    pub lead_label: String,
    #[serde(default)]
    pub orchestrator_mode: OrchestratorMode,
    #[serde(default)]
    pub autonomy_level: AutonomyLevel,
    #[serde(default = "default_true")]
    pub prefer_cross_engine_review: bool,
    #[serde(default)]
    pub roster: Vec<OrchestratorRosterMember>,
    #[serde(default)]
    pub context_files: Vec<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceFingerprint {
    pub head_commit: Option<String>,
    pub fingerprint: String,
    pub dirty_files: Vec<String>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrchestratorPlanStep {
    pub id: String,
    pub title: String,
    pub assignee_role_id: String,
    pub assignee_label: String,
    pub assignee_tool: Option<AgentNativeToolKind>,
    pub mode: StepExecutionMode,
    #[serde(default)]
    pub depends_on: Vec<String>,
    pub goal: String,
    pub state: String, // "pending" | "running" | "completed" | "failed" | "contract_violation" | "blocked"
    #[serde(default)]
    pub attempt: u32,
    #[serde(default)]
    pub artifact_id: Option<String>,
    #[serde(default)]
    pub bound_diff_fingerprint: Option<String>,
    #[serde(default)]
    pub stale: bool,
    #[serde(default)]
    pub contract_violation: bool,
    #[serde(default)]
    pub cross_engine: bool,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrchestratorPlan {
    pub id: String,
    pub repo_key: String,
    pub title: String,
    pub user_request: String,
    pub acceptance_criteria: Vec<String>,
    #[serde(default)]
    pub constraints: Vec<String>,
    pub autonomy_level: AutonomyLevel,
    pub approved: bool,
    pub status: String, // "draft" | "awaiting_approval" | "in_progress" | "accepted" | "needs_changes" | "blocked"
    pub steps: Vec<OrchestratorPlanStep>,
    #[serde(default)]
    pub last_write_tool: Option<AgentNativeToolKind>,
    #[serde(default)]
    pub last_write_fingerprint: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrchestratorArtifact {
    pub id: String,
    pub plan_id: Option<String>,
    pub step_id: Option<String>,
    pub delegation_id: String,
    pub target_role_id: String,
    pub target_role_label: String,
    pub target_tool: AgentNativeToolKind,
    pub mode: StepExecutionMode,
    pub title: String,
    pub content: String,
    pub before_fingerprint: String,
    pub after_fingerprint: String,
    pub contract_violation: bool,
    pub violation_reason: Option<String>,
    pub dirty_files_delta: Vec<String>,
    pub cross_engine: bool,
    pub created_at: String,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VerifiedCriterion {
    pub criterion: String,
    pub passed: bool,
    pub evidence: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrchestratorDecisionInput {
    pub decision_id: String,
    pub approved: bool,
    #[serde(default)]
    pub answer: Option<String>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Debug, Clone)]
struct OrchestratorDecisionPayload {
    approved: bool,
    answer: Option<String>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Debug, Clone)]
pub(crate) struct OrchestratorContext {
    pub context_id: String,
    pub worktree_path: String,
    pub lead_tool: AgentNativeToolKind,
    pub config: OrchestratorTurnConfig,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Debug, Clone)]
pub(crate) struct ScopedMcpEndpoint {
    pub url: String,
    pub bearer_token: String,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentOrchestratorEvent {
    context_id: String,
    repo_key: String,
    lead_session_id: String,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan: Option<OrchestratorPlan>,
    #[serde(skip_serializing_if = "Option::is_none")]
    decision_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    question: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    question_context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    approved: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    answer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    delegation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    step_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_role_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_role_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_tool: Option<AgentNativeToolKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<StepExecutionMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    goal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cross_engine: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    contract_violation: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    violation_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    before_fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    after_fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dirty_files_delta: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    artifact: Option<OrchestratorArtifact>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    verdict: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    verified_criteria: Option<Vec<VerifiedCriterion>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    objective_checks_passed: Option<bool>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
struct RunningMcpServer {
    port: u16,
    token: String,
    _shutdown_tx: oneshot::Sender<()>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Clone)]
struct McpInner {
    contexts: Arc<RwLock<HashMap<String, OrchestratorContext>>>,
    plans: Arc<RwLock<HashMap<String, OrchestratorPlan>>>,
    artifacts: Arc<RwLock<HashMap<String, OrchestratorArtifact>>>,
    pending_decisions: Arc<Mutex<HashMap<String, oneshot::Sender<OrchestratorDecisionPayload>>>>,
    worktree_write_locks: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    app_handle: Arc<RwLock<Option<AppHandle>>>,
    expected_token: Arc<RwLock<String>>,
    bound_port: Arc<RwLock<u16>>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
impl Default for McpInner {
    fn default() -> Self {
        Self {
            contexts: Arc::new(RwLock::new(HashMap::new())),
            plans: Arc::new(RwLock::new(HashMap::new())),
            artifacts: Arc::new(RwLock::new(HashMap::new())),
            pending_decisions: Arc::new(Mutex::new(HashMap::new())),
            worktree_write_locks: Arc::new(Mutex::new(HashMap::new())),
            app_handle: Arc::new(RwLock::new(None)),
            expected_token: Arc::new(RwLock::new(String::new())),
            bound_port: Arc::new(RwLock::new(0)),
        }
    }
}

#[derive(Default)]
pub(crate) struct AgentOrchestratorState {
    #[cfg(any(test, not(feature = "mac-app-store")))]
    server: OnceCell<RunningMcpServer>,
    #[cfg(any(test, not(feature = "mac-app-store")))]
    inner: McpInner,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) struct ContextRegistrationGuard {
    contexts: Arc<RwLock<HashMap<String, OrchestratorContext>>>,
    context_id: String,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
impl Drop for ContextRegistrationGuard {
    fn drop(&mut self) {
        let contexts = Arc::clone(&self.contexts);
        let id = self.context_id.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                contexts.write().await.remove(&id);
            });
        }
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn generate_bearer_token() -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut bytes = [0u8; 32];
    rng.fill(&mut bytes)
        .map_err(|_| "internal::Failed to generate random MCP bearer token.".to_string())?;
    Ok(hex::encode(bytes))
}

#[cfg(any(test, not(feature = "mac-app-store")))]
impl AgentOrchestratorState {
    pub(crate) async fn ensure_started(
        &self,
        app: Option<AppHandle>,
    ) -> Result<(u16, String), String> {
        if let Some(handle) = app {
            *self.inner.app_handle.write().await = Some(handle);
        }
        let server = self
            .server
            .get_or_try_init(|| async {
                let token = generate_bearer_token()?;
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                    .await
                    .map_err(|e| format!("internal::Failed to bind MCP loopback server: {e}"))?;
                let port = listener
                    .local_addr()
                    .map_err(|e| format!("internal::Failed to read MCP bound port: {e}"))?
                    .port();
                *self.inner.expected_token.write().await = token.clone();
                *self.inner.bound_port.write().await = port;

                let router = build_mcp_router(self.inner.clone());
                let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
                tokio::spawn(async move {
                    let _ = axum::serve(listener, router)
                        .with_graceful_shutdown(async {
                            let _ = shutdown_rx.await;
                        })
                        .await;
                });

                Ok::<RunningMcpServer, String>(RunningMcpServer {
                    port,
                    token,
                    _shutdown_tx: shutdown_tx,
                })
            })
            .await?;

        Ok((server.port, server.token.clone()))
    }

    pub(crate) async fn register_turn_context(
        &self,
        app: Option<AppHandle>,
        worktree_path: String,
        lead_tool: AgentNativeToolKind,
        config: OrchestratorTurnConfig,
    ) -> Result<(ScopedMcpEndpoint, ContextRegistrationGuard), String> {
        let (port, token) = self.ensure_started(app).await?;
        let context_id = format!("ctx_{}", Uuid::new_v4().simple());
        let ctx = OrchestratorContext {
            context_id: context_id.clone(),
            worktree_path,
            lead_tool,
            config,
        };
        self.inner
            .contexts
            .write()
            .await
            .insert(context_id.clone(), ctx);

        let endpoint = ScopedMcpEndpoint {
            url: format!("http://127.0.0.1:{port}/mcp/{context_id}"),
            bearer_token: token,
        };
        let guard = ContextRegistrationGuard {
            contexts: Arc::clone(&self.inner.contexts),
            context_id,
        };
        Ok((endpoint, guard))
    }

    pub(crate) fn resolve_decision(
        &self,
        input: &OrchestratorDecisionInput,
    ) -> Result<bool, String> {
        let tx = {
            let mut guard = self
                .inner
                .pending_decisions
                .lock()
                .map_err(|_| "internal::Failed to lock orchestrator decisions.".to_string())?;
            guard.remove(input.decision_id.trim())
        };
        if let Some(sender) = tx {
            let _ = sender.send(OrchestratorDecisionPayload {
                approved: input.approved,
                answer: input.answer.clone(),
            });
            return Ok(true);
        }
        Ok(false)
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn build_mcp_router(state: McpInner) -> Router {
    Router::new()
        .route("/mcp/{context_id}", post(handle_mcp_post))
        .route("/mcp/{context_id}", get(handle_mcp_get))
        .route("/mcp/{context_id}", delete(handle_mcp_delete))
        .with_state(state)
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn is_valid_loopback_host(host: &str, bound_port: u16) -> bool {
    let trimmed = host.trim();
    trimmed == format!("127.0.0.1:{bound_port}")
        || trimmed == format!("localhost:{bound_port}")
        || trimmed == format!("[::1]:{bound_port}")
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(any(test, not(feature = "mac-app-store")))]
async fn authorize_mcp_request(
    state: &McpInner,
    headers: &HeaderMap,
) -> Result<(), (StatusCode, String)> {
    let bound_port = *state.bound_port.read().await;
    if let Some(host_val) = headers.get(header::HOST).and_then(|v| v.to_str().ok())
        && !is_valid_loopback_host(host_val, bound_port)
    {
        return Err((StatusCode::FORBIDDEN, "Invalid Host header.".into()));
    }
    let expected = state.expected_token.read().await;
    let auth_header = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let provided = auth_header.strip_prefix("Bearer ").unwrap_or("");
    if provided.is_empty() || !constant_time_eq(expected.as_bytes(), provided.as_bytes()) {
        return Err((StatusCode::UNAUTHORIZED, "Invalid MCP bearer token.".into()));
    }
    Ok(())
}

#[cfg(any(test, not(feature = "mac-app-store")))]
async fn handle_mcp_get(AxumState(state): AxumState<McpInner>, headers: HeaderMap) -> Response {
    if let Err((status, msg)) = authorize_mcp_request(&state, &headers).await {
        return (status, msg).into_response();
    }
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, "POST, DELETE")],
        "Standalone GET SSE stream is not offered; use POST /mcp.",
    )
        .into_response()
}

#[cfg(any(test, not(feature = "mac-app-store")))]
async fn handle_mcp_delete(AxumState(state): AxumState<McpInner>, headers: HeaderMap) -> Response {
    if let Err((status, msg)) = authorize_mcp_request(&state, &headers).await {
        return (status, msg).into_response();
    }
    StatusCode::NO_CONTENT.into_response()
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn negotiate_protocol_version(requested: Option<&str>) -> &'static str {
    if let Some(req) = requested {
        for &supported in SUPPORTED_MCP_VERSIONS {
            if supported == req.trim() {
                return supported;
            }
        }
    }
    // Default to latest 2025-11-25 for initialize fallback if client asks for older/unknown version.
    "2025-11-25"
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn extract_requested_version(headers: &HeaderMap, req: &Value) -> Option<String> {
    if let Some(v) = req
        .get("params")
        .and_then(|p| p.get("_meta"))
        .and_then(|m| m.get("io.modelcontextprotocol/protocolVersion"))
        .and_then(Value::as_str)
    {
        return Some(v.to_string());
    }
    if let Some(v) = req
        .get("params")
        .and_then(|p| p.get("protocolVersion"))
        .and_then(Value::as_str)
    {
        return Some(v.to_string());
    }
    headers
        .get("mcp-protocol-version")
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string)
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn jsonrpc_ok(id: &Value, result: &Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn jsonrpc_error(id: &Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message,
        }
    })
}

#[cfg(any(test, not(feature = "mac-app-store")))]
async fn handle_mcp_post(
    AxumState(state): AxumState<McpInner>,
    AxumPath(context_id): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    #[cfg(test)]
    eprintln!(
        "[MCP-TEST] POST /mcp/{context_id} method={:?} accept={:?} ver={:?}",
        body.get("method"),
        headers.get(header::ACCEPT),
        headers.get("mcp-protocol-version")
    );
    if let Err((status, msg)) = authorize_mcp_request(&state, &headers).await {
        return (status, msg).into_response();
    }

    let ctx = {
        let guard = state.contexts.read().await;
        guard.get(&context_id).cloned()
    };
    let Some(ctx) = ctx else {
        return (
            StatusCode::NOT_FOUND,
            Json(jsonrpc_error(
                &Value::Null,
                -32001,
                "Orchestrator context not found or expired.",
            )),
        )
            .into_response();
    };

    if let Some(batch) = body.as_array() {
        let mut responses = Vec::new();
        let mut negotiated_version = "2026-07-28";
        let mut session_id: Option<String> = None;
        for item in batch {
            let (maybe_resp, ver, maybe_sid) =
                process_single_jsonrpc(&state, &ctx, &headers, item).await;
            negotiated_version = ver;
            if maybe_sid.is_some() {
                session_id = maybe_sid;
            }
            if let Some(resp) = maybe_resp {
                responses.push(resp);
            }
        }
        if responses.is_empty() {
            return StatusCode::ACCEPTED.into_response();
        }
        return build_mcp_json_response(Value::Array(responses), negotiated_version, session_id);
    }

    let (maybe_resp, negotiated_version, session_id) =
        process_single_jsonrpc(&state, &ctx, &headers, &body).await;
    match maybe_resp {
        Some(resp) => build_mcp_json_response(resp, negotiated_version, session_id),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn build_mcp_json_response(
    payload: Value,
    protocol_version: &str,
    session_id: Option<String>,
) -> Response {
    let mut resp = (StatusCode::OK, Json(payload)).into_response();
    if let Ok(val) = HeaderValue::from_str(protocol_version) {
        resp.headers_mut()
            .insert(HeaderName::from_static("mcp-protocol-version"), val);
    }
    if let Some(sid) = session_id
        && let Ok(val) = HeaderValue::from_str(&sid)
    {
        resp.headers_mut()
            .insert(HeaderName::from_static("mcp-session-id"), val);
    }
    resp
}

#[cfg(any(test, not(feature = "mac-app-store")))]
async fn process_single_jsonrpc(
    state: &McpInner,
    ctx: &OrchestratorContext,
    headers: &HeaderMap,
    req: &Value,
) -> (Option<Value>, &'static str, Option<String>) {
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    let id = req.get("id").cloned();
    let requested_ver = extract_requested_version(headers, req);
    let version = if method == "server/discover" {
        "2026-07-28"
    } else if requested_ver.is_some() {
        negotiate_protocol_version(requested_ver.as_deref())
    } else if method == "initialize" {
        "2025-11-25"
    } else {
        "2026-07-28"
    };

    // JSON-RPC notifications have no `id` and expect 202 Accepted with empty body.
    let Some(req_id) = id else {
        return (None, version, None);
    };

    match method {
        // MCP 2026-07-28 Stateless Discovery
        "server/discover" => {
            let result = json!({
                "protocolVersions": SUPPORTED_MCP_VERSIONS,
                "serverInfo": {
                    "name": MCP_SERVER_NAME,
                    "version": MCP_SERVER_VERSION,
                },
                "capabilities": {
                    "tools": { "listChanged": false }
                }
            });
            (Some(jsonrpc_ok(&req_id, &result)), "2026-07-28", None)
        }
        // MCP 2025-xx Stateful Handshake (also supported cleanly)
        "initialize" => {
            let sid = format!("nodal_{}", Uuid::new_v4().simple());
            let negotiated = negotiate_protocol_version(requested_ver.as_deref());
            let result = json!({
                "protocolVersion": negotiated,
                "capabilities": {
                    "tools": { "listChanged": false }
                },
                "serverInfo": {
                    "name": MCP_SERVER_NAME,
                    "version": MCP_SERVER_VERSION,
                },
                "instructions": "You are the Lead Agent in Nodal Studio. Use these orchestration tools to inspect the project roster, create acceptance contracts & plans, dispatch real work to specialist agents, read full artifacts, ask the human when blocked, and record verified verdicts."
            });
            (Some(jsonrpc_ok(&req_id, &result)), negotiated, Some(sid))
        }
        "ping" => (Some(jsonrpc_ok(&req_id, &json!({}))), version, None),
        "tools/list" => (
            Some(jsonrpc_ok(
                &req_id,
                &json!({ "tools": orchestrator_tool_schemas() }),
            )),
            version,
            None,
        ),
        "tools/call" => {
            let params = req.get("params").cloned().unwrap_or_else(|| json!({}));
            let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let call_res = execute_mcp_tool(state, ctx, tool_name, args).await;
            let payload = match call_res {
                Ok(structured) => {
                    let serialized =
                        serde_json::to_string_pretty(&structured).unwrap_or_else(|_| "{}".into());
                    json!({
                        "content": [{ "type": "text", "text": serialized }],
                        "structuredContent": structured,
                        "isError": false
                    })
                }
                Err(err_msg) => json!({
                    "content": [{ "type": "text", "text": err_msg }],
                    "isError": true
                }),
            };
            (Some(jsonrpc_ok(&req_id, &payload)), version, None)
        }
        _ => (
            Some(jsonrpc_error(
                &req_id,
                -32601,
                &format!("Unsupported MCP method: {method}"),
            )),
            version,
            None,
        ),
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_lines)]
fn orchestrator_tool_schemas() -> Value {
    json!([
        {
            "name": "nodal_roster_list",
            "description": "List all agents in the current Nodal Studio project roster (including id, label, preset, mandate, bound CLI engine, install status, read-only/write capabilities, and cross-engine review recommendations) along with current Git HEAD and working-tree diffFingerprint.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "nodal_plan_upsert",
            "description": "Create or update an Acceptance Contract and ordered/DAG step plan for the current user request. Under L2 autonomy, purely read-only plans auto-approve immediately; plans containing write steps pause once for human approval in the UI.",
            "inputSchema": {
                "type": "object",
                "required": ["title", "userRequest", "acceptanceCriteria", "steps"],
                "properties": {
                    "planId": { "type": "string", "description": "Optional existing plan ID to update." },
                    "title": { "type": "string", "description": "Plain, concise plan title." },
                    "userRequest": { "type": "string", "description": "Quoted or faithful restatement of the user's request." },
                    "acceptanceCriteria": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Numbered objective conditions defining 'done'."
                    },
                    "constraints": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Explicit prohibitions or scope boundaries (e.g., '只 review 不要修复')."
                    },
                    "steps": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "required": ["id", "title", "assigneeRoleId", "mode", "goal"],
                            "properties": {
                                "id": { "type": "string" },
                                "title": { "type": "string" },
                                "assigneeRoleId": { "type": "string", "description": "Target specialist agent id or exact label from nodal_roster_list." },
                                "mode": { "type": "string", "enum": ["read_only", "write", "verify"] },
                                "dependsOn": { "type": "array", "items": { "type": "string" } },
                                "goal": { "type": "string" }
                            }
                        }
                    }
                }
            }
        },
        {
            "name": "nodal_step_dispatch",
            "description": "Dispatch a real bounded task to a specialist agent in the roster using its configured CLI engine (Codex, Claude Code, Google Antigravity, or OpenCode). Enforces read-only workspace fingerprint guardrails for read_only/verify steps and returns the specialist's complete report plus diffFingerprint verification.",
            "inputSchema": {
                "type": "object",
                "required": ["targetRoleId", "mode", "title", "goal"],
                "properties": {
                    "planId": { "type": "string" },
                    "stepId": { "type": "string" },
                    "targetRoleId": { "type": "string", "description": "Target specialist agent id or exact label from nodal_roster_list." },
                    "mode": { "type": "string", "enum": ["read_only", "write", "verify"] },
                    "title": { "type": "string" },
                    "goal": { "type": "string", "description": "Clear goal, context pointers, and expected deliverable. Never include full implementation code." },
                    "acceptanceCriteria": { "type": "array", "items": { "type": "string" } },
                    "constraints": { "type": "array", "items": { "type": "string" } },
                    "focusPaths": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "nodal_artifact_read",
            "description": "Read the full authoritative persisted report artifact from a completed specialist step without truncation.",
            "inputSchema": {
                "type": "object",
                "required": ["artifactId"],
                "properties": {
                    "artifactId": { "type": "string" },
                    "offset": { "type": "integer", "minimum": 0 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100_000 }
                }
            }
        },
        {
            "name": "nodal_ask_human",
            "description": "Escalate an ambiguous requirement or high-risk authorization decision to the human as a structured decision card in the Lead chat and wait for their answer.",
            "inputSchema": {
                "type": "object",
                "required": ["question"],
                "properties": {
                    "planId": { "type": "string" },
                    "question": { "type": "string" },
                    "options": { "type": "array", "items": { "type": "string" } },
                    "context": { "type": "string" }
                }
            }
        },
        {
            "name": "nodal_task_verdict",
            "description": "Record the final Lead acceptance verdict for a plan. Runs objective server-side validation gates (zero read-only contract violations, fresh diffFingerprint review/verification after any write step) before accepting.",
            "inputSchema": {
                "type": "object",
                "required": ["planId", "verdict", "summary"],
                "properties": {
                    "planId": { "type": "string" },
                    "verdict": { "type": "string", "enum": ["accepted", "needs_changes", "blocked"] },
                    "summary": { "type": "string" },
                    "verifiedCriteria": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "required": ["criterion", "passed", "evidence"],
                            "properties": {
                                "criterion": { "type": "string" },
                                "passed": { "type": "boolean" },
                                "evidence": { "type": "string" }
                            }
                        }
                    }
                }
            }
        }
    ])
}

#[cfg(any(test, not(feature = "mac-app-store")))]
async fn emit_orchestrator_event(state: &McpInner, event: AgentOrchestratorEvent) {
    #[cfg(not(feature = "mac-app-store"))]
    if let Some(app) = state.app_handle.read().await.as_ref() {
        let _ = app.emit(ORCHESTRATOR_EVENT_NAME, event);
    }
    #[cfg(feature = "mac-app-store")]
    let _ = (state, event);
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn base_event(ctx: &OrchestratorContext, kind: &str) -> AgentOrchestratorEvent {
    AgentOrchestratorEvent {
        context_id: ctx.context_id.clone(),
        repo_key: ctx.config.repo_key.clone(),
        lead_session_id: ctx.config.lead_session_id.clone(),
        kind: kind.to_string(),
        plan: None,
        decision_id: None,
        question: None,
        options: None,
        question_context: None,
        approved: None,
        answer: None,
        delegation_id: None,
        request_id: None,
        plan_id: None,
        step_id: None,
        target_role_id: None,
        target_role_label: None,
        target_tool: None,
        mode: None,
        title: None,
        goal: None,
        status: None,
        cross_engine: None,
        contract_violation: None,
        violation_reason: None,
        before_fingerprint: None,
        after_fingerprint: None,
        dirty_files_delta: None,
        artifact: None,
        provider_session_id: None,
        verdict: None,
        summary: None,
        verified_criteria: None,
        objective_checks_passed: None,
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn resolve_roster_member<'a>(
    roster: &'a [OrchestratorRosterMember],
    id_or_label: &str,
) -> Option<&'a OrchestratorRosterMember> {
    let needle = id_or_label.trim();
    if needle.is_empty() {
        return None;
    }
    roster
        .iter()
        .find(|m| m.id == needle)
        .or_else(|| {
            roster
                .iter()
                .find(|m| m.label.eq_ignore_ascii_case(needle) || m.label == needle)
        })
        .or_else(|| {
            roster.iter().find(|m| {
                m.preset_key
                    .as_deref()
                    .is_some_and(|preset| preset.eq_ignore_ascii_case(needle))
            })
        })
}

#[cfg(any(test, not(feature = "mac-app-store")))]
async fn execute_mcp_tool(
    state: &McpInner,
    ctx: &OrchestratorContext,
    tool_name: &str,
    args: Value,
) -> Result<Value, String> {
    match tool_name {
        "nodal_roster_list" => handle_tool_roster_list(state, ctx).await,
        "nodal_plan_upsert" => handle_tool_plan_upsert(state, ctx, args).await,
        "nodal_step_dispatch" => handle_tool_step_dispatch(state, ctx, args).await,
        "nodal_artifact_read" => handle_tool_artifact_read(state, args).await,
        "nodal_ask_human" => handle_tool_ask_human(state, ctx, args).await,
        "nodal_task_verdict" => handle_tool_task_verdict(state, ctx, args).await,
        _ => Err(format!("Unknown orchestrator MCP tool: {tool_name}")),
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
async fn handle_tool_roster_list(
    state: &McpInner,
    ctx: &OrchestratorContext,
) -> Result<Value, String> {
    let fp = compute_workspace_fingerprint(&ctx.worktree_path).await;
    let last_write_tool = {
        let plans = state.plans.read().await;
        plans
            .values()
            .filter(|p| p.repo_key == ctx.config.repo_key)
            .max_by(|a, b| a.updated_at.cmp(&b.updated_at))
            .and_then(|p| p.last_write_tool)
    };
    let compare_tool = last_write_tool.unwrap_or(ctx.lead_tool);

    let members: Vec<Value> = ctx
        .config
        .roster
        .iter()
        .map(|m| {
            let cross_engine = m
                .native_tool
                .is_some_and(|t| t != compare_tool && m.tool_installed);
            json!({
                "id": m.id,
                "label": m.label,
                "presetKey": m.preset_key,
                "mandate": m.mandate,
                "isLead": m.is_lead,
                "nativeTool": m.native_tool,
                "toolInstalled": m.tool_installed,
                "defaultReadOnly": m.default_read_only,
                "canEditWorkspace": m.can_edit_workspace,
                "crossEngineWithCurrent": cross_engine,
                "recommendedForCrossEngineReview": !m.is_lead
                    && m.tool_installed
                    && ctx.config.prefer_cross_engine_review
                    && cross_engine,
            })
        })
        .collect();

    Ok(json!({
        "repoKey": ctx.config.repo_key,
        "leadRoleId": ctx.config.lead_role_id,
        "leadEngine": ctx.lead_tool,
        "autonomyLevel": ctx.config.autonomy_level,
        "preferCrossEngineReview": ctx.config.prefer_cross_engine_review,
        "workspace": {
            "headCommit": fp.head_commit,
            "diffFingerprint": fp.fingerprint,
            "dirtyFileCount": fp.dirty_files.len(),
            "dirtyFiles": fp.dirty_files,
        },
        "members": members,
    }))
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_lines)]
async fn handle_tool_plan_upsert(
    state: &McpInner,
    ctx: &OrchestratorContext,
    args: Value,
) -> Result<Value, String> {
    let title = args
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "title is required".to_string())?
        .to_string();
    let user_request = args
        .get("userRequest")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "userRequest is required".to_string())?
        .to_string();
    let acceptance_criteria: Vec<String> = args
        .get("acceptanceCriteria")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let constraints: Vec<String> = args
        .get("constraints")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();

    let raw_steps = args
        .get("steps")
        .and_then(Value::as_array)
        .ok_or_else(|| "steps array is required".to_string())?;
    if raw_steps.is_empty() {
        return Err("steps must contain at least one step".to_string());
    }

    let existing_plan = args.get("planId").and_then(Value::as_str).and_then(|id| {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    });

    let prev = if let Some(ref pid) = existing_plan {
        state.plans.read().await.get(pid).cloned()
    } else {
        None
    };

    let mut steps = Vec::with_capacity(raw_steps.len());
    for (idx, raw) in raw_steps.iter().enumerate() {
        let step_id = raw
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map_or_else(|| format!("step_{}", idx + 1), ToString::to_string);
        let step_title = raw
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("step {step_id} missing title"))?
            .to_string();
        let assignee_input = raw
            .get("assigneeRoleId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("step {step_id} missing assigneeRoleId"))?;
        let member =
            resolve_roster_member(&ctx.config.roster, assignee_input).ok_or_else(|| {
                format!(
                    "Assignee '{assignee_input}' not found in roster; call nodal_roster_list first."
                )
            })?;
        let mode: StepExecutionMode = serde_json::from_value(
            raw.get("mode")
                .cloned()
                .unwrap_or_else(|| json!("read_only")),
        )
        .map_err(|_| format!("Invalid step mode for step {step_id}"))?;
        let depends_on: Vec<String> = raw
            .get("dependsOn")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let goal = raw
            .get("goal")
            .and_then(Value::as_str)
            .map_or("", str::trim)
            .to_string();

        let prev_step = prev
            .as_ref()
            .and_then(|p| p.steps.iter().find(|s| s.id == step_id));

        steps.push(OrchestratorPlanStep {
            id: step_id,
            title: step_title,
            assignee_role_id: member.id.clone(),
            assignee_label: member.label.clone(),
            assignee_tool: member.native_tool,
            mode,
            depends_on,
            goal,
            state: prev_step.map_or_else(|| "pending".to_string(), |s| s.state.clone()),
            attempt: prev_step.map_or(0, |s| s.attempt),
            artifact_id: prev_step.and_then(|s| s.artifact_id.clone()),
            bound_diff_fingerprint: prev_step.and_then(|s| s.bound_diff_fingerprint.clone()),
            stale: prev_step.is_some_and(|s| s.stale),
            contract_violation: prev_step.is_some_and(|s| s.contract_violation),
            cross_engine: prev_step.is_some_and(|s| s.cross_engine),
        });
    }

    let has_write_step = steps.iter().any(|s| s.mode == StepExecutionMode::Write);
    let already_approved = prev.as_ref().is_some_and(|p| p.approved);
    let needs_human_approval = match ctx.config.autonomy_level {
        AutonomyLevel::L1 => !already_approved,
        AutonomyLevel::L2 => !already_approved && has_write_step,
        AutonomyLevel::L3 => false,
    };

    let now = Utc::now().to_rfc3339();
    let plan_id = prev.as_ref().map_or_else(
        || format!("plan_{}", Uuid::new_v4().simple()),
        |p| p.id.clone(),
    );

    let mut plan = OrchestratorPlan {
        id: plan_id.clone(),
        repo_key: ctx.config.repo_key.clone(),
        title,
        user_request,
        acceptance_criteria,
        constraints,
        autonomy_level: ctx.config.autonomy_level,
        approved: !needs_human_approval,
        status: if needs_human_approval {
            "awaiting_approval".to_string()
        } else {
            "in_progress".to_string()
        },
        steps,
        last_write_tool: prev.as_ref().and_then(|p| p.last_write_tool),
        last_write_fingerprint: prev.as_ref().and_then(|p| p.last_write_fingerprint.clone()),
        created_at: prev
            .as_ref()
            .map_or_else(|| now.clone(), |p| p.created_at.clone()),
        updated_at: now,
    };

    state
        .plans
        .write()
        .await
        .insert(plan_id.clone(), plan.clone());

    if !needs_human_approval {
        let mut ev = base_event(ctx, "plan_updated");
        ev.plan = Some(plan.clone());
        emit_orchestrator_event(state, ev).await;
        return Ok(json!({
            "planId": plan.id,
            "approved": true,
            "status": plan.status,
            "autoApprovedReason": if has_write_step { "autonomy_policy_or_prior_approval" } else { "read_only_plan_auto_approved_under_l2" },
            "plan": plan,
        }));
    }

    // Pause and ask human to approve plan card (L1 or L2 with write steps).
    let decision_id = format!("dec_{}", Uuid::new_v4().simple());
    let (tx, rx) = oneshot::channel::<OrchestratorDecisionPayload>();
    {
        let mut guard = state
            .pending_decisions
            .lock()
            .map_err(|_| "internal::Failed to lock orchestrator decisions.".to_string())?;
        guard.insert(decision_id.clone(), tx);
    }

    let mut ev = base_event(ctx, "plan_updated");
    ev.plan = Some(plan.clone());
    ev.decision_id = Some(decision_id.clone());
    emit_orchestrator_event(state, ev).await;

    let decision = rx.await.unwrap_or(OrchestratorDecisionPayload {
        approved: false,
        answer: Some("Plan approval cancelled.".to_string()),
    });

    plan.approved = decision.approved;
    plan.status = if decision.approved {
        "in_progress".to_string()
    } else {
        "draft".to_string()
    };
    plan.updated_at = Utc::now().to_rfc3339();
    state
        .plans
        .write()
        .await
        .insert(plan_id.clone(), plan.clone());

    let mut resolved = base_event(ctx, "decision_resolved");
    resolved.decision_id = Some(decision_id);
    resolved.approved = Some(decision.approved);
    resolved.answer = decision.answer.clone();
    resolved.plan = Some(plan.clone());
    emit_orchestrator_event(state, resolved).await;

    Ok(json!({
        "planId": plan.id,
        "approved": decision.approved,
        "status": plan.status,
        "humanFeedback": decision.answer,
        "plan": plan,
    }))
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_arguments)]
#[cfg_attr(feature = "mac-app-store", allow(dead_code))]
fn build_specialist_prompt(
    member: &OrchestratorRosterMember,
    lead_label: &str,
    mode: StepExecutionMode,
    title: &str,
    goal: &str,
    acceptance_criteria: &[String],
    constraints: &[String],
    focus_paths: &[String],
    fp: &WorkspaceFingerprint,
) -> String {
    let mut sections: Vec<String> = Vec::new();
    sections.push(format!(
        "## Delegated Task from {lead_label}\n- Specialist Role: {} ({})\n- Execution Mode: {}\n- Task Title: {title}\n- Workspace Baseline: HEAD={} | diffFingerprint={}",
        member.label,
        member.preset_key.as_deref().unwrap_or("specialist"),
        match mode {
            StepExecutionMode::ReadOnly => "READ_ONLY (Strictly no file edits)",
            StepExecutionMode::Write => "WRITE (Scoped implementation)",
            StepExecutionMode::Verify => "VERIFY (Independent empirical verification, no source edits)",
        },
        fp.head_commit.as_deref().unwrap_or("unborn"),
        fp.fingerprint,
    ));

    if let Some(mandate) = member.mandate.as_deref().map(str::trim)
        && !mandate.is_empty()
    {
        sections.push(format!("### Role Mandate\n{mandate}"));
    }

    match mode {
        StepExecutionMode::ReadOnly => {
            sections.push(
                "### HARD CONTRACT: STRICTLY READ-ONLY\n\
                 1. DO NOT create, edit, format, rename, or delete ANY file in the workspace.\n\
                 2. DO NOT run git commit, git checkout, git reset, or any command that mutates tracked/untracked files.\n\
                 3. Inspect the actual files/diff directly and report concrete, grounded findings grouped by severity (`P0` blocker, `P1` major, `P2` minor/suggestion) with exact file paths and line numbers.\n\
                 4. End with an explicit verdict line: `VERDICT: APPROVE` or `VERDICT: REQUEST_CHANGES`."
                    .to_string(),
            );
        }
        StepExecutionMode::Verify => {
            sections.push(
                "### HARD CONTRACT: INDEPENDENT VERIFIER\n\
                 1. Be skeptical by default: trust empirical evidence, not prior claims.\n\
                 2. DO NOT edit source files; run real build/typecheck/lint/test/repro commands to verify each acceptance criterion.\n\
                 3. Report exact commands run, exit statuses, and concrete pass/fail mapping per criterion.\n\
                 4. End with an explicit verdict line: `VERDICT: PASS` or `VERDICT: FAIL`."
                    .to_string(),
            );
        }
        StepExecutionMode::Write => {
            sections.push(
                "### HARD CONTRACT: SCOPED IMPLEMENTER\n\
                 1. Implement only what is required by the goal and acceptance criteria.\n\
                 2. Run fast local checks relevant to your changes.\n\
                 3. Report exact modified files, concise summary, and check outputs. Note: independent review/verification will follow; do not claim final acceptance."
                    .to_string(),
            );
        }
    }

    sections.push(format!("### Goal\n{goal}"));

    if !acceptance_criteria.is_empty() {
        let list = acceptance_criteria
            .iter()
            .enumerate()
            .map(|(i, c)| format!("{}. {c}", i + 1))
            .collect::<Vec<_>>()
            .join("\n");
        sections.push(format!("### Acceptance Criteria\n{list}"));
    }

    if !constraints.is_empty() {
        let list = constraints
            .iter()
            .map(|c| format!("- {c}"))
            .collect::<Vec<_>>()
            .join("\n");
        sections.push(format!("### Explicit Constraints\n{list}"));
    }

    if !focus_paths.is_empty() {
        let list = focus_paths
            .iter()
            .map(|p| format!("- `{p}`"))
            .collect::<Vec<_>>()
            .join("\n");
        sections.push(format!("### Focus Files / Scope\n{list}"));
    }

    sections.join("\n\n")
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_lines)]
async fn handle_tool_step_dispatch(
    state: &McpInner,
    ctx: &OrchestratorContext,
    args: Value,
) -> Result<Value, String> {
    let target_input = args
        .get("targetRoleId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "targetRoleId is required".to_string())?;
    let member = resolve_roster_member(&ctx.config.roster, target_input).ok_or_else(|| {
        format!("Specialist '{target_input}' not found in roster. Call nodal_roster_list to see valid agents.")
    })?;
    if member.is_lead || member.id == ctx.config.lead_role_id {
        return Err(
            "Cannot dispatch a step back to the Lead Agent itself; pick a specialist agent from nodal_roster_list."
                .to_string(),
        );
    }
    let target_tool = member.native_tool.ok_or_else(|| {
        format!(
            "Specialist '{}' has no native CLI engine configured.",
            member.label
        )
    })?;
    if !member.tool_installed {
        return Err(format!(
            "Specialist '{}' is bound to {:?}, which is not installed on this machine.",
            member.label, target_tool
        ));
    }

    let mode: StepExecutionMode = serde_json::from_value(
        args.get("mode")
            .cloned()
            .unwrap_or_else(|| json!("read_only")),
    )
    .map_err(|_| "Invalid mode; expected read_only, write, or verify.".to_string())?;
    if mode == StepExecutionMode::Write && member.default_read_only && !member.can_edit_workspace {
        return Err(format!(
            "Specialist '{}' is configured as read-only and cannot execute a write step.",
            member.label
        ));
    }

    let title = args
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "title is required".to_string())?
        .to_string();
    let goal = args
        .get("goal")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "goal is required".to_string())?
        .to_string();
    let plan_id = args
        .get("planId")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let step_id = args
        .get("stepId")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let acceptance_criteria: Vec<String> = args
        .get("acceptanceCriteria")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let constraints: Vec<String> = args
        .get("constraints")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let focus_paths: Vec<String> = args
        .get("focusPaths")
        .and_then(Value::as_array)
        .map_or_else(
            || ctx.config.context_files.clone(),
            |arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            },
        );

    // Enforce plan approval gate if dispatching a write step on an unapproved plan.
    let mut compare_engine = ctx.lead_tool;
    if let Some(ref pid) = plan_id {
        let mut plans = state.plans.write().await;
        if let Some(plan) = plans.get_mut(pid) {
            if mode == StepExecutionMode::Write && !plan.approved {
                return Err(format!(
                    "Plan '{pid}' has not been approved yet; call nodal_plan_upsert and wait for approval before dispatching write steps."
                ));
            }
            if let Some(write_tool) = plan.last_write_tool {
                compare_engine = write_tool;
            }
            if let Some(ref sid) = step_id
                && let Some(step) = plan.steps.iter_mut().find(|s| &s.id == sid)
            {
                step.state = "running".to_string();
                step.attempt = step.attempt.saturating_add(1);
                step.stale = false;
                step.contract_violation = false;
            }
            plan.updated_at = Utc::now().to_rfc3339();
        }
    }

    let cross_engine = target_tool != compare_engine;

    // Under L1 (Step-by-Step), pause and ask the human to approve EVERY individual dispatch before launching a specialist.
    if ctx.config.autonomy_level == AutonomyLevel::L1 {
        let decision_id = format!("step_dec_{}", Uuid::new_v4().simple());
        let (tx, rx) = oneshot::channel::<OrchestratorDecisionPayload>();
        {
            let mut guard = state
                .pending_decisions
                .lock()
                .map_err(|_| "internal::Failed to lock orchestrator decisions.".to_string())?;
            guard.insert(decision_id.clone(), tx);
        }
        let mut ask_ev = base_event(ctx, "human_question");
        ask_ev.decision_id = Some(decision_id.clone());
        ask_ev.plan_id = plan_id.clone();
        ask_ev.step_id = step_id.clone();
        ask_ev.question = Some(format!(
            "Approve dispatch to {} ({:?}, {:?}): {}",
            member.label, target_tool, mode, title
        ));
        ask_ev.options = Some(vec!["Approve".to_string(), "Skip".to_string()]);
        ask_ev.question_context = Some(goal.clone());
        emit_orchestrator_event(state, ask_ev).await;

        let decision = rx.await.unwrap_or(OrchestratorDecisionPayload {
            approved: false,
            answer: Some("Dispatch approval cancelled.".to_string()),
        });

        let user_approved = decision.approved
            && !decision
                .answer
                .as_deref()
                .is_some_and(|ans| ans.eq_ignore_ascii_case("skip") || ans.contains("跳过"));

        let mut resolved = base_event(ctx, "decision_resolved");
        resolved.decision_id = Some(decision_id);
        resolved.approved = Some(user_approved);
        resolved.answer = decision.answer.clone();
        emit_orchestrator_event(state, resolved).await;

        if !user_approved {
            if let Some(ref pid) = plan_id
                && let Some(ref sid) = step_id
                && let Some(plan) = state.plans.write().await.get_mut(pid)
                && let Some(step) = plan.steps.iter_mut().find(|s| &s.id == sid)
            {
                step.state = "blocked".to_string();
            }
            return Ok(json!({
                "approved": false,
                "status": "rejected_by_human",
                "targetRoleId": member.id,
                "targetRoleLabel": member.label,
                "humanFeedback": decision.answer,
            }));
        }
    }

    // Acquire per-worktree write mutex only for `write` steps (read-only steps run freely in parallel).
    let _write_guard = if mode == StepExecutionMode::Write {
        let mutex = {
            let mut locks = state
                .worktree_write_locks
                .lock()
                .map_err(|_| "internal::Failed to lock worktree mutex registry.".to_string())?;
            locks
                .entry(ctx.worktree_path.clone())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
                .clone()
        };
        Some(mutex.lock_owned().await)
    } else {
        None
    };

    let before_fp = compute_workspace_fingerprint(&ctx.worktree_path).await;
    let delegation_id = format!("dlg_{}", Uuid::new_v4().simple());
    let request_id = format!("orch_{}", Uuid::new_v4().simple());

    let mut start_ev = base_event(ctx, "delegation_started");
    start_ev.delegation_id = Some(delegation_id.clone());
    start_ev.request_id = Some(request_id.clone());
    start_ev.plan_id = plan_id.clone();
    start_ev.step_id = step_id.clone();
    start_ev.target_role_id = Some(member.id.clone());
    start_ev.target_role_label = Some(member.label.clone());
    start_ev.target_tool = Some(target_tool);
    start_ev.mode = Some(mode);
    start_ev.title = Some(title.clone());
    start_ev.goal = Some(goal.clone());
    start_ev.cross_engine = Some(cross_engine);
    start_ev.before_fingerprint = Some(before_fp.fingerprint.clone());
    emit_orchestrator_event(state, start_ev).await;

    #[cfg(not(feature = "mac-app-store"))]
    let turn_result = {
        let specialist_prompt = build_specialist_prompt(
            member,
            &ctx.config.lead_label,
            mode,
            &title,
            &goal,
            &acceptance_criteria,
            &constraints,
            &focus_paths,
            &before_fp,
        );
        let app = state.app_handle.read().await.clone().ok_or_else(|| {
            "internal::Tauri AppHandle unavailable for specialist dispatch.".to_string()
        })?;
        let sandbox_mode = match mode {
            StepExecutionMode::ReadOnly => Some("read_only".to_string()),
            StepExecutionMode::Write | StepExecutionMode::Verify => None,
        };
        execute_cli_turn_internal(
            app,
            request_id.clone(),
            target_tool,
            ctx.worktree_path.clone(),
            specialist_prompt,
            member.provider_session_id.clone(),
            sandbox_mode,
            None, // Specialists NEVER receive Lead's orchestrator MCP server.
        )
        .await
    };

    #[cfg(feature = "mac-app-store")]
    let turn_result: Result<super::agent_cli_driver::AgentCliTurnResult, String> =
        Err("sandbox_restricted::CLI delegation unavailable in Mac App Store build.".to_string());

    let after_fp = compute_workspace_fingerprint(&ctx.worktree_path).await;
    let dirty_files_delta =
        compute_dirty_files_delta(&before_fp.dirty_files, &after_fp.dirty_files);
    let mutated_workspace = before_fp.fingerprint != after_fp.fingerprint;

    let (status_str, raw_content, provider_session_id, err_msg) = match turn_result {
        Ok(res) => (
            "completed".to_string(),
            res.content,
            res.provider_session_id,
            None,
        ),
        Err(err) => (
            "failed".to_string(),
            format!("Specialist execution failed: {err}"),
            None,
            Some(err),
        ),
    };

    let contract_violation = matches!(
        mode,
        StepExecutionMode::ReadOnly | StepExecutionMode::Verify
    ) && mutated_workspace;
    let violation_reason = if contract_violation {
        Some(format!(
            "Read-only/Verify contract violated: workspace fingerprint changed from {} to {} (changed files: {}).",
            before_fp.fingerprint,
            after_fp.fingerprint,
            if dirty_files_delta.is_empty() {
                "tracked diff modified".to_string()
            } else {
                dirty_files_delta.join(", ")
            }
        ))
    } else {
        None
    };

    let final_status = if contract_violation {
        "contract_violation".to_string()
    } else {
        status_str
    };

    let artifact_id = format!("art_{}", Uuid::new_v4().simple());
    let artifact = OrchestratorArtifact {
        id: artifact_id.clone(),
        plan_id: plan_id.clone(),
        step_id: step_id.clone(),
        delegation_id: delegation_id.clone(),
        target_role_id: member.id.clone(),
        target_role_label: member.label.clone(),
        target_tool,
        mode,
        title: title.clone(),
        content: raw_content.clone(),
        before_fingerprint: before_fp.fingerprint.clone(),
        after_fingerprint: after_fp.fingerprint.clone(),
        contract_violation,
        violation_reason: violation_reason.clone(),
        dirty_files_delta: dirty_files_delta.clone(),
        cross_engine,
        created_at: Utc::now().to_rfc3339(),
    };
    state
        .artifacts
        .write()
        .await
        .insert(artifact_id.clone(), artifact.clone());

    // Update plan step state & invalidate prior review/verify steps if a write step mutated files.
    let updated_plan = if let Some(ref pid) = plan_id {
        let mut plans = state.plans.write().await;
        if let Some(plan) = plans.get_mut(pid) {
            if mode == StepExecutionMode::Write && mutated_workspace {
                plan.last_write_tool = Some(target_tool);
                plan.last_write_fingerprint = Some(after_fp.fingerprint.clone());
                for s in &mut plan.steps {
                    if matches!(
                        s.mode,
                        StepExecutionMode::ReadOnly | StepExecutionMode::Verify
                    ) && s.state == "completed"
                        && s.bound_diff_fingerprint.as_deref()
                            != Some(after_fp.fingerprint.as_str())
                    {
                        s.stale = true;
                    }
                }
            }
            if let Some(ref sid) = step_id
                && let Some(step) = plan.steps.iter_mut().find(|s| &s.id == sid)
            {
                step.state.clone_from(&final_status);
                step.artifact_id = Some(artifact_id.clone());
                step.bound_diff_fingerprint = Some(after_fp.fingerprint.clone());
                step.contract_violation = contract_violation;
                step.cross_engine = cross_engine;
                step.stale = false;
            }
            plan.updated_at = Utc::now().to_rfc3339();
            Some(plan.clone())
        } else {
            None
        }
    } else {
        None
    };

    let mut done_ev = base_event(ctx, "delegation_completed");
    done_ev.delegation_id = Some(delegation_id.clone());
    done_ev.request_id = Some(request_id);
    done_ev.plan_id = plan_id;
    done_ev.step_id = step_id;
    done_ev.target_role_id = Some(member.id.clone());
    done_ev.target_role_label = Some(member.label.clone());
    done_ev.target_tool = Some(target_tool);
    done_ev.mode = Some(mode);
    done_ev.title = Some(title);
    done_ev.goal = Some(goal);
    done_ev.status = Some(final_status.clone());
    done_ev.cross_engine = Some(cross_engine);
    done_ev.contract_violation = Some(contract_violation);
    done_ev.violation_reason = violation_reason.clone();
    done_ev.before_fingerprint = Some(before_fp.fingerprint.clone());
    done_ev.after_fingerprint = Some(after_fp.fingerprint.clone());
    done_ev.dirty_files_delta = Some(dirty_files_delta.clone());
    done_ev.artifact = Some(artifact);
    done_ev.provider_session_id = provider_session_id;
    done_ev.plan = updated_plan;
    emit_orchestrator_event(state, done_ev).await;

    let truncated = raw_content.len() > MAX_INLINE_REPORT_CHARS;
    let inline_content = if truncated {
        let safe_end = raw_content.floor_char_boundary(MAX_INLINE_REPORT_CHARS);
        format!(
            "{}\n\n[Truncated at {} chars — call nodal_artifact_read with artifactId=\"{}\" to read the complete report.]",
            &raw_content[..safe_end],
            MAX_INLINE_REPORT_CHARS,
            artifact_id
        )
    } else {
        raw_content
    };

    Ok(json!({
        "delegationId": delegation_id,
        "artifactId": artifact_id,
        "targetRoleId": member.id,
        "targetRoleLabel": member.label,
        "engine": target_tool,
        "mode": mode,
        "status": final_status,
        "crossEngine": cross_engine,
        "contractViolation": contract_violation,
        "violationReason": violation_reason,
        "beforeFingerprint": before_fp.fingerprint,
        "afterFingerprint": after_fp.fingerprint,
        "mutatedWorkspace": mutated_workspace,
        "dirtyFilesDelta": dirty_files_delta,
        "truncated": truncated,
        "error": err_msg,
        "reportContent": inline_content,
    }))
}

#[cfg(any(test, not(feature = "mac-app-store")))]
async fn handle_tool_artifact_read(state: &McpInner, args: Value) -> Result<Value, String> {
    let artifact_id = args
        .get("artifactId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "artifactId is required".to_string())?;
    let artifact = state
        .artifacts
        .read()
        .await
        .get(artifact_id)
        .cloned()
        .ok_or_else(|| format!("Artifact '{artifact_id}' not found."))?;

    let offset =
        usize::try_from(args.get("offset").and_then(Value::as_u64).unwrap_or(0)).unwrap_or(0);
    let limit = usize::try_from(args.get("limit").and_then(Value::as_u64).unwrap_or(60_000))
        .unwrap_or(60_000)
        .clamp(1, 100_000);

    let total_chars = artifact.content.chars().count();
    let slice: String = artifact.content.chars().skip(offset).take(limit).collect();
    let has_more = offset.saturating_add(limit) < total_chars;

    Ok(json!({
        "artifactId": artifact.id,
        "targetRoleLabel": artifact.target_role_label,
        "engine": artifact.target_tool,
        "mode": artifact.mode,
        "contractViolation": artifact.contract_violation,
        "beforeFingerprint": artifact.before_fingerprint,
        "afterFingerprint": artifact.after_fingerprint,
        "totalChars": total_chars,
        "offset": offset,
        "hasMore": has_more,
        "content": slice,
    }))
}

#[cfg(any(test, not(feature = "mac-app-store")))]
async fn handle_tool_ask_human(
    state: &McpInner,
    ctx: &OrchestratorContext,
    args: Value,
) -> Result<Value, String> {
    let question = args
        .get("question")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "question is required".to_string())?
        .to_string();
    let plan_id = args
        .get("planId")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let options: Vec<String> = args
        .get("options")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let question_context = args
        .get("context")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let decision_id = format!("ask_{}", Uuid::new_v4().simple());
    let (tx, rx) = oneshot::channel::<OrchestratorDecisionPayload>();
    {
        let mut guard = state
            .pending_decisions
            .lock()
            .map_err(|_| "internal::Failed to lock orchestrator decisions.".to_string())?;
        guard.insert(decision_id.clone(), tx);
    }

    let mut ev = base_event(ctx, "human_question");
    ev.decision_id = Some(decision_id.clone());
    ev.plan_id = plan_id;
    ev.question = Some(question);
    ev.options = if options.is_empty() {
        None
    } else {
        Some(options)
    };
    ev.question_context = question_context;
    emit_orchestrator_event(state, ev).await;

    let decision = rx.await.unwrap_or(OrchestratorDecisionPayload {
        approved: false,
        answer: Some("Human question cancelled.".to_string()),
    });

    let mut resolved = base_event(ctx, "decision_resolved");
    resolved.decision_id = Some(decision_id);
    resolved.approved = Some(decision.approved);
    resolved.answer = decision.answer.clone();
    emit_orchestrator_event(state, resolved).await;

    Ok(json!({
        "answeredByHuman": decision.approved,
        "answer": decision.answer.unwrap_or_default(),
    }))
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_lines)]
async fn handle_tool_task_verdict(
    state: &McpInner,
    ctx: &OrchestratorContext,
    args: Value,
) -> Result<Value, String> {
    let plan_id = args
        .get("planId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "planId is required".to_string())?
        .to_string();
    let verdict = args
        .get("verdict")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| matches!(*s, "accepted" | "needs_changes" | "blocked"))
        .ok_or_else(|| "verdict must be one of accepted, needs_changes, blocked".to_string())?
        .to_string();
    let summary = args
        .get("summary")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "summary is required".to_string())?
        .to_string();
    let verified_criteria: Vec<VerifiedCriterion> = args
        .get("verifiedCriteria")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();

    let current_fp = compute_workspace_fingerprint(&ctx.worktree_path).await;
    let mut gate_failures: Vec<String> = Vec::new();

    let updated_plan = {
        let mut plans = state.plans.write().await;
        let plan = plans
            .get_mut(&plan_id)
            .ok_or_else(|| format!("Plan '{plan_id}' not found."))?;

        if verdict == "accepted" {
            if plan.steps.iter().any(|s| s.contract_violation) {
                gate_failures.push(
                    "Objective gate failed: one or more read-only/verify steps violated workspace integrity."
                        .to_string(),
                );
            }
            if plan.steps.iter().any(|s| s.state == "failed") {
                gate_failures.push(
                    "Objective gate failed: one or more plan steps ended in failed state."
                        .to_string(),
                );
            }
            let has_write_steps = plan
                .steps
                .iter()
                .any(|s| s.mode == StepExecutionMode::Write);
            if has_write_steps {
                let has_fresh_check = plan.steps.iter().any(|s| {
                    matches!(
                        s.mode,
                        StepExecutionMode::ReadOnly | StepExecutionMode::Verify
                    ) && s.state == "completed"
                        && !s.stale
                        && !s.contract_violation
                        && s.bound_diff_fingerprint.as_deref()
                            == Some(current_fp.fingerprint.as_str())
                });
                if !has_fresh_check {
                    gate_failures.push(format!(
                        "Objective gate failed: plan includes code edits, but no fresh read-only review or verification step matches current diffFingerprint ({}). Dispatch a reviewer or verifier first.",
                        current_fp.fingerprint
                    ));
                }
            }
        }

        if gate_failures.is_empty() {
            plan.status.clone_from(&verdict);
            plan.updated_at = Utc::now().to_rfc3339();
        }
        plan.clone()
    };

    if !gate_failures.is_empty() {
        return Ok(json!({
            "planId": plan_id,
            "accepted": false,
            "objectiveChecksPassed": false,
            "gateFailures": gate_failures,
            "currentDiffFingerprint": current_fp.fingerprint,
        }));
    }

    let mut ev = base_event(ctx, "verdict_recorded");
    ev.plan_id = Some(plan_id.clone());
    ev.plan = Some(updated_plan);
    ev.verdict = Some(verdict.clone());
    ev.summary = Some(summary.clone());
    ev.after_fingerprint = Some(current_fp.fingerprint.clone());
    ev.verified_criteria = Some(verified_criteria);
    ev.objective_checks_passed = Some(true);
    emit_orchestrator_event(state, ev).await;

    Ok(json!({
        "planId": plan_id,
        "accepted": verdict == "accepted",
        "verdict": verdict,
        "objectiveChecksPassed": true,
        "diffFingerprint": current_fp.fingerprint,
    }))
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn compute_dirty_files_delta(before: &[String], after: &[String]) -> Vec<String> {
    let mut delta: Vec<String> = after
        .iter()
        .filter(|f| !before.contains(f))
        .cloned()
        .collect();
    for removed in before {
        if !after.contains(removed) {
            delta.push(format!("(cleaned) {removed}"));
        }
    }
    delta
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) async fn compute_workspace_fingerprint(worktree_path: &str) -> WorkspaceFingerprint {
    let path = worktree_path.to_string();
    tokio::task::spawn_blocking(move || compute_workspace_fingerprint_sync(&path))
        .await
        .unwrap_or_else(|_| WorkspaceFingerprint {
            head_commit: None,
            fingerprint: "unavailable".to_string(),
            dirty_files: Vec::new(),
        })
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn hash_non_git_workspace(root: &Path, hasher: &mut Sha256, dirty_files: &mut Vec<String>) {
    fn walk(base: &Path, dir: &Path, depth: usize, entries: &mut Vec<(String, u64, u128)>) {
        if depth > 4 || entries.len() >= 256 {
            return;
        }
        let Ok(read_dir) = std::fs::read_dir(dir) else {
            return;
        };
        for item in read_dir.flatten() {
            if entries.len() >= 256 {
                break;
            }
            let path = item.path();
            let name = item.file_name();
            if matches!(
                name.to_str(),
                Some(".git" | "node_modules" | "target" | ".DS_Store")
            ) {
                continue;
            }
            if let Ok(meta) = item.metadata() {
                if meta.is_dir() {
                    walk(base, &path, depth + 1, entries);
                } else if meta.is_file() {
                    let rel = path
                        .strip_prefix(base)
                        .unwrap_or(&path)
                        .to_string_lossy()
                        .to_string();
                    let mtime_nanos = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map_or(0, |d| d.as_nanos());
                    entries.push((rel, meta.len(), mtime_nanos));
                }
            }
        }
    }

    let mut entries = Vec::new();
    walk(root, root, 0, &mut entries);
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    hasher.update(b"--NON-GIT-TREE--\n");
    for (rel, len, mtime) in entries {
        hasher.update(rel.as_bytes());
        hasher.update(b":");
        hasher.update(len.to_le_bytes());
        hasher.update(b":");
        hasher.update(mtime.to_le_bytes());
        hasher.update(b"\n");
        dirty_files.push(rel);
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn compute_workspace_fingerprint_sync(worktree_path: &str) -> WorkspaceFingerprint {
    let root = Path::new(worktree_path);
    let is_git_repo = std::process::Command::new("git")
        .args(["rev-parse", "--is-inside-work-tree"])
        .current_dir(root)
        .output()
        .ok()
        .is_some_and(|o| o.status.success());

    if !is_git_repo {
        let mut hasher = Sha256::new();
        let mut dirty_files = Vec::new();
        hash_non_git_workspace(root, &mut hasher, &mut dirty_files);
        let digest = hex::encode(hasher.finalize());
        return WorkspaceFingerprint {
            head_commit: None,
            fingerprint: digest[..16].to_string(),
            dirty_files,
        };
    }

    let head_commit = std::process::Command::new("git")
        .args(["rev-parse", "--short", "HEAD"])
        .current_dir(root)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());

    let status_out = std::process::Command::new("git")
        .args(["status", "--porcelain=v1", "-uall"])
        .current_dir(root)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();

    let diff_out = std::process::Command::new("git")
        .args(["diff", "HEAD", "--no-ext-diff"])
        .current_dir(root)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| o.stdout)
        .unwrap_or_default();

    let mut hasher = Sha256::new();
    hasher.update(head_commit.as_deref().unwrap_or("no-head").as_bytes());
    hasher.update(b"\n--STATUS--\n");
    hasher.update(status_out.as_bytes());
    hasher.update(b"\n--DIFF--\n");
    hasher.update(&diff_out);

    let mut dirty_files = Vec::new();
    let mut untracked_hashed = 0usize;
    for line in status_out.lines() {
        if line.len() < 4 {
            continue;
        }
        let code = &line[..2];
        let rel = line[3..].trim();
        if rel.is_empty() {
            continue;
        }
        dirty_files.push(rel.to_string());
        if code == "??" && untracked_hashed < MAX_UNTRACKED_HASH_FILES {
            let full = root.join(rel);
            if let Ok(meta) = std::fs::metadata(&full)
                && meta.is_file()
            {
                untracked_hashed += 1;
                hasher.update(b"\n--UNTRACKED:");
                hasher.update(rel.as_bytes());
                hasher.update(b":");
                hasher.update(meta.len().to_le_bytes());
                if meta.len() <= MAX_UNTRACKED_FILE_BYTES
                    && let Ok(bytes) = std::fs::read(&full)
                {
                    hasher.update(&bytes);
                }
            }
        }
    }

    let digest = hex::encode(hasher.finalize());
    WorkspaceFingerprint {
        head_commit,
        fingerprint: digest[..16].to_string(),
        dirty_files,
    }
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value, clippy::unnecessary_wraps)]
pub(crate) fn respond_agent_orchestrator_decision(
    state: State<'_, AgentOrchestratorState>,
    input: OrchestratorDecisionInput,
) -> Result<bool, String> {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (state, input);
        Ok(false)
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        state.resolve_decision(&input)
    }
}

#[tauri::command]
pub(crate) async fn get_agent_orchestrator_artifact(
    state: State<'_, AgentOrchestratorState>,
    artifact_id: String,
) -> Result<Option<OrchestratorArtifact>, String> {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (state, artifact_id);
        Ok(None)
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        Ok(state
            .inner
            .artifacts
            .read()
            .await
            .get(artifact_id.trim())
            .cloned())
    }
}

#[tauri::command]
pub(crate) async fn compute_workspace_diff_fingerprint(
    worktree_path: String,
) -> Result<WorkspaceFingerprint, String> {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = worktree_path;
        Err(
            "sandbox_restricted::Git workspace fingerprinting unavailable in Mac App Store build."
                .into(),
        )
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let trimmed = worktree_path.trim();
        if trimmed.is_empty() || !Path::new(trimmed).is_dir() {
            return Err("invalid_input::A valid project directory is required.".into());
        }
        Ok(compute_workspace_fingerprint(trimmed).await)
    }
}

pub(crate) fn close_on_exit(app: &AppHandle) {
    #[cfg(not(feature = "mac-app-store"))]
    if let Some(state) = tauri::Manager::try_state::<AgentOrchestratorState>(app)
        && let Ok(mut pending) = state.inner.pending_decisions.lock()
    {
        for (_, tx) in pending.drain() {
            let _ = tx.send(OrchestratorDecisionPayload {
                approved: false,
                answer: Some("Application shutting down.".to_string()),
            });
        }
    }
    #[cfg(feature = "mac-app-store")]
    let _ = app;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_roster() -> Vec<OrchestratorRosterMember> {
        vec![
            OrchestratorRosterMember {
                id: "lead".into(),
                label: "主智能体".into(),
                preset_key: Some("lead".into()),
                mandate: Some("Orchestrate work".into()),
                is_lead: true,
                native_tool: Some(AgentNativeToolKind::Codex),
                tool_installed: true,
                provider_session_id: None,
                default_read_only: true,
                can_edit_workspace: false,
            },
            OrchestratorRosterMember {
                id: "role_dev".into(),
                label: "代码实现".into(),
                preset_key: Some("developer".into()),
                mandate: Some("Implement features".into()),
                is_lead: false,
                native_tool: Some(AgentNativeToolKind::Antigravity),
                tool_installed: true,
                provider_session_id: None,
                default_read_only: false,
                can_edit_workspace: true,
            },
        ]
    }

    fn sample_config() -> OrchestratorTurnConfig {
        OrchestratorTurnConfig {
            repo_key: "repo_demo".into(),
            lead_session_id: "sess_lead".into(),
            lead_role_id: "lead".into(),
            lead_label: "主智能体".into(),
            orchestrator_mode: OrchestratorMode::Orchestrate,
            autonomy_level: AutonomyLevel::L2,
            prefer_cross_engine_review: true,
            roster: sample_roster(),
            context_files: vec![],
        }
    }

    async fn post_mcp(
        inner: &McpInner,
        context_id: &str,
        bearer: Option<&str>,
        host: Option<&str>,
        extra_headers: &[(&str, &str)],
        payload: Value,
    ) -> (StatusCode, HeaderMap, Value) {
        let mut headers = HeaderMap::new();
        if let Some(tok) = bearer {
            headers.insert(
                header::AUTHORIZATION,
                HeaderValue::from_str(&format!("Bearer {tok}")).unwrap(),
            );
        }
        if let Some(h) = host {
            headers.insert(header::HOST, HeaderValue::from_str(h).unwrap());
        }
        for (k, v) in extra_headers {
            headers.insert(
                HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        let resp = handle_mcp_post(
            AxumState(inner.clone()),
            AxumPath(context_id.to_string()),
            headers,
            Json(payload),
        )
        .await;
        let status = resp.status();
        let resp_headers = resp.headers().clone();
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let body = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()))
        };
        (status, resp_headers, body)
    }

    async fn register_test_context(
        state: &AgentOrchestratorState,
        dir: &std::path::Path,
    ) -> (String, String, u16) {
        let token = generate_bearer_token().unwrap();
        let port = 43210;
        *state.inner.expected_token.write().await = token.clone();
        *state.inner.bound_port.write().await = port;
        let context_id = format!("ctx_{}", Uuid::new_v4().simple());
        state.inner.contexts.write().await.insert(
            context_id.clone(),
            OrchestratorContext {
                context_id: context_id.clone(),
                worktree_path: dir.to_string_lossy().to_string(),
                lead_tool: AgentNativeToolKind::Codex,
                config: sample_config(),
            },
        );
        (context_id, token, port)
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn supports_mcp_2026_stateless_and_2025_stateful_streamable_http() {
        let dir = tempfile::tempdir().unwrap();
        let state = AgentOrchestratorState::default();
        let (ctx_id, token, port) = register_test_context(&state, dir.path()).await;
        let valid_host = format!("127.0.0.1:{port}");

        // 1. Missing auth must return 401; evil Host header must return 403 (DNS rebinding guard)
        let (unauth_status, _, _) = post_mcp(
            &state.inner,
            &ctx_id,
            None,
            Some(&valid_host),
            &[],
            json!({"jsonrpc":"2.0","id":1,"method":"server/discover"}),
        )
        .await;
        assert_eq!(unauth_status, StatusCode::UNAUTHORIZED);

        let (bad_host_status, _, _) = post_mcp(
            &state.inner,
            &ctx_id,
            Some(&token),
            Some("evil.example.com:43210"),
            &[],
            json!({"jsonrpc":"2.0","id":1,"method":"server/discover"}),
        )
        .await;
        assert_eq!(bad_host_status, StatusCode::FORBIDDEN);

        // 2. MCP 2026-07-28 stateless discovery + direct tools/list without initialize
        let (discover_status, discover_headers, discover_body) = post_mcp(
            &state.inner,
            &ctx_id,
            Some(&token),
            Some(&valid_host),
            &[("mcp-method", "server/discover")],
            json!({"jsonrpc":"2.0","id":1,"method":"server/discover"}),
        )
        .await;
        assert_eq!(discover_status, StatusCode::OK);
        assert_eq!(
            discover_headers
                .get("mcp-protocol-version")
                .and_then(|v| v.to_str().ok()),
            Some("2026-07-28")
        );
        assert_eq!(discover_body["result"]["protocolVersions"][0], "2026-07-28");

        let (list_status, _, list_body) = post_mcp(
            &state.inner,
            &ctx_id,
            Some(&token),
            Some(&valid_host),
            &[("mcp-method", "tools/list")],
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/list",
                "params": { "_meta": { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } }
            }),
        )
        .await;
        assert_eq!(list_status, StatusCode::OK);
        let tools = list_body["result"]["tools"].as_array().unwrap();
        assert!(tools.iter().any(|t| t["name"] == "nodal_step_dispatch"));

        // 3. MCP 2025-11-25 stateful initialize + initialized notification + roster tool call
        let (init_status, init_headers, init_body) = post_mcp(
            &state.inner,
            &ctx_id,
            Some(&token),
            Some(&valid_host),
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": { "name": "test-codex", "version": "1.0" }
                }
            }),
        )
        .await;
        assert_eq!(init_status, StatusCode::OK);
        assert!(init_headers.get("mcp-session-id").is_some());
        assert_eq!(init_body["result"]["protocolVersion"], "2025-11-25");

        let (notif_status, _, _) = post_mcp(
            &state.inner,
            &ctx_id,
            Some(&token),
            Some(&valid_host),
            &[],
            json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
        )
        .await;
        assert_eq!(notif_status, StatusCode::ACCEPTED);

        let (roster_status, _, roster_body) = post_mcp(
            &state.inner,
            &ctx_id,
            Some(&token),
            Some(&valid_host),
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": { "name": "nodal_roster_list", "arguments": {} }
            }),
        )
        .await;
        assert_eq!(roster_status, StatusCode::OK);
        let members = roster_body["result"]["structuredContent"]["members"]
            .as_array()
            .unwrap();
        assert_eq!(members.len(), 2);
        assert_eq!(members[1]["recommendedForCrossEngineReview"], true);
    }

    #[tokio::test]
    async fn l2_auto_approves_readonly_plan_and_enforces_objective_verdict_gate() {
        let dir = tempfile::tempdir().unwrap();
        let state = AgentOrchestratorState::default();
        let (ctx_id, token, port) = register_test_context(&state, dir.path()).await;
        let valid_host = format!("127.0.0.1:{port}");

        let (plan_status, _, plan_resp) = post_mcp(
            &state.inner,
            &ctx_id,
            Some(&token),
            Some(&valid_host),
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "nodal_plan_upsert",
                    "arguments": {
                        "title": "Review uncommitted changes",
                        "userRequest": "让代码实现智能体 review 当前未提交的代码，只review 不要修复",
                        "acceptanceCriteria": ["Only review, zero file modifications"],
                        "constraints": ["Do not edit files"],
                        "steps": [{
                            "id": "s1",
                            "title": "Read-only code review",
                            "assigneeRoleId": "代码实现",
                            "mode": "read_only",
                            "goal": "Review uncommitted changes"
                        }]
                    }
                }
            }),
        )
        .await;
        assert_eq!(plan_status, StatusCode::OK);

        let plan_id = plan_resp["result"]["structuredContent"]["planId"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(plan_resp["result"]["structuredContent"]["approved"], true);

        // Simulate a read-only contract violation on that step -> objective verdict gate MUST block acceptance!
        {
            let mut plans = state.inner.plans.write().await;
            plans.get_mut(&plan_id).unwrap().steps[0].contract_violation = true;
        }

        let (verdict_status, _, verdict_resp) = post_mcp(
            &state.inner,
            &ctx_id,
            Some(&token),
            Some(&valid_host),
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {
                    "name": "nodal_task_verdict",
                    "arguments": {
                        "planId": plan_id,
                        "verdict": "accepted",
                        "summary": "All good"
                    }
                }
            }),
        )
        .await;
        assert_eq!(verdict_status, StatusCode::OK);
        assert_eq!(
            verdict_resp["result"]["structuredContent"]["objectiveChecksPassed"],
            false
        );
    }

    #[tokio::test]
    async fn workspace_fingerprint_detects_untracked_and_modified_files() {
        let dir = tempfile::tempdir().unwrap();
        let _ = std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(dir.path())
            .status();
        let fp1 = compute_workspace_fingerprint(&dir.path().to_string_lossy()).await;
        std::fs::write(dir.path().join("sneaky_edit.txt"), "oops").unwrap();
        let fp2 = compute_workspace_fingerprint(&dir.path().to_string_lossy()).await;
        assert_ne!(fp1.fingerprint, fp2.fingerprint);
        assert!(fp2.dirty_files.iter().any(|f| f == "sneaky_edit.txt"));
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn enforces_distinct_runtime_gates_for_l1_l2_and_l3() {
        let dir = tempfile::tempdir().unwrap();

        // 1. L3: write plan auto-approves immediately without blocking
        let state_l3 = AgentOrchestratorState::default();
        let (ctx_l3, tok_l3, port_l3) = register_test_context(&state_l3, dir.path()).await;
        state_l3
            .inner
            .contexts
            .write()
            .await
            .get_mut(&ctx_l3)
            .unwrap()
            .config
            .autonomy_level = AutonomyLevel::L3;
        let host_l3 = format!("127.0.0.1:{port_l3}");
        let (st_l3, _, body_l3) = post_mcp(
            &state_l3.inner,
            &ctx_l3,
            Some(&tok_l3),
            Some(&host_l3),
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 21,
                "method": "tools/call",
                "params": {
                    "name": "nodal_plan_upsert",
                    "arguments": {
                        "title": "Implement feature",
                        "userRequest": "Write code",
                        "acceptanceCriteria": ["Tests pass"],
                        "steps": [{
                            "id": "w1",
                            "title": "Write file",
                            "assigneeRoleId": "代码实现",
                            "mode": "write",
                            "goal": "Implement"
                        }]
                    }
                }
            }),
        )
        .await;
        assert_eq!(st_l3, StatusCode::OK);
        assert_eq!(body_l3["result"]["structuredContent"]["approved"], true);

        // 2. L2: write plan pauses for human approval until resolved
        let state_l2 = Arc::new(AgentOrchestratorState::default());
        let (ctx_l2, tok_l2, port_l2) = register_test_context(&state_l2, dir.path()).await;
        let host_l2 = format!("127.0.0.1:{port_l2}");
        let state_l2_bg = Arc::clone(&state_l2);
        let resolver = tokio::spawn(async move {
            loop {
                let maybe_id = {
                    let guard = state_l2_bg.inner.pending_decisions.lock().unwrap();
                    guard.keys().next().cloned()
                };
                if let Some(id) = maybe_id {
                    state_l2_bg
                        .resolve_decision(&OrchestratorDecisionInput {
                            decision_id: id,
                            approved: true,
                            answer: None,
                        })
                        .unwrap();
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        });
        let (st_l2, _, body_l2) = post_mcp(
            &state_l2.inner,
            &ctx_l2,
            Some(&tok_l2),
            Some(&host_l2),
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 22,
                "method": "tools/call",
                "params": {
                    "name": "nodal_plan_upsert",
                    "arguments": {
                        "title": "Implement under L2",
                        "userRequest": "Write code",
                        "acceptanceCriteria": ["Tests pass"],
                        "steps": [{
                            "id": "w1",
                            "title": "Write file",
                            "assigneeRoleId": "代码实现",
                            "mode": "write",
                            "goal": "Implement"
                        }]
                    }
                }
            }),
        )
        .await;
        resolver.await.unwrap();
        assert_eq!(st_l2, StatusCode::OK);
        assert_eq!(body_l2["result"]["structuredContent"]["approved"], true);

        // 3. L1: per-step dispatch pauses for human approval and respects rejection
        let state_l1 = Arc::new(AgentOrchestratorState::default());
        let (ctx_l1, tok_l1, port_l1) = register_test_context(&state_l1, dir.path()).await;
        state_l1
            .inner
            .contexts
            .write()
            .await
            .get_mut(&ctx_l1)
            .unwrap()
            .config
            .autonomy_level = AutonomyLevel::L1;
        let host_l1 = format!("127.0.0.1:{port_l1}");
        let state_l1_bg = Arc::clone(&state_l1);
        let rejecter = tokio::spawn(async move {
            loop {
                let maybe_id = {
                    let guard = state_l1_bg.inner.pending_decisions.lock().unwrap();
                    guard.keys().next().cloned()
                };
                if let Some(id) = maybe_id {
                    state_l1_bg
                        .resolve_decision(&OrchestratorDecisionInput {
                            decision_id: id,
                            approved: true,
                            answer: Some("Skip".to_string()),
                        })
                        .unwrap();
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        });
        let (st_l1, _, body_l1) = post_mcp(
            &state_l1.inner,
            &ctx_l1,
            Some(&tok_l1),
            Some(&host_l1),
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 23,
                "method": "tools/call",
                "params": {
                    "name": "nodal_step_dispatch",
                    "arguments": {
                        "targetRoleId": "代码实现",
                        "mode": "read_only",
                        "title": "Inspect code",
                        "goal": "Read-only check"
                    }
                }
            }),
        )
        .await;
        rejecter.await.unwrap();
        assert_eq!(st_l1, StatusCode::OK);
        assert_eq!(
            body_l1["result"]["structuredContent"]["status"],
            "rejected_by_human"
        );
    }

    #[cfg(not(feature = "mac-app-store"))]
    #[tokio::test]
    #[ignore = "Live integration smoke test invoking real local codex and agy binaries"]
    async fn live_codex_and_agy_mcp_handshake_smoke() {
        use super::super::agent_cli_driver::{CliLaunchExtras, prepare_cli_launch};
        use super::super::agent_tools::resolve_native_tool_binary;

        let dir = tempfile::tempdir().unwrap();
        let _ = std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(dir.path())
            .status();
        std::fs::write(dir.path().join("README.md"), "# Test repo\n").unwrap();

        let state = AgentOrchestratorState::default();
        let (endpoint, _guard) = state
            .register_turn_context(
                None,
                dir.path().to_string_lossy().to_string(),
                AgentNativeToolKind::Codex,
                sample_config(),
            )
            .await
            .unwrap();

        println!("MCP endpoint: {}", endpoint.url);

        // 1. Live Codex test: verify real Codex connects to our Streamable HTTP MCP server & calls nodal_roster_list
        if let Some(codex_bin) = resolve_native_tool_binary(AgentNativeToolKind::Codex) {
            let prompt = "Call the MCP tool `nodal_roster_list` from server `nodal_orchestrator` right now, then reply with ONLY the names of the members it returned. Do not run shell commands.";
            let prepared = prepare_cli_launch(
                AgentNativeToolKind::Codex,
                prompt,
                None,
                &CliLaunchExtras {
                    read_only: true,
                    mcp_endpoint: Some(endpoint.clone()),
                },
            )
            .unwrap();
            let mut cmd = tokio::process::Command::new(&codex_bin);
            cmd.args(&prepared.args).current_dir(dir.path());
            for (k, v) in &prepared.extra_env {
                cmd.env(k, v);
            }
            let out = cmd.output().await.unwrap();
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            println!(
                "=== CODEX exit={:?} ===\nSTDOUT:\n{stdout}\nSTDERR:\n{stderr}",
                out.status.code()
            );
            assert!(out.status.success(), "Codex failed: {stderr}");
            assert!(
                stdout.contains("代码实现"),
                "Expected Codex to invoke nodal_roster_list and receive 代码实现 from our MCP server"
            );
        }

        // 2. Live Antigravity (`agy`) test: verify `--mode plan` read-only specialist turn succeeds cleanly
        if let Some(agy_bin) = resolve_native_tool_binary(AgentNativeToolKind::Antigravity) {
            let prompt = "Read README.md and reply in one sentence with its heading. Strictly read-only, do not edit any file.";
            let prepared = prepare_cli_launch(
                AgentNativeToolKind::Antigravity,
                prompt,
                None,
                &CliLaunchExtras {
                    read_only: true,
                    mcp_endpoint: None,
                },
            )
            .unwrap();
            let mut cmd = tokio::process::Command::new(&agy_bin);
            cmd.args(&prepared.args).current_dir(dir.path());
            let out = cmd.output().await.unwrap();
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            println!(
                "=== AGY READ-ONLY exit={:?} ===\nSTDOUT:\n{stdout}\nSTDERR:\n{stderr}",
                out.status.code()
            );
            assert!(out.status.success(), "agy read-only failed: {stderr}");
        }
    }
}
