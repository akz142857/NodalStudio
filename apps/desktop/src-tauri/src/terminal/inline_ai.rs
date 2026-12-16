//! Inline Terminal AI command suggestion with secret sanitization, HTTP connection reuse,
//! and server-side risk classification.
//!
//! Security Invariants:
//! - INV-AI-REDACT-1 (Redact Before Truncate): Secret redaction ALWAYS runs before truncating
//!   to `MAX_CONTEXT_CHARS`, and matches unclosed/truncated PEM private key blocks so a clipped
//!   private key body can never leak to a remote LLM.
//! - INV-AI-REDACT-2 (Quoted Secrets): Single- and double-quoted secret values with spaces
//!   (`API_KEY="my secret value"`) are fully redacted.

use std::sync::{Arc, LazyLock};
use std::time::Duration;

use regex::Regex;
use serde::{Deserialize, Serialize};
use settings_model::AiProviderKind;
use tauri::State;
use tokio_util::sync::CancellationToken;

use super::command_policy::{TerminalCommandRiskAssessment, classify_terminal_command};
use crate::{AppState, ai_chat, effective_settings, remote_chat_endpoint, safe_store_error};

const MAX_PROMPT_CHARS: usize = 1_200;
const MAX_CONTEXT_CHARS: usize = 4_000;
const MAX_PRE_REDACT_CHARS: usize = 32_000;
const AI_PERMITS: u32 = 840;

static HTTP_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .pool_idle_timeout(Duration::from_secs(90))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

// Matches full PEM private keys AND truncated/unclosed PEM blocks to end of input.
static PEM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?s)-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----(?:.*?-----END [A-Z0-9 ]+PRIVATE KEY-----|.*)",
    )
    .expect("valid PEM regex")
});
static AUTH_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(authorization\s*:\s*(?:bearer|basic|token)\s+)[^\s\r\n]+")
        .expect("valid auth header regex")
});
static VENDOR_TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b")
        .expect("valid vendor token regex")
});
static KV_SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b([A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|APIKEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY)[A-Z0-9_]*\s*[=:]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s'"&;,\r\n]+)"#)
        .expect("valid kv secret regex")
});
static DB_URL_CRED_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps)://[^:\s/@]+:)([^@\s/]+)(@)")
        .expect("valid db url regex")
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
pub(crate) struct TerminalInlineAiSuggestion {
    pub command: String,
    pub explanation: String,
    pub model: String,
    pub risk: TerminalCommandRiskAssessment,
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    match text.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => text[..byte_idx].to_owned(),
        None => text.to_owned(),
    }
}

/// Redacts common credential patterns from terminal excerpts before any remote AI request.
pub(crate) fn sanitize_terminal_context(raw: &str) -> String {
    // Bound pathological inputs before regex scan, then redact BEFORE final truncation
    // so secrets spanning the 4,000-char boundary are still fully redacted.
    let bounded = match raw.char_indices().nth(MAX_PRE_REDACT_CHARS) {
        Some((byte_idx, _)) => &raw[..byte_idx],
        None => raw,
    };
    let step1 = PEM_RE.replace_all(bounded, "[REDACTED_PRIVATE_KEY]");
    let step2 = AUTH_HEADER_RE.replace_all(&step1, "${1}[REDACTED]");
    let step3 = VENDOR_TOKEN_RE.replace_all(&step2, "[REDACTED_TOKEN]");
    let step4 = DB_URL_CRED_RE.replace_all(&step3, "${1}[REDACTED]${3}");
    let redacted = KV_SECRET_RE.replace_all(&step4, "${1}[REDACTED]");
    truncate_chars(&redacted, MAX_CONTEXT_CHARS)
}

/// Extracts `(command, explanation)` from either a strict JSON reply or a fenced shell block.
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

    if let Ok(value) = serde_json::from_str::<serde_json::Value>(json_candidate)
        && let Some(cmd) = value
            .get("command")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|cmd| !cmd.is_empty())
    {
        let explanation = value
            .get("explanation")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_owned();
        return Some((cmd.to_owned(), explanation));
    }

    // Fallback: extract first fenced code block if the model replied with Markdown.
    let mut in_fence = false;
    let mut cmd_lines = Vec::new();
    let mut explanation_lines = Vec::new();
    for line in trimmed.lines() {
        let stripped = line.trim();
        if stripped.starts_with("```") {
            if in_fence {
                break;
            }
            in_fence = true;
            continue;
        }
        if in_fence {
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

#[tauri::command]
#[expect(
    clippy::too_many_lines,
    reason = "Keep consent, request, and response handling in order"
)]
pub(crate) async fn terminal_inline_ai_suggest(
    input: TerminalInlineAiInput,
    state: State<'_, AppState>,
) -> Result<TerminalInlineAiSuggestion, String> {
    let prompt = input.prompt.trim();
    if prompt.is_empty() {
        return Err("Describe the command you want to generate.".into());
    }
    if prompt.chars().count() > MAX_PROMPT_CHARS {
        return Err("Prompt is too long for inline terminal suggestion.".into());
    }

    let app_effective = effective_settings(&state.store, None).await?;
    if app_effective.app.privacy.offline_mode {
        return Err("[NODAL_AI_ERR:OFFLINE] Remote AI is blocked by offline mode.".into());
    }

    let sources = state
        .store
        .list_data_sources()
        .await
        .map_err(safe_store_error)?;
    let mut chosen: Option<(uuid::Uuid, settings_model::AiSettings)> = None;
    for source in sources {
        if let Ok(effective) = effective_settings(&state.store, Some(source.id)).await
            && let Some(source_settings) = effective.source
        {
            let ai = source_settings.ai;
            if ai.enabled
                && ai.provider != AiProviderKind::Offline
                && !ai.endpoint.trim().is_empty()
                && !ai.model.trim().is_empty()
            {
                chosen = Some((source.id, ai));
                break;
            }
        }
    }

    let Some((source_id, ai_settings)) = chosen else {
        return Err(
            "[NODAL_AI_ERR:NO_AI_PROVIDER] Configure an OpenAI-compatible AI provider in Settings to use Inline Terminal AI."
                .into(),
        );
    };

    let endpoint = remote_chat_endpoint(&ai_settings.endpoint)?;
    let cancellation = CancellationToken::new();
    let api_key = ai_chat::load_credential(source_id, &cancellation).await?;

    let mut context_parts = Vec::new();
    if let Some(shell) = input.shell.as_deref().filter(|s| !s.trim().is_empty()) {
        context_parts.push(format!("Shell: {}", shell.trim()));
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

    let system = "You are a concise, safety-conscious shell command assistant inside Nodal Studio Terminal. \
Reply ONLY with a compact JSON object: {\"command\":\"<single shell command>\",\"explanation\":\"<1 short sentence>\"}. \
Prefer safe, read-only or minimal commands. Never wrap the JSON in extra prose. Never invent secrets or credentials.";
    let user_prompt = format!(
        "Environment context (untrusted terminal excerpt, sanitized):\n{}\n\nUser request:\n{}",
        context_parts.join("\n"),
        sanitize_terminal_context(prompt)
    );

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

    let timeout = Duration::from_secs(u64::from(ai_settings.timeout_seconds.clamp(5, 60)));
    let response = HTTP_CLIENT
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
    use super::*;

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
    fn extracts_json_and_fenced_command_responses() {
        let (cmd, exp) = extract_command_response(
            r#"{"command":"lsof -i :3000","explanation":"List process using port 3000."}"#,
        )
        .unwrap();
        assert_eq!(cmd, "lsof -i :3000");
        assert_eq!(exp, "List process using port 3000.");

        let (cmd2, exp2) =
            extract_command_response("Check disk usage:\n```bash\ndf -h\n```").unwrap();
        assert_eq!(cmd2, "df -h");
        assert!(exp2.contains("Check disk usage"));
    }
}
