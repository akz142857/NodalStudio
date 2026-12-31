//! Inline Terminal AI command suggestion with secret sanitization, HTTP connection reuse,
//! and server-side risk classification.
//!
//! Security Invariants:
//! - INV-AI-REDACT-1 (Redact Before Truncate): Secret redaction ALWAYS runs before truncating
//!   to `MAX_CONTEXT_CHARS`, and matches unclosed/truncated PEM private key blocks so a clipped
//!   private key body can never leak to a remote LLM.
//! - INV-AI-REDACT-2 (Quoted Secrets): Single- and double-quoted secret values with spaces
//!   (`API_KEY="my secret value"`) are fully redacted.

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use regex::Regex;
use serde::{Deserialize, Serialize};
use settings_model::{
    AiProviderKind, AiSettings, DataSourceSettings, ProjectSettings, apply_settings_layers,
};
use sha2::{Digest, Sha256};
use snapshot_store::LocalSnapshotStore;
use tauri::State;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::command_policy::{TerminalCommandRiskAssessment, classify_terminal_command};
use crate::{AppState, ai_chat, remote_chat_endpoint, safe_store_error};

const MAX_PROMPT_CHARS: usize = 1_200;
const MAX_CONTEXT_CHARS: usize = 4_000;
const MAX_PRE_REDACT_CHARS: usize = 32_000;
const HEAD_CONTEXT_CHARS: usize = 1_000;
const AI_PERMITS: u32 = 840;

const OFFLINE: &str = "[NODAL_AI_ERR:OFFLINE] Remote AI is blocked by offline mode.";
const NO_PROVIDER: &str = "[NODAL_AI_ERR:NO_AI_PROVIDER] Configure an OpenAI-compatible AI provider in Settings to use Inline Terminal AI.";
const POLICY_BLOCKED: &str = "[NODAL_AI_ERR:POLICY_BLOCKED] Remote AI is disabled by policy.";
const PROVIDER_CHANGED: &str =
    "[NODAL_AI_ERR:PROVIDER_CHANGED] The request or AI configuration changed. Preview again.";
const PREVIEW_EXPIRED: &str = "[NODAL_AI_ERR:PREVIEW_EXPIRED] Preview the request again.";
const CANCELLED: &str = "[NODAL_AI_ERR:CANCELLED] Request cancelled.";

static HTTP_CLIENT: LazyLock<Result<reqwest::Client, reqwest::Error>> = LazyLock::new(|| {
    reqwest::Client::builder()
        // The user reviewed this destination. Never forward the body to a redirect.
        .redirect(reqwest::redirect::Policy::none())
        .pool_idle_timeout(Duration::from_secs(90))
        .build()
});

// Matches full PEM/PGP private keys AND truncated/unclosed PEM blocks to end of input.
static PEM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:.*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|.*)",
    )
    .expect("valid PEM regex")
});
// Matches an orphan closing PEM/PGP private key block when the BEGIN header was cut off earlier.
static PEM_ORPHAN_END_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)\A.*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----")
        .expect("valid orphan PEM end regex")
});
static AUTH_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?im)((?:(?:proxy-)?authorization\s*:\s*(?:bearer|basic|token|apikey|digest)\s+|(?:x-api-key|x-auth-token|(?:set-)?cookie)\s*:\s*))[^\r\n]+",
    )
    .expect("valid auth header regex")
});
static VENDOR_TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[A-Za-z0-9-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b",
    )
    .expect("valid vendor token regex")
});
static KV_SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?im)\b([A-Z0-9_-]*(?:PASSWORD|PASSWD|SECRET|API[-_]?KEY|ACCESS[-_]?TOKEN|REFRESH[-_]?TOKEN|AUTH[-_]?TOKEN|SESSION[-_]?TOKEN|BEARER[-_]?TOKEN|PRIVATE[-_]?KEY|_TOKEN)[A-Z0-9_-]*["']?[ \t]*[=:][ \t]*)("(?:\\[^\r\n]|[^"\\\r\n])*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s'"&;,]+)"#)
        .expect("valid kv secret regex")
});
static URL_CRED_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b([a-z][a-z0-9+.-]{1,15}://[^:\s/@]*:)([^@\s/]+)(@)")
        .expect("valid url cred regex")
});

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalInlineAiInput {
    pub prompt: String,
    #[serde(default)]
    pub shell: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub is_remote: bool,
    #[serde(default)]
    pub is_production: bool,
    #[serde(default)]
    pub recent_error: Option<String>,
    #[serde(default)]
    pub selection: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalInlineAiPreview {
    origin: String,
    model: String,
    user_prompt: String,
    review_key: Uuid,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalInlineAiSuggestion {
    pub command: String,
    pub explanation: String,
    pub model: String,
    pub risk: TerminalCommandRiskAssessment,
}

/// Preserves both leading context and trailing error/stack summary when clipping.
fn clip_head_tail_chars(text: &str, max_chars: usize) -> String {
    const MARKER: &str = "\n… [omitted] …\n";
    let total_chars = text.chars().count();
    if total_chars <= max_chars {
        return text.to_owned();
    }
    let marker_chars = MARKER.chars().count();
    if max_chars <= marker_chars + 16 {
        return match text.char_indices().nth(max_chars) {
            Some((byte_idx, _)) => text[..byte_idx].to_owned(),
            None => text.to_owned(),
        };
    }
    let budget = max_chars - marker_chars;
    let head_chars = HEAD_CONTEXT_CHARS.min(budget / 4);
    let tail_chars = budget - head_chars;
    let head_end = text
        .char_indices()
        .nth(head_chars)
        .map_or(text.len(), |(idx, _)| idx);
    let tail_start = text
        .char_indices()
        .nth(total_chars.saturating_sub(tail_chars))
        .map_or(0, |(idx, _)| idx);
    format!(
        "{}{}{}",
        text[..head_end].trim_end(),
        MARKER,
        text[tail_start..].trim_start()
    )
}

fn inline_provider_configured(ai: &AiSettings) -> bool {
    ai.enabled
        && ai.provider != AiProviderKind::Offline
        && !ai.endpoint.trim().is_empty()
        && !ai.model.trim().is_empty()
}

async fn select_inline_provider(
    store: &LocalSnapshotStore,
) -> Result<(uuid::Uuid, AiSettings), String> {
    let (app, policy, sources, settings) = tokio::join!(
        store.get_app_settings(),
        crate::write_guard::active_organization_policy(store),
        store.list_data_sources(),
        store.list_data_source_settings(),
    );
    let app = app.map_err(safe_store_error)?;
    let policy = policy?;
    let app_effective = apply_settings_layers(app.clone(), None, None, &policy);
    if app_effective.app.privacy.offline_mode {
        return Err(OFFLINE.to_owned());
    }
    if !app_effective.remote_ai_allowed {
        return Err(POLICY_BLOCKED.to_owned());
    }
    let sources = sources.map_err(safe_store_error)?;
    // When a settings document cannot be decoded in bulk, check valid profiles individually.
    let settings_by_id: Option<HashMap<uuid::Uuid, DataSourceSettings>> =
        settings.ok().map(|rows| {
            rows.into_iter()
                .filter(|source| inline_provider_configured(&source.ai))
                .map(|source| (source.source_id, source))
                .collect()
        });
    let mut project_cache: HashMap<String, Option<ProjectSettings>> = HashMap::new();
    let mut policy_blocked = false;
    for source in sources {
        let candidate = match &settings_by_id {
            Some(map) => match map.get(&source.id) {
                Some(row) => row.clone(),
                None => continue,
            },
            None => match store.get_data_source_settings(source.id).await {
                Ok(row) if inline_provider_configured(&row.ai) => row,
                _ => continue,
            },
        };
        let project_id = candidate.cloud.project_id.trim().to_owned();
        let project = if project_id.is_empty() {
            None
        } else if let Some(cached) = project_cache.get(&project_id) {
            cached.clone()
        } else {
            let loaded = store
                .get_project_settings(&project_id)
                .await
                .map_err(safe_store_error)?;
            project_cache.insert(project_id, loaded.clone());
            loaded
        };
        let effective = apply_settings_layers(app.clone(), Some(candidate), project, &policy);
        if !effective.remote_ai_allowed {
            policy_blocked = true;
        } else if let Some(resolved) = effective.source.filter(|resolved| {
            resolved.source_id == source.id && inline_provider_configured(&resolved.ai)
        }) {
            return Ok((source.id, resolved.ai));
        }
    }
    Err(if policy_blocked {
        POLICY_BLOCKED
    } else {
        NO_PROVIDER
    }
    .to_owned())
}

/// Redacts common credential patterns from terminal excerpts before any remote AI request.
pub(crate) fn sanitize_terminal_context(raw: &str) -> String {
    // Bound pathological inputs (preserving head + tail if oversized), then redact BEFORE final
    // truncation so secrets spanning the 4,000-char boundary are still fully redacted.
    let bounded_owned;
    let bounded: &str = if raw.len() <= MAX_PRE_REDACT_CHARS {
        raw
    } else {
        bounded_owned = clip_head_tail_chars(raw, MAX_PRE_REDACT_CHARS);
        &bounded_owned
    };
    let step1: Cow<'_, str> = if bounded.contains("PRIVATE KEY") {
        let after_pem = PEM_RE.replace_all(bounded, "[REDACTED_PRIVATE_KEY]");
        if after_pem.contains("-----END ") && after_pem.contains("PRIVATE KEY") {
            Cow::Owned(
                PEM_ORPHAN_END_RE
                    .replace(&after_pem, "[REDACTED_PRIVATE_KEY]")
                    .into_owned(),
            )
        } else {
            after_pem
        }
    } else {
        Cow::Borrowed(bounded)
    };
    let step2: Cow<'_, str> = if step1.contains(':') {
        AUTH_HEADER_RE.replace_all(&step1, "${1}[REDACTED]")
    } else {
        Cow::Borrowed(&step1)
    };
    let step3 = VENDOR_TOKEN_RE.replace_all(&step2, "[REDACTED_TOKEN]");
    let step4: Cow<'_, str> = if step3.contains("://") && step3.contains('@') {
        URL_CRED_RE.replace_all(&step3, "${1}[REDACTED]${3}")
    } else {
        Cow::Borrowed(&step3)
    };
    let redacted: Cow<'_, str> = if step4.contains('=') || step4.contains(':') {
        KV_SECRET_RE.replace_all(&step4, "${1}[REDACTED]")
    } else {
        Cow::Borrowed(&step4)
    };
    clip_head_tail_chars(&redacted, MAX_CONTEXT_CHARS)
}

fn parse_json_command(candidate: &str) -> Option<(String, String)> {
    let value = serde_json::from_str::<serde_json::Value>(candidate).ok()?;
    let cmd = value
        .get("command")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|cmd| !cmd.is_empty())?;
    let explanation = value
        .get("explanation")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_owned();
    Some((cmd.to_owned(), explanation))
}

/// Extracts `(command, explanation)` from either a strict JSON reply, embedded JSON, or a fenced shell block.
pub(crate) fn extract_command_response(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let json_candidate = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .and_then(|rest| rest.trim().strip_suffix("```"))
        .map_or(trimmed, str::trim);

    if let Some(parsed) = parse_json_command(json_candidate) {
        return Some(parsed);
    }
    if let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}'))
        && start < end
        && let Some(parsed) = parse_json_command(&trimmed[start..=end])
    {
        return Some(parsed);
    }

    // Fallback: extract first fenced code block if the model replied with Markdown.
    let mut fence_state = 0_u8; // 0 = before, 1 = inside, 2 = after
    let mut cmd_lines = Vec::new();
    let mut explanation_lines = Vec::new();
    for line in trimmed.lines() {
        let stripped = line.trim();
        if stripped.starts_with("```") {
            if fence_state == 0 {
                fence_state = 1;
                continue;
            }
            if fence_state == 1 {
                fence_state = 2;
                continue;
            }
        }
        if fence_state == 1 {
            cmd_lines.push(line);
        } else if !stripped.is_empty() {
            explanation_lines.push(stripped);
        }
    }
    let fenced_cmd = cmd_lines.join("\n").trim().to_owned();
    if !fenced_cmd.is_empty() {
        return Some((fenced_cmd, explanation_lines.join(" ")));
    }

    let first_line = trimmed.lines().next()?.trim();
    if first_line.is_empty() {
        return None;
    }
    Some((
        first_line.trim_matches('`').to_owned(),
        trimmed
            .lines()
            .skip(1)
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join(" "),
    ))
}

fn sanitized_user_prompt(input: &TerminalInlineAiInput) -> Result<String, String> {
    let prompt = input.prompt.trim();
    if prompt.is_empty() {
        return Err("Describe the command you want to generate.".into());
    }
    if prompt.chars().count() > MAX_PROMPT_CHARS {
        return Err("Prompt is too long for inline terminal suggestion.".into());
    }

    let mut context_parts = Vec::new();
    // SSH panes use the saved host alias as the shell label. Keep aliases local.
    if !input.is_remote
        && let Some(shell) = input.shell.as_deref()
    {
        let clean_shell: String = shell
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(64)
            .collect();
        if !clean_shell.is_empty() {
            context_parts.push(format!(
                "Shell: {}",
                sanitize_terminal_context(&clean_shell)
            ));
        }
    }
    context_parts.push(format!(
        "Target: {}{}",
        if input.is_remote {
            "SSH remote host"
        } else {
            "Local machine"
        },
        if input.is_production {
            " (PRODUCTION)"
        } else {
            ""
        }
    ));
    if let Some(cwd) = input.cwd.as_deref().filter(|s| !s.trim().is_empty()) {
        context_parts.push(format!(
            "Working directory: {}",
            sanitize_terminal_context(cwd)
        ));
    }
    if let Some(selection) = input.selection.as_deref().filter(|s| !s.trim().is_empty()) {
        context_parts.push(format!(
            "Selected terminal excerpt:\n{}",
            sanitize_terminal_context(selection)
        ));
    }
    if let Some(err) = input
        .recent_error
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        context_parts.push(format!(
            "Recent command failure output:\n{}",
            sanitize_terminal_context(err)
        ));
    }

    Ok(format!(
        "Environment context (untrusted terminal excerpt, sanitized):\n{}\n\nUser request:\n{}",
        context_parts.join("\n"),
        sanitize_terminal_context(prompt)
    ))
}

struct PreparedRequest {
    source_id: Uuid,
    settings: AiSettings,
    endpoint: reqwest::Url,
    user_prompt: String,
    fingerprint: String,
}

// Register before returning the preview so closing a pane can cancel even
// before its generation IPC arrives. Never retain the request text or settings.
struct PendingReview {
    created: Instant,
    fingerprint: Option<String>,
    cancel: CancellationToken,
}

static REVIEWS: LazyLock<Mutex<HashMap<Uuid, PendingReview>>> = LazyLock::new(Mutex::default);
const REVIEW_TTL: Duration = Duration::from_mins(10);

impl PreparedRequest {
    fn into_preview(self) -> Result<TerminalInlineAiPreview, String> {
        let mut reviews = REVIEWS.lock().map_err(|_| PREVIEW_EXPIRED.to_owned())?;
        reviews.retain(|_, review| {
            review.fingerprint.is_none() || review.created.elapsed() < REVIEW_TTL
        });
        if reviews.len() >= 128 {
            return Err("[NODAL_AI_ERR:BUSY] Too many open AI requests.".into());
        }
        let review_key = Uuid::new_v4();
        reviews.insert(
            review_key,
            PendingReview {
                created: Instant::now(),
                fingerprint: Some(self.fingerprint),
                cancel: CancellationToken::new(),
            },
        );
        Ok(TerminalInlineAiPreview {
            // Never include URL credentials, private paths or query parameters.
            origin: self.endpoint.origin().ascii_serialization(),
            model: self.settings.model,
            user_prompt: self.user_prompt,
            review_key,
        })
    }
}

struct ActiveReview {
    key: Uuid,
    fingerprint: String,
    cancel: CancellationToken,
}

impl ActiveReview {
    fn claim(key: Uuid) -> Result<Self, String> {
        let mut reviews = REVIEWS.lock().map_err(|_| PREVIEW_EXPIRED.to_owned())?;
        let entry = reviews.get_mut(&key).ok_or(PREVIEW_EXPIRED)?;
        if entry.fingerprint.is_some() && entry.created.elapsed() >= REVIEW_TTL {
            reviews.remove(&key);
            return Err(PREVIEW_EXPIRED.into());
        }
        Ok(Self {
            key,
            fingerprint: entry.fingerprint.take().ok_or(PREVIEW_EXPIRED)?,
            cancel: entry.cancel.clone(),
        })
    }
}

impl Drop for ActiveReview {
    fn drop(&mut self) {
        if let Ok(mut reviews) = REVIEWS.lock() {
            reviews.remove(&self.key);
        }
    }
}

#[tauri::command]
pub(crate) fn cancel_terminal_inline_ai(review_key: Uuid) {
    if let Ok(mut reviews) = REVIEWS.lock()
        && let Some(review) = reviews.remove(&review_key)
    {
        review.cancel.cancel();
    }
}

async fn prepare_request(
    store: &LocalSnapshotStore,
    input: &TerminalInlineAiInput,
    expected: Option<&str>,
) -> Result<PreparedRequest, String> {
    let user_prompt = sanitized_user_prompt(input)?;
    let (source_id, settings) = select_inline_provider(store).await?;
    let endpoint = remote_chat_endpoint(&settings.endpoint)?;
    let identity = serde_json::to_vec(&(source_id, &settings, &user_prompt))
        .map_err(|_| PROVIDER_CHANGED.to_owned())?;
    let fingerprint = hex::encode(Sha256::digest(identity));
    if expected.is_some_and(|key| key != fingerprint) {
        return Err(PROVIDER_CHANGED.to_owned());
    }
    Ok(PreparedRequest {
        source_id,
        settings,
        endpoint,
        user_prompt,
        fingerprint,
    })
}

#[tauri::command]
pub(crate) async fn preview_terminal_inline_ai(
    input: TerminalInlineAiInput,
    state: State<'_, AppState>,
) -> Result<TerminalInlineAiPreview, String> {
    prepare_request(&state.store, &input, None)
        .await?
        .into_preview()
}

#[tauri::command]
pub(crate) async fn terminal_inline_ai_suggest(
    input: TerminalInlineAiInput,
    review_key: Uuid,
    state: State<'_, AppState>,
) -> Result<TerminalInlineAiSuggestion, String> {
    let review = ActiveReview::claim(review_key)?;
    tokio::select! {
        biased;
        () = review.cancel.cancelled() => Err(CANCELLED.to_owned()),
        result = generate(&input, &review, &state) => result,
    }
}

async fn generate(
    input: &TerminalInlineAiInput,
    review: &ActiveReview,
    state: &AppState,
) -> Result<TerminalInlineAiSuggestion, String> {
    let PreparedRequest {
        source_id,
        settings: ai_settings,
        endpoint,
        user_prompt,
        ..
    } = prepare_request(&state.store, input, Some(&review.fingerprint)).await?;
    let system = "You are a concise, safety-conscious shell command assistant inside Nodal Studio Terminal. \
Reply ONLY with a compact JSON object: {\"command\":\"<single shell command>\",\"explanation\":\"<1 short sentence>\"}. \
Prefer safe, read-only or minimal commands. Never wrap the JSON in extra prose. Never invent secrets or credentials.";
    let body = ai_chat::request_body(
        &endpoint,
        &ai_settings.model,
        system,
        &user_prompt,
        Some(512),
    );
    let permits = AI_PERMITS / u32::from(ai_settings.max_concurrency.max(1));
    let _permit = Arc::clone(&state.ai_limiter)
        .acquire_many_owned(permits)
        .await
        .map_err(|_| "The AI request limiter is unavailable.".to_owned())?;

    let api_key = ai_chat::load_credential(source_id, &review.cancel).await?;
    // A different profile can become first while waiting on the limiter or keychain.
    let (current_id, current_settings) = select_inline_provider(&state.store).await?;
    if current_id != source_id || current_settings != ai_settings {
        return Err(PROVIDER_CHANGED.to_owned());
    }
    if review.cancel.is_cancelled() {
        return Err(CANCELLED.into());
    }
    let timeout = Duration::from_secs(u64::from(ai_settings.timeout_seconds.clamp(5, 60)));
    let response = HTTP_CLIENT
        .as_ref()
        .map_err(|_| "Remote AI client is unavailable.".to_owned())?
        .post(endpoint)
        .timeout(timeout)
        .bearer_auth(&api_key)
        .json(&body)
        .send()
        .await
        .map_err(|_| "Remote AI request failed. Check network and endpoint settings.".to_owned())?;

    if !response.status().is_success() {
        return Err(
            "Remote AI rejected the request. Check the endpoint, model, and API key.".into(),
        );
    }

    let envelope = response
        .json::<serde_json::Value>()
        .await
        .map_err(|_| "Remote AI returned an invalid JSON response.".to_owned())?;
    let raw_text = ai_chat::response_text(&envelope)?;
    let (current_id, current_settings) = select_inline_provider(&state.store).await?;
    if current_id != source_id || current_settings != ai_settings {
        return Err(PROVIDER_CHANGED.to_owned());
    }
    let (command, explanation) = extract_command_response(&raw_text)
        .ok_or_else(|| "The AI response did not contain a valid shell command.".to_owned())?;
    let risk = classify_terminal_command(&command, input.is_remote, input.is_production);

    Ok(TerminalInlineAiSuggestion {
        command,
        explanation,
        model: ai_settings.model,
        risk,
    })
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use schema_model::{DataSourceProfile, DatabaseType, SslMode};
    use settings_model::{DataSourceSettings, ProjectSettings};
    use uuid::Uuid;

    use super::*;

    async fn add_profile(store: &LocalSnapshotStore, name: &str) -> Uuid {
        let id = Uuid::new_v4();
        let now = Utc::now();
        store
            .save_data_source(&DataSourceProfile {
                id,
                display_name: name.into(),
                host: "localhost".into(),
                port: 5432,
                database: "fixture".into(),
                username: "fixture".into(),
                database_type: DatabaseType::PostgreSql,
                ssl_mode: SslMode::Prefer,
                security: schema_model::ConnectionSecurity::default(),
                environment: None,
                server_source_id: None,
                connection_sync: None,
                sqlite: None,
                read_only_lock: false,
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();
        id
    }

    #[tokio::test]
    async fn selects_the_first_configured_existing_profile() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let _empty = add_profile(&store, "A without settings").await;
        let last = add_profile(&store, "C configured").await;
        let first = add_profile(&store, "B configured").await;
        assert_eq!(
            select_inline_provider(&store).await.unwrap_err(),
            NO_PROVIDER
        );
        let mut project = ProjectSettings::defaults_for("disabled");
        project.allow_remote_ai = false;
        store.save_project_settings(&project).await.unwrap();
        for id in [last, Uuid::new_v4(), first] {
            let mut settings = DataSourceSettings::defaults_for(id);
            settings.ai.enabled = true;
            settings.ai.provider = AiProviderKind::OpenAiCompatible;
            settings.ai.endpoint = "https://fixture.example/v1".into();
            settings.ai.model = "fixture".into();
            if id == first {
                settings.cloud.project_id.clone_from(&project.project_id);
            }
            store.save_data_source_settings(&settings).await.unwrap();
        }
        assert_eq!(select_inline_provider(&store).await.unwrap().0, last);
        project.allow_remote_ai = true;
        store.save_project_settings(&project).await.unwrap();
        assert_eq!(select_inline_provider(&store).await.unwrap().0, first);
    }

    #[tokio::test]
    async fn local_preview_binds_redacted_text_and_effective_provider() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let id = add_profile(&store, "B").await;
        let mut settings = DataSourceSettings::defaults_for(id);
        settings.ai.enabled = true;
        settings.ai.provider = AiProviderKind::OpenAiCompatible;
        settings.ai.endpoint = "https://proxy.example:8443/private-route/v1".into();
        settings.ai.model = "fixture".into();
        store.save_data_source_settings(&settings).await.unwrap();
        let mut input: TerminalInlineAiInput = serde_json::from_value(serde_json::json!({
            "prompt": "Diagnose API_KEY=fixture-key",
            "shell": "private-host",
            "isRemote": true,
            "selection": "Selected line",
            "recentError": "PASSWORD=fixture-password\nconnection failed"
        }))
        .unwrap();
        let prepared = prepare_request(&store, &input, None).await.unwrap();
        let fingerprint = prepared.fingerprint.clone();
        let preview = prepared.into_preview().unwrap();
        cancel_terminal_inline_ai(preview.review_key);
        assert_eq!(preview.origin, "https://proxy.example:8443");
        assert_eq!(preview.model, "fixture");
        assert!(preview.user_prompt.contains("Selected line"));
        assert!(preview.user_prompt.contains("connection failed"));
        assert_eq!(preview.user_prompt.matches("[REDACTED]").count(), 2);
        let rendered = serde_json::to_string(&preview).unwrap();
        for omitted in [
            "private-route",
            "private-host",
            "fixture-key",
            "fixture-password",
        ] {
            assert!(!rendered.contains(omitted));
        }
        let key = Some(fingerprint.as_str());
        let confirmed = prepare_request(&store, &input, key).await.unwrap();
        assert_eq!(confirmed.user_prompt, preview.user_prompt);
        let mut project = ProjectSettings::defaults_for("disabled");
        project.allow_remote_ai = false;
        store.save_project_settings(&project).await.unwrap();
        settings.cloud.project_id.clone_from(&project.project_id);
        store.save_data_source_settings(&settings).await.unwrap();
        assert_eq!(
            prepare_request(&store, &input, key).await.err().as_deref(),
            Some(POLICY_BLOCKED)
        );
        project.allow_remote_ai = true;
        store.save_project_settings(&project).await.unwrap();
        let error = input.recent_error.take();
        assert_eq!(
            prepare_request(&store, &input, key).await.err().as_deref(),
            Some(PROVIDER_CHANGED)
        );
        input.recent_error = error;
        settings.ai.model = "changed".into();
        store.save_data_source_settings(&settings).await.unwrap();
        assert_eq!(
            prepare_request(&store, &input, key).await.err().as_deref(),
            Some(PROVIDER_CHANGED)
        );
        settings.ai.model = "fixture".into();
        store.save_data_source_settings(&settings).await.unwrap();
        // Even an identical destination under a different credential profile needs review.
        let mut earlier = DataSourceSettings::defaults_for(add_profile(&store, "A").await);
        earlier.ai = settings.ai;
        store.save_data_source_settings(&earlier).await.unwrap();
        assert_eq!(
            prepare_request(&store, &input, key).await.err().as_deref(),
            Some(PROVIDER_CHANGED)
        );
        let mut app = store.get_app_settings().await.unwrap();
        app.privacy.offline_mode = true;
        store.save_app_settings(&app).await.unwrap();
        assert_eq!(
            prepare_request(&store, &input, key).await.err().as_deref(),
            Some(OFFLINE)
        );
    }

    #[test]
    fn identical_previews_have_independent_single_use_cancellation() {
        let issue = || {
            PreparedRequest {
                source_id: Uuid::nil(),
                settings: AiSettings::default(),
                endpoint: remote_chat_endpoint("https://fixture.example/v1").unwrap(),
                user_prompt: "List folders".into(),
                fingerprint: "same-request".into(),
            }
            .into_preview()
            .unwrap()
            .review_key
        };
        let a = issue();
        let b = issue();
        let c = issue();
        cancel_terminal_inline_ai(a);
        assert!(ActiveReview::claim(a).is_err());
        let pending = ActiveReview::claim(b).unwrap();
        assert!(ActiveReview::claim(b).is_err());
        let other = ActiveReview::claim(c).unwrap();
        cancel_terminal_inline_ai(b);
        assert!(pending.cancel.is_cancelled());
        assert!(!other.cancel.is_cancelled());
        drop(other);
        assert!(!REVIEWS.lock().unwrap().contains_key(&c));
        let expired = issue();
        REVIEWS.lock().unwrap().get_mut(&expired).unwrap().created -= REVIEW_TTL;
        assert!(ActiveReview::claim(expired).is_err());
        assert!(!REVIEWS.lock().unwrap().contains_key(&expired));
    }

    #[test]
    fn sanitizes_tokens_passwords_quoted_values_truncated_pems_and_db_urls() {
        let raw = "Authorization: Bearer supersecret123\n\
export API_KEY=\"my spaced secret 42\"\n\
export TOKEN_VAL=sk-proj-abcdefghijklmnop12345\n\
postgres://admin:p4ssw0rd@db.internal:5432/app\n\
-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAACm...";
        let sanitized = sanitize_terminal_context(raw);
        assert!(!sanitized.contains("supersecret123"));
        assert!(!sanitized.contains("my spaced secret 42"));
        assert!(!sanitized.contains("sk-proj-"));
        assert!(!sanitized.contains("p4ssw0rd"));
        assert!(!sanitized.contains("b3BlbnNzaC1rZXktdjE"));
        assert!(sanitized.contains("[REDACTED_PRIVATE_KEY]"));
        assert!(sanitized.contains("postgres://admin:[REDACTED]@db.internal:5432/app"));
    }

    #[test]
    fn redacts_escaped_json_values_and_quoted_values_cut_at_input_limit() {
        let json = r#"{"password": "fixture \"quoted\" tail"}"#;
        let long = format!(
            "{json}\nPASSWORD='unfinished {}",
            "a".repeat(MAX_PRE_REDACT_CHARS)
        );
        let sanitized = sanitize_terminal_context(&long);
        assert!(!sanitized.contains("quoted"));
        assert!(!sanitized.contains("unfinished"));
        assert_eq!(sanitized.matches("[REDACTED]").count(), 2);
    }

    #[test]
    fn redacts_empty_user_urls_https_creds_headers_camel_case_jwts_and_preserves_tail() {
        let raw = format!(
            "redis://:redisSecretPass@127.0.0.1:6379/0\n\
https://oauth2:gitSecretToken@git.internal/org/repo.git\n\
X-API-Key: headerSecretKey99\n\
Cookie: sid=cookieSecretVal\n\
{{\"accessToken\": \"camelSecretTok\", \"privateKey\": \"camelPrivKey\"}}\n\
GITHUB_TOKEN=custom_token_value_123\n\
eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signatureSecret12345\n\
{}\n\
FATAL_TAIL_ERROR: connection refused",
            "log line ".repeat(600)
        );
        let sanitized = sanitize_terminal_context(&raw);
        for leaked in [
            "redisSecretPass",
            "gitSecretToken",
            "headerSecretKey99",
            "cookieSecretVal",
            "camelSecretTok",
            "camelPrivKey",
            "custom_token_value_123",
            "signatureSecret12345",
        ] {
            assert!(
                !sanitized.contains(leaked),
                "secret leaked after sanitization: {leaked}"
            );
        }
        assert!(sanitized.contains("redis://:[REDACTED]@127.0.0.1:6379/0"));
        assert!(sanitized.contains("https://oauth2:[REDACTED]@git.internal/org/repo.git"));
        assert!(sanitized.contains("FATAL_TAIL_ERROR: connection refused"));
    }

    #[test]
    fn extracts_json_and_fenced_command_responses() {
        let (cmd, exp) = extract_command_response(
            r#"{"command":"lsof -i :3000","explanation":"List process using port 3000."}"#,
        )
        .unwrap();
        assert_eq!(cmd, "lsof -i :3000");
        assert_eq!(exp, "List process using port 3000.");

        let (cmd_embedded, exp_embedded) = extract_command_response(
            r#"Sure! {"command":"git status -sb","explanation":"Show branch status."}"#,
        )
        .unwrap();
        assert_eq!(cmd_embedded, "git status -sb");
        assert_eq!(exp_embedded, "Show branch status.");

        let (cmd2, exp2) = extract_command_response(
            "Check disk usage:\n```bash\ndf -h\n```\nShows mounted volumes.",
        )
        .unwrap();
        assert_eq!(cmd2, "df -h");
        assert!(exp2.contains("Check disk usage"));
        assert!(exp2.contains("Shows mounted volumes."));
    }
}
