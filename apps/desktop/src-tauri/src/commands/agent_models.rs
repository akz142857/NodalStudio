//! Multi-model connection keyring, connectivity test, model listing, and chat completion commands.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::State;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use zeroize::{Zeroize, Zeroizing};

use crate::{AppState, safe_store_error};

const AGENT_KEYRING_SERVICE: &str = "com.claycosmos.nodalstudio.agent";
const ANTHROPIC_API_VERSION: &str = "2023-06-01";
static AGENT_KEYRING_SEMAPHORE: Semaphore = Semaphore::const_new(1);

#[derive(Default)]
pub(crate) struct AgentModelState {
    active_requests: Arc<Mutex<HashMap<String, CancellationToken>>>,
}

struct ActiveRequestGuard {
    active_requests: Arc<Mutex<HashMap<String, CancellationToken>>>,
    request_id: String,
}

impl Drop for ActiveRequestGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.active_requests.lock() {
            guard.remove(&self.request_id);
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AgentProviderKind {
    Openai,
    Anthropic,
    Gemini,
    OpenaiCompatible,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveAgentSecretInput {
    pub connection_id: String,
    pub api_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionIdInput {
    pub connection_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionIdsInput {
    pub connection_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TestAgentConnectionInput {
    pub connection_id: String,
    pub provider: AgentProviderKind,
    pub endpoint: String,
    pub model: Option<String>,
    pub timeout_seconds: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentConnectionTestResult {
    pub ok: bool,
    pub provider: AgentProviderKind,
    pub model: Option<String>,
    pub latency_ms: u64,
    pub tested_at: String,
    pub message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListAgentModelsInput {
    pub connection_id: String,
    pub provider: AgentProviderKind,
    pub endpoint: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentModelsListResult {
    pub models: Vec<String>,
    pub supported: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentChatRequestInput {
    pub request_id: String,
    pub connection_id: String,
    pub provider: AgentProviderKind,
    pub endpoint: String,
    pub model: String,
    pub messages: Vec<AgentChatMessage>,
    pub temperature: Option<f32>,
    pub max_tokens: Option<u32>,
    pub timeout_seconds: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentChatResponse {
    pub request_id: String,
    pub provider: AgentProviderKind,
    pub model: String,
    pub content: String,
    pub finish_reason: Option<String>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub latency_ms: u64,
    pub completed_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CancelAgentChatInput {
    pub request_id: String,
}

fn validate_connection_id(id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err("invalid_input::Invalid model connection identifier.".into());
    }
    Ok(trimmed.to_owned())
}

fn keyring_account(connection_id: &str) -> String {
    format!("nodalstudio.agent.connection.{connection_id}")
}

fn local_provider(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}

fn model_client(base: &Url, timeout: u64) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(timeout));
    if local_provider(base) {
        // Local excerpts and credentials must stay off the system HTTP proxy.
        builder = builder
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none());
    }
    builder
        .build()
        .map_err(|_| "network_error::Could not initialize HTTP client.".to_owned())
}

fn validate_endpoint_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("invalid_input::Model connection endpoint is required.".into());
    }
    let url = Url::parse(trimmed)
        .map_err(|_| "invalid_input::Model connection endpoint must be a valid URL.".to_owned())?;
    if url.scheme() != "https" && !(url.scheme() == "http" && local_provider(&url)) {
        return Err(
            "invalid_input::Remote model endpoints must use HTTPS (HTTP is only allowed for localhost)."
                .into(),
        );
    }
    Ok(url)
}

fn build_chat_url(base: &Url, provider: AgentProviderKind) -> Result<Url, String> {
    let mut s = base.as_str().trim_end_matches('/').to_owned();
    match provider {
        AgentProviderKind::Anthropic => {
            if !s.ends_with("/messages") {
                if s.ends_with("/v1") {
                    s.push_str("/messages");
                } else {
                    s.push_str("/v1/messages");
                }
            }
        }
        AgentProviderKind::Openai
        | AgentProviderKind::Gemini
        | AgentProviderKind::OpenaiCompatible => {
            if !s.ends_with("/chat/completions") {
                s.push_str("/chat/completions");
            }
        }
    }
    Url::parse(&s).map_err(|_| "invalid_input::Could not construct chat endpoint URL.".to_owned())
}

fn build_models_url(base: &Url, provider: AgentProviderKind) -> Result<Url, String> {
    let mut s = base.as_str().trim_end_matches('/').to_owned();
    if let Some(stripped) = s.strip_suffix("/chat/completions") {
        s = stripped.to_owned();
    } else if let Some(stripped) = s.strip_suffix("/messages") {
        s = stripped.to_owned();
    }
    match provider {
        AgentProviderKind::Anthropic => {
            if s.ends_with("/v1") {
                s.push_str("/models");
            } else {
                s.push_str("/v1/models");
            }
        }
        AgentProviderKind::Openai
        | AgentProviderKind::Gemini
        | AgentProviderKind::OpenaiCompatible => {
            if !s.ends_with("/models") {
                s.push_str("/models");
            }
        }
    }
    Url::parse(&s).map_err(|_| "invalid_input::Could not construct models endpoint URL.".to_owned())
}

fn map_http_status_error(status: reqwest::StatusCode, body_hint: &str) -> String {
    let safe_hint = body_hint
        .lines()
        .next()
        .unwrap_or("")
        .chars()
        .take(200)
        .collect::<String>();
    let suffix = if safe_hint.is_empty() {
        String::new()
    } else {
        format!(": {safe_hint}")
    };
    match status.as_u16() {
        401 | 403 => format!(
            "auth_failed::Authentication failed (HTTP {}). Check your API key{suffix}",
            status.as_u16()
        ),
        429 => format!(
            "rate_limited::Rate limit or quota exceeded (HTTP {}){suffix}",
            status.as_u16()
        ),
        code => format!("provider_error::Provider returned HTTP {code}{suffix}"),
    }
}

fn extract_error_message(body: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.pointer("/error/message")
                .or_else(|| v.pointer("/message"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .unwrap_or_default()
}

fn build_anthropic_payload(
    model: &str,
    messages: &[AgentChatMessage],
    temperature: Option<f32>,
    max_tokens: Option<u32>,
) -> Value {
    let system_parts: Vec<&str> = messages
        .iter()
        .filter(|m| m.role == "system" && !m.content.trim().is_empty())
        .map(|m| m.content.as_str())
        .collect();
    let conversation: Vec<Value> = messages
        .iter()
        .filter(|m| m.role != "system")
        .map(|m| {
            let role = if m.role == "assistant" {
                "assistant"
            } else {
                "user"
            };
            json!({ "role": role, "content": m.content })
        })
        .collect();
    let mut body = json!({
        "model": model,
        "max_tokens": max_tokens.unwrap_or(4096),
        "messages": conversation,
    });
    if !system_parts.is_empty() {
        body["system"] = json!(system_parts.join("\n\n"));
    }
    if let Some(temp) = temperature {
        body["temperature"] = json!(temp);
    }
    body
}

fn is_openai_reasoning_or_gpt5(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower.starts_with("gpt-5")
        || lower.starts_with("o1")
        || lower.starts_with("o3")
        || lower.starts_with("o4")
}

fn build_openai_payload(
    provider: AgentProviderKind,
    model: &str,
    messages: &[AgentChatMessage],
    temperature: Option<f32>,
    max_tokens: Option<u32>,
) -> Value {
    let msgs: Vec<Value> = messages
        .iter()
        .map(|m| json!({ "role": m.role, "content": m.content }))
        .collect();
    let mut body = json!({
        "model": model,
        "messages": msgs,
    });
    let reasoning_model = is_openai_reasoning_or_gpt5(model);
    if let Some(temp) = temperature
        && !reasoning_model
    {
        body["temperature"] = json!(temp);
    }
    if let Some(limit) = max_tokens {
        let use_completion_tokens = matches!(
            provider,
            AgentProviderKind::Openai | AgentProviderKind::Gemini
        ) || reasoning_model;
        if use_completion_tokens {
            body["max_completion_tokens"] = json!(limit);
        } else {
            body["max_tokens"] = json!(limit);
        }
    }
    body
}

struct ParsedProviderResponse {
    content: String,
    finish_reason: Option<String>,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
}

fn parse_provider_response(
    provider: AgentProviderKind,
    envelope: &Value,
) -> Result<ParsedProviderResponse, String> {
    match provider {
        AgentProviderKind::Anthropic => {
            let text = envelope
                .pointer("/content")
                .and_then(Value::as_array)
                .map(|blocks| {
                    blocks
                        .iter()
                        .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                        .filter_map(|b| b.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "provider_error::Anthropic returned no text content.".to_owned())?;
            let finish_reason = envelope
                .pointer("/stop_reason")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let input_tokens = envelope
                .pointer("/usage/input_tokens")
                .and_then(Value::as_u64);
            let output_tokens = envelope
                .pointer("/usage/output_tokens")
                .and_then(Value::as_u64);
            Ok(ParsedProviderResponse {
                content: text,
                finish_reason,
                input_tokens,
                output_tokens,
            })
        }
        AgentProviderKind::Openai
        | AgentProviderKind::Gemini
        | AgentProviderKind::OpenaiCompatible => {
            let text = envelope
                .pointer("/choices/0/message/content")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .ok_or_else(|| {
                    "provider_error::Provider returned no textual response.".to_owned()
                })?;
            let finish_reason = envelope
                .pointer("/choices/0/finish_reason")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let input_tokens = envelope
                .pointer("/usage/prompt_tokens")
                .and_then(Value::as_u64);
            let output_tokens = envelope
                .pointer("/usage/completion_tokens")
                .and_then(Value::as_u64);
            Ok(ParsedProviderResponse {
                content: text,
                finish_reason,
                input_tokens,
                output_tokens,
            })
        }
    }
}

async fn load_agent_secret(
    connection_id: &str,
    cancellation: Option<&CancellationToken>,
) -> Result<Zeroizing<String>, String> {
    let account = keyring_account(connection_id);
    let permit = tokio::time::timeout(Duration::from_secs(30), AGENT_KEYRING_SEMAPHORE.acquire())
        .await
        .map_err(|_| "timeout::Keychain lookup timed out.".to_owned())?
        .map_err(|_| "keyring_error::Credential store is unavailable.".to_owned())?;
    let lookup = tokio::task::spawn_blocking(move || {
        let entry = keyring::Entry::new(AGENT_KEYRING_SERVICE, &account)
            .map_err(|_| "keyring_error::Could not access the system keychain.".to_owned())?;
        match entry.get_password() {
            Ok(secret) if !secret.trim().is_empty() => Ok(Zeroizing::new(secret)),
            Ok(_) | Err(keyring::Error::NoEntry) => Err(
                "missing_key::No API key is configured for this connection on this device.".into(),
            ),
            Err(_) => {
                Err("keyring_error::Could not read the API key from the system keychain.".into())
            }
        }
    });
    let timed_lookup = tokio::time::timeout(Duration::from_secs(30), lookup);
    let result = if let Some(token) = cancellation {
        tokio::select! {
            () = token.cancelled() => return Err("cancelled::Request was cancelled.".into()),
            res = timed_lookup => res,
        }
    } else {
        timed_lookup.await
    };
    drop(permit);
    result
        .map_err(|_| "timeout::Keychain lookup timed out.".to_owned())?
        .map_err(|_| "keyring_error::Keychain lookup failed.".to_owned())?
}

fn normalized_url_host(url: &Url) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    match url.port() {
        Some(port) => Some(format!("{host}:{port}")),
        None => Some(host),
    }
}

async fn ensure_host_confirmed(
    state: &AppState,
    connection_id: &str,
    base_url: &Url,
) -> Result<(), String> {
    let expected_host = normalized_url_host(base_url)
        .ok_or_else(|| "invalid_input::Endpoint URL must include a valid host.".to_owned())?;
    let records = state
        .store
        .list_workspace_records(Some("agent_connection"), Some("global"), false)
        .await
        .map_err(safe_store_error)?;
    let confirmed_host = records
        .into_iter()
        .find(|record| record.record_key == connection_id)
        .and_then(|record| serde_json::from_str::<Value>(&record.payload_json).ok())
        .and_then(|value| {
            value
                .get("confirmedHost")
                .and_then(Value::as_str)
                .map(|host| host.trim().to_ascii_lowercase())
                .filter(|host| !host.is_empty())
        });
    if confirmed_host.as_deref() != Some(expected_host.as_str()) {
        return Err(
            "invalid_input::Endpoint host has not been confirmed for this API key on this device. Edit and confirm the connection in Settings first."
                .into(),
        );
    }
    Ok(())
}

async fn ensure_remote_allowed(state: &AppState) -> Result<(), String> {
    super::agent_cli_driver::ensure_remote_ai_allowed(&state.store, None).await?;
    state
        .store
        .record_external_access("ai", "attempted")
        .await
        .map_err(safe_store_error)?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn save_agent_connection_secret(
    input: SaveAgentSecretInput,
) -> Result<(), String> {
    let connection_id = validate_connection_id(&input.connection_id)?;
    let mut api_key = input.api_key.trim().to_owned();
    if api_key.is_empty() {
        return Err("invalid_input::API key cannot be empty.".into());
    }
    let account = keyring_account(&connection_id);
    let permit = AGENT_KEYRING_SEMAPHORE
        .acquire()
        .await
        .map_err(|_| "keyring_error::Credential store is unavailable.".to_owned())?;
    let res = tokio::task::spawn_blocking(move || {
        let entry = keyring::Entry::new(AGENT_KEYRING_SERVICE, &account)
            .map_err(|_| "keyring_error::Could not access the system keychain.".to_owned())?;
        let out = entry.set_password(&api_key).map_err(|_| {
            "keyring_error::Could not save the API key in the system keychain.".to_owned()
        });
        api_key.zeroize();
        out
    })
    .await;
    drop(permit);
    res.map_err(|_| "keyring_error::Keychain write failed.".to_owned())?
}

#[tauri::command]
pub(crate) async fn clear_agent_connection_secret(input: ConnectionIdInput) -> Result<(), String> {
    let connection_id = validate_connection_id(&input.connection_id)?;
    let account = keyring_account(&connection_id);
    let permit = AGENT_KEYRING_SEMAPHORE
        .acquire()
        .await
        .map_err(|_| "keyring_error::Credential store is unavailable.".to_owned())?;
    let res = tokio::task::spawn_blocking(move || {
        let entry = keyring::Entry::new(AGENT_KEYRING_SERVICE, &account)
            .map_err(|_| "keyring_error::Could not access the system keychain.".to_owned())?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => {
                Err("keyring_error::Could not remove the API key from the system keychain.".into())
            }
        }
    })
    .await;
    drop(permit);
    res.map_err(|_| "keyring_error::Keychain delete failed.".to_owned())?
}

#[tauri::command]
pub(crate) async fn get_agent_connection_secret_statuses(
    input: ConnectionIdsInput,
) -> Result<HashMap<String, bool>, String> {
    let mut validated = Vec::with_capacity(input.connection_ids.len());
    for id in &input.connection_ids {
        if let Ok(clean) = validate_connection_id(id) {
            validated.push(clean);
        }
    }
    let permit = AGENT_KEYRING_SEMAPHORE
        .acquire()
        .await
        .map_err(|_| "keyring_error::Credential store is unavailable.".to_owned())?;
    let res = tokio::task::spawn_blocking(move || {
        let mut statuses = HashMap::with_capacity(validated.len());
        for id in validated {
            let account = keyring_account(&id);
            let configured = keyring::Entry::new(AGENT_KEYRING_SERVICE, &account)
                .ok()
                .and_then(|entry| entry.get_password().ok())
                .is_some_and(|mut secret| {
                    let ok = !secret.trim().is_empty();
                    secret.zeroize();
                    ok
                });
            statuses.insert(id, configured);
        }
        statuses
    })
    .await;
    drop(permit);
    res.map_err(|_| "keyring_error::Keychain status check failed.".to_owned())
}

#[tauri::command]
pub(crate) async fn list_agent_connection_models(
    input: ListAgentModelsInput,
    state: State<'_, AppState>,
) -> Result<AgentModelsListResult, String> {
    let connection_id = validate_connection_id(&input.connection_id)?;
    let base_url = validate_endpoint_url(&input.endpoint)?;
    ensure_host_confirmed(&state, &connection_id, &base_url).await?;
    ensure_remote_allowed(&state).await?;
    let api_key = load_agent_secret(&connection_id, None).await?;
    let models_url = build_models_url(&base_url, input.provider)?;

    let client = model_client(&base_url, 20)?;
    let mut req = client.get(models_url);
    req = match input.provider {
        AgentProviderKind::Anthropic => req
            .header("x-api-key", api_key.as_str())
            .header("anthropic-version", ANTHROPIC_API_VERSION),
        AgentProviderKind::Openai
        | AgentProviderKind::Gemini
        | AgentProviderKind::OpenaiCompatible => req.bearer_auth(api_key.as_str()),
    };
    let response = req.send().await;
    drop(api_key);

    let response = response.map_err(|err| {
        if err.is_timeout() {
            "timeout::Model list request timed out.".to_owned()
        } else {
            "network_error::Could not reach the model provider endpoint.".to_owned()
        }
    })?;
    let status = response.status();
    if status.as_u16() == 404 || status.as_u16() == 405 {
        return Ok(AgentModelsListResult {
            models: Vec::new(),
            supported: false,
        });
    }
    let body = response
        .text()
        .await
        .map_err(|_| "network_error::Failed to read model list response.".to_owned())?;
    if !status.is_success() {
        return Err(map_http_status_error(status, &extract_error_message(&body)));
    }
    let parsed: Value = serde_json::from_str(&body)
        .map_err(|_| "provider_error::Model list response was not valid JSON.".to_owned())?;
    let mut models: Vec<String> = parsed
        .pointer("/data")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("id").and_then(Value::as_str).map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    models.sort();
    models.dedup();
    Ok(AgentModelsListResult {
        models,
        supported: true,
    })
}

#[tauri::command]
pub(crate) async fn test_agent_connection(
    input: TestAgentConnectionInput,
    state: State<'_, AppState>,
) -> Result<AgentConnectionTestResult, String> {
    let connection_id = validate_connection_id(&input.connection_id)?;
    let base_url = validate_endpoint_url(&input.endpoint)?;
    ensure_host_confirmed(&state, &connection_id, &base_url).await?;
    ensure_remote_allowed(&state).await?;
    let api_key = load_agent_secret(&connection_id, None).await?;
    let timeout_secs = input.timeout_seconds.unwrap_or(30).clamp(5, 120);
    let started = Instant::now();

    let client = model_client(&base_url, timeout_secs)?;

    let model = input
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let response = if let Some(ref model_name) = model {
        let chat_url = build_chat_url(&base_url, input.provider)?;
        let messages = vec![AgentChatMessage {
            role: "user".into(),
            content: "Reply with OK.".into(),
        }];
        let payload = match input.provider {
            AgentProviderKind::Anthropic => {
                build_anthropic_payload(model_name, &messages, None, Some(64))
            }
            AgentProviderKind::Openai
            | AgentProviderKind::Gemini
            | AgentProviderKind::OpenaiCompatible => {
                build_openai_payload(input.provider, model_name, &messages, None, Some(64))
            }
        };
        let mut req = client.post(chat_url).json(&payload);
        req = match input.provider {
            AgentProviderKind::Anthropic => req
                .header("x-api-key", api_key.as_str())
                .header("anthropic-version", ANTHROPIC_API_VERSION),
            AgentProviderKind::Openai
            | AgentProviderKind::Gemini
            | AgentProviderKind::OpenaiCompatible => req.bearer_auth(api_key.as_str()),
        };
        req.send().await
    } else {
        let models_url = build_models_url(&base_url, input.provider)?;
        let mut req = client.get(models_url);
        req = match input.provider {
            AgentProviderKind::Anthropic => req
                .header("x-api-key", api_key.as_str())
                .header("anthropic-version", ANTHROPIC_API_VERSION),
            AgentProviderKind::Openai
            | AgentProviderKind::Gemini
            | AgentProviderKind::OpenaiCompatible => req.bearer_auth(api_key.as_str()),
        };
        req.send().await
    };
    drop(api_key);

    let response = response.map_err(|err| {
        if err.is_timeout() {
            "timeout::Connection test timed out.".to_owned()
        } else {
            "network_error::Could not connect to the provider endpoint.".to_owned()
        }
    })?;
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|_| "network_error::Failed to read connection test response.".to_owned())?;
    if !status.is_success() {
        return Err(map_http_status_error(status, &extract_error_message(&body)));
    }
    let latency_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    Ok(AgentConnectionTestResult {
        ok: true,
        provider: input.provider,
        model,
        latency_ms,
        tested_at: Utc::now().to_rfc3339(),
        message: Some("Connection verified.".into()),
    })
}

#[tauri::command]
#[allow(clippy::too_many_lines)]
pub(crate) async fn send_agent_chat_completion(
    input: AgentChatRequestInput,
    state: State<'_, AppState>,
    agent_state: State<'_, AgentModelState>,
) -> Result<AgentChatResponse, String> {
    let request_id = input.request_id.trim().to_owned();
    if request_id.is_empty() || request_id.len() > 128 {
        return Err("invalid_input::Invalid request identifier.".into());
    }
    let connection_id = validate_connection_id(&input.connection_id)?;
    let model = input.model.trim().to_owned();
    if model.is_empty() {
        return Err("invalid_input::Model name is required.".into());
    }
    if input.messages.is_empty() {
        return Err("invalid_input::At least one message is required.".into());
    }
    let base_url = validate_endpoint_url(&input.endpoint)?;
    ensure_host_confirmed(&state, &connection_id, &base_url).await?;
    ensure_remote_allowed(&state).await?;

    let token = CancellationToken::new();
    {
        let mut guard = agent_state
            .active_requests
            .lock()
            .map_err(|_| "internal_error::Request registry lock failed.".to_owned())?;
        guard.insert(request_id.clone(), token.clone());
    }
    let _cleanup = ActiveRequestGuard {
        active_requests: Arc::clone(&agent_state.active_requests),
        request_id: request_id.clone(),
    };

    let api_key = load_agent_secret(&connection_id, Some(&token)).await?;
    let chat_url = build_chat_url(&base_url, input.provider)?;
    let timeout_secs = input.timeout_seconds.unwrap_or(90).clamp(10, 300);
    let started = Instant::now();

    let payload = match input.provider {
        AgentProviderKind::Anthropic => {
            build_anthropic_payload(&model, &input.messages, input.temperature, input.max_tokens)
        }
        AgentProviderKind::Openai
        | AgentProviderKind::Gemini
        | AgentProviderKind::OpenaiCompatible => build_openai_payload(
            input.provider,
            &model,
            &input.messages,
            input.temperature,
            input.max_tokens,
        ),
    };

    let client = model_client(&base_url, timeout_secs)?;
    let mut req = client.post(chat_url).json(&payload);
    req = match input.provider {
        AgentProviderKind::Anthropic => req
            .header("x-api-key", api_key.as_str())
            .header("anthropic-version", ANTHROPIC_API_VERSION),
        AgentProviderKind::Openai
        | AgentProviderKind::Gemini
        | AgentProviderKind::OpenaiCompatible => req.bearer_auth(api_key.as_str()),
    };

    let send_future = req.send();
    let response_result = tokio::select! {
        () = token.cancelled() => {
            drop(api_key);
            return Err("cancelled::Request was cancelled.".into());
        }
        res = send_future => res,
    };
    drop(api_key);

    let response = response_result.map_err(|err| {
        if err.is_timeout() {
            "timeout::Model request timed out.".to_owned()
        } else {
            "network_error::Could not reach the model provider.".to_owned()
        }
    })?;
    let status = response.status();
    let body_result = tokio::select! {
        () = token.cancelled() => return Err("cancelled::Request was cancelled.".into()),
        res = response.text() => res,
    };
    let body =
        body_result.map_err(|_| "network_error::Failed to read provider response.".to_owned())?;
    if !status.is_success() {
        return Err(map_http_status_error(status, &extract_error_message(&body)));
    }
    let envelope: Value = serde_json::from_str(&body)
        .map_err(|_| "provider_error::Provider returned invalid JSON.".to_owned())?;
    let parsed = parse_provider_response(input.provider, &envelope)?;
    let latency_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

    Ok(AgentChatResponse {
        request_id,
        provider: input.provider,
        model,
        content: parsed.content,
        finish_reason: parsed.finish_reason,
        input_tokens: parsed.input_tokens,
        output_tokens: parsed.output_tokens,
        latency_ms,
        completed_at: Utc::now().to_rfc3339(),
    })
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn cancel_agent_chat_request(
    input: CancelAgentChatInput,
    agent_state: State<'_, AgentModelState>,
) -> Result<bool, String> {
    let guard = agent_state
        .active_requests
        .lock()
        .map_err(|_| "internal_error::Request registry lock failed.".to_owned())?;
    if let Some(token) = guard.get(input.request_id.trim()) {
        token.cancel();
        Ok(true)
    } else {
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_endpoint_https_and_loopback_rules() {
        assert!(local_provider(
            &validate_endpoint_url("http://[::1]:1234/v1").unwrap()
        ));
        assert!(!local_provider(
            &validate_endpoint_url("https://localhost.example/v1").unwrap()
        ));
        assert!(validate_endpoint_url("https://api.openai.com/v1").is_ok());
        assert!(validate_endpoint_url("http://localhost:11434/v1").is_ok());
        assert!(validate_endpoint_url("http://127.0.0.1:8080/v1").is_ok());
        assert!(validate_endpoint_url("http://api.openai.com/v1").is_err());
        assert!(validate_endpoint_url("ftp://example.com").is_err());
    }

    #[test]
    fn builds_provider_specific_chat_and_models_urls() {
        let anthropic = Url::parse("https://api.anthropic.com").unwrap();
        assert_eq!(
            build_chat_url(&anthropic, AgentProviderKind::Anthropic)
                .unwrap()
                .as_str(),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            build_models_url(&anthropic, AgentProviderKind::Anthropic)
                .unwrap()
                .as_str(),
            "https://api.anthropic.com/v1/models"
        );

        let gemini = Url::parse("https://generativelanguage.googleapis.com/v1beta/openai").unwrap();
        assert_eq!(
            build_chat_url(&gemini, AgentProviderKind::Gemini)
                .unwrap()
                .as_str(),
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        );
        assert_eq!(
            build_models_url(&gemini, AgentProviderKind::Gemini)
                .unwrap()
                .as_str(),
            "https://generativelanguage.googleapis.com/v1beta/openai/models"
        );
    }

    #[test]
    fn parses_anthropic_and_openai_responses() {
        let anthropic_json = json!({
            "content": [{ "type": "text", "text": "Hello from Claude" }],
            "stop_reason": "end_turn",
            "usage": { "input_tokens": 12, "output_tokens": 5 }
        });
        let anthropic_res =
            parse_provider_response(AgentProviderKind::Anthropic, &anthropic_json).unwrap();
        assert_eq!(anthropic_res.content, "Hello from Claude");
        assert_eq!(anthropic_res.finish_reason.as_deref(), Some("end_turn"));
        assert_eq!(anthropic_res.input_tokens, Some(12));
        assert_eq!(anthropic_res.output_tokens, Some(5));

        let openai_json = json!({
            "choices": [{
                "message": { "content": "Hello from OpenAI" },
                "finish_reason": "stop"
            }],
            "usage": { "prompt_tokens": 20, "completion_tokens": 8 }
        });
        let openai_res = parse_provider_response(AgentProviderKind::Openai, &openai_json).unwrap();
        assert_eq!(openai_res.content, "Hello from OpenAI");
        assert_eq!(openai_res.finish_reason.as_deref(), Some("stop"));
        assert_eq!(openai_res.input_tokens, Some(20));
        assert_eq!(openai_res.output_tokens, Some(8));
    }

    #[test]
    fn builds_modern_provider_token_and_temperature_parameters() {
        let msgs = vec![AgentChatMessage {
            role: "user".into(),
            content: "Reply with OK.".into(),
        }];

        // OpenAI GPT-5.4 uses max_completion_tokens and omits temperature
        let gpt5 = build_openai_payload(
            AgentProviderKind::Openai,
            "gpt-5.4",
            &msgs,
            Some(0.2),
            Some(64),
        );
        assert_eq!(gpt5["max_completion_tokens"], 64);
        assert!(gpt5.get("max_tokens").is_none());
        assert!(gpt5.get("temperature").is_none());

        // Gemini OpenAI-compatible uses max_completion_tokens
        let gemini = build_openai_payload(
            AgentProviderKind::Gemini,
            "gemini-3.1-pro",
            &msgs,
            None,
            Some(64),
        );
        assert_eq!(gemini["max_completion_tokens"], 64);
        assert!(gemini.get("max_tokens").is_none());

        // Custom OpenAI-compatible non-reasoning model keeps max_tokens
        let custom = build_openai_payload(
            AgentProviderKind::OpenaiCompatible,
            "deepseek-chat",
            &msgs,
            Some(0.2),
            Some(64),
        );
        assert_eq!(custom["max_tokens"], 64);
        assert!(custom.get("max_completion_tokens").is_none());
        assert!(custom.get("temperature").is_some());

        // Anthropic Messages API uses mandatory max_tokens and omits temperature when None
        let claude = build_anthropic_payload("claude-sonnet-4-6", &msgs, None, Some(64));
        assert_eq!(claude["max_tokens"], 64);
        assert!(claude.get("temperature").is_none());
    }
}
