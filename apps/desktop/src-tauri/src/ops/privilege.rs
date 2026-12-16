//! Host-scoped privilege (sudo/su) and RFC 6238 TOTP auto-assist backed by OS Keychain + `ring::hmac`.
//!
//! Security Invariants:
//! - INV-SEC-1 (Zero-Plaintext IPC): Stored sudo passwords and raw TOTP seeds NEVER cross Tauri IPC
//!   into the WebView JS heap. `ops_fill_privilege_secret` writes directly into the live `PtySession`
//!   inside Rust using a `Zeroizing<Vec<u8>>` buffer and returns only non-secret metadata.
//! - INV-SEC-2 (No Command Injection): Control characters (`\r`, `\n`, `\0`) are forbidden in stored
//!   sudo secrets so a credential fill can never inject a second shell line after submission.

use std::time::{SystemTime, UNIX_EPOCH};

use ring::hmac;
use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::terminal::TerminalState;

const PRIVILEGE_KEYRING_SERVICE: &str = "com.claycosmos.nodalstudio.ops.privilege";
const MAX_SECRET_BYTES: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PrivilegeSecretKind {
    Sudo,
    Totp,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrivilegeSecretStatus {
    pub has_sudo: bool,
    pub has_totp: bool,
}

/// Non-secret metadata returned after Rust writes the credential directly into the PTY.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrivilegeFillResult {
    pub filled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining_seconds: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub period: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TotpAlgorithm {
    Sha1,
    Sha256,
    Sha512,
}

#[derive(Debug, Clone)]
pub(crate) struct TotpConfig {
    pub secret: Zeroizing<Vec<u8>>,
    pub digits: u32,
    pub period: u64,
    pub algorithm: TotpAlgorithm,
}

fn validate_sudo_secret(secret: &str) -> Result<(), String> {
    if secret.is_empty() {
        return Err("Secret value cannot be empty.".into());
    }
    if secret.len() > MAX_SECRET_BYTES {
        return Err("Secret value exceeds maximum allowed length.".into());
    }
    if secret
        .bytes()
        .any(|b| matches!(b, b'\r' | b'\n' | b'\0'))
    {
        return Err("Password cannot contain newline or NUL control characters.".into());
    }
    Ok(())
}

fn decode_base32(raw: &str) -> Result<Zeroizing<Vec<u8>>, String> {
    let mut output = Zeroizing::new(Vec::with_capacity(raw.len() * 5 / 8));
    let mut buffer: u32 = 0;
    let mut bits_left: u32 = 0;
    let mut seen_chars: usize = 0;
    for ch in raw.chars() {
        if ch.is_whitespace() || ch == '-' || ch == '=' {
            continue;
        }
        let upper = ch.to_ascii_uppercase();
        let val: u32 = match upper {
            'A'..='Z' => u32::from(upper as u8 - b'A'),
            '2'..='7' => u32::from(upper as u8 - b'2') + 26,
            _ => return Err("Invalid Base32 character in TOTP secret.".into()),
        };
        seen_chars += 1;
        buffer = (buffer << 5) | val;
        bits_left += 5;
        if bits_left >= 8 {
            bits_left -= 8;
            let byte = u8::try_from((buffer >> bits_left) & 0xff).unwrap_or(0);
            output.push(byte);
        }
    }
    if seen_chars == 0 || output.is_empty() {
        return Err("TOTP secret is empty or too short.".into());
    }
    Ok(output)
}

/// Parses either a raw Base32 secret or an `otpauth://totp/...` URI.
pub(crate) fn parse_totp_spec(raw: &str) -> Result<TotpConfig, String> {
    let trimmed = raw.trim();
    if trimmed.to_ascii_lowercase().starts_with("otpauth://") {
        let url = reqwest::Url::parse(trimmed)
            .map_err(|_| "Invalid otpauth:// TOTP URI.".to_owned())?;
        if !url
            .host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case("totp"))
        {
            return Err("Only otpauth://totp/ URIs are supported.".into());
        }
        let mut secret_str: Option<Zeroizing<String>> = None;
        let mut digits: u32 = 6;
        let mut period: u64 = 30;
        let mut algorithm = TotpAlgorithm::Sha1;
        for (k, v) in url.query_pairs() {
            match k.to_ascii_lowercase().as_str() {
                "secret" => secret_str = Some(Zeroizing::new(v.into_owned())),
                "digits" => {
                    if let Ok(parsed) = v.parse::<u32>()
                        && matches!(parsed, 6 | 8)
                    {
                        digits = parsed;
                    }
                }
                "period" => {
                    if let Ok(parsed) = v.parse::<u64>()
                        && (1..=300).contains(&parsed)
                    {
                        period = parsed;
                    }
                }
                "algorithm" => {
                    algorithm = match v.to_ascii_uppercase().as_str() {
                        "SHA256" => TotpAlgorithm::Sha256,
                        "SHA512" => TotpAlgorithm::Sha512,
                        _ => TotpAlgorithm::Sha1,
                    };
                }
                _ => {}
            }
        }
        let secret_b32 =
            secret_str.ok_or_else(|| "otpauth URI missing secret parameter.".to_owned())?;
        return Ok(TotpConfig {
            secret: decode_base32(&secret_b32)?,
            digits,
            period,
            algorithm,
        });
    }
    Ok(TotpConfig {
        secret: decode_base32(trimmed)?,
        digits: 6,
        period: 30,
        algorithm: TotpAlgorithm::Sha1,
    })
}

/// Generates an RFC 6238 TOTP code at the given Unix timestamp (seconds).
pub(crate) fn generate_totp_at(config: &TotpConfig, unix_seconds: u64) -> (Zeroizing<String>, u64) {
    let counter = unix_seconds / config.period;
    let remaining = config.period - (unix_seconds % config.period);
    let alg = match config.algorithm {
        TotpAlgorithm::Sha1 => hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY,
        TotpAlgorithm::Sha256 => hmac::HMAC_SHA256,
        TotpAlgorithm::Sha512 => hmac::HMAC_SHA512,
    };
    let key = hmac::Key::new(alg, &config.secret);
    let tag = hmac::sign(&key, &counter.to_be_bytes());
    let bytes = tag.as_ref();
    let offset = usize::from(bytes[bytes.len() - 1] & 0x0f);
    let binary = (u32::from(bytes[offset] & 0x7f) << 24)
        | (u32::from(bytes[offset + 1]) << 16)
        | (u32::from(bytes[offset + 2]) << 8)
        | u32::from(bytes[offset + 3]);
    let modulo = 10_u32.pow(config.digits);
    let code = Zeroizing::new(format!(
        "{:0width$}",
        binary % modulo,
        width = config.digits as usize
    ));
    (code, remaining)
}

fn keyring_account(scope_id: &str, kind: PrivilegeSecretKind) -> Result<String, String> {
    let scope = scope_id.trim();
    if scope.is_empty()
        || scope.len() > 128
        || !scope
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':'))
    {
        return Err("Invalid privilege scope identifier.".into());
    }
    let suffix = match kind {
        PrivilegeSecretKind::Sudo => "sudo",
        PrivilegeSecretKind::Totp => "totp",
    };
    Ok(format!("priv:v1:{scope}:{suffix}"))
}

/// Purges all stored privilege credentials for a deleted host/scope so no secrets are orphaned.
pub(crate) fn delete_scope_secrets(scope_id: &str) {
    for kind in [PrivilegeSecretKind::Sudo, PrivilegeSecretKind::Totp] {
        if let Ok(account) = keyring_account(scope_id, kind)
            && let Ok(entry) = keyring::Entry::new(PRIVILEGE_KEYRING_SERVICE, &account)
        {
            let _ = entry.delete_credential();
        }
    }
}

#[tauri::command]
pub(crate) async fn ops_save_privilege_secret(
    scope_id: String,
    kind: PrivilegeSecretKind,
    secret: String,
) -> Result<bool, String> {
    let secret = Zeroizing::new(secret);
    match kind {
        PrivilegeSecretKind::Sudo => validate_sudo_secret(&secret)?,
        PrivilegeSecretKind::Totp => {
            if secret.len() > MAX_SECRET_BYTES {
                return Err("TOTP secret exceeds maximum allowed length.".into());
            }
            let _ = parse_totp_spec(&secret)?;
        }
    }
    let account = keyring_account(&scope_id, kind)?;
    tauri::async_runtime::spawn_blocking(move || {
        let entry = keyring::Entry::new(PRIVILEGE_KEYRING_SERVICE, &account)
            .map_err(|_| "Unable to access system keychain.".to_owned())?;
        entry
            .set_password(&secret)
            .map_err(|_| "Unable to store credential in system keychain.".to_owned())?;
        Ok(true)
    })
    .await
    .map_err(|_| "Keychain task failed.".to_owned())?
}

#[tauri::command]
pub(crate) async fn ops_has_privilege_secret(
    scope_id: String,
) -> Result<PrivilegeSecretStatus, String> {
    let sudo_acc = keyring_account(&scope_id, PrivilegeSecretKind::Sudo)?;
    let totp_acc = keyring_account(&scope_id, PrivilegeSecretKind::Totp)?;
    tauri::async_runtime::spawn_blocking(move || {
        let has_sudo = keyring::Entry::new(PRIVILEGE_KEYRING_SERVICE, &sudo_acc)
            .ok()
            .and_then(|e| e.get_password().ok().map(Zeroizing::new))
            .is_some();
        let has_totp = keyring::Entry::new(PRIVILEGE_KEYRING_SERVICE, &totp_acc)
            .ok()
            .and_then(|e| e.get_password().ok().map(Zeroizing::new))
            .is_some();
        Ok(PrivilegeSecretStatus { has_sudo, has_totp })
    })
    .await
    .map_err(|_| "Keychain task failed.".to_owned())?
}

/// Writes a stored sudo password or freshly computed TOTP code directly into the live PTY
/// without ever returning the plaintext secret across Tauri IPC to the WebView.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn ops_fill_privilege_secret(
    terminals: State<'_, TerminalState>,
    session_id: Uuid,
    scope_id: String,
    kind: PrivilegeSecretKind,
) -> Result<PrivilegeFillResult, String> {
    let session = terminals.get(session_id)?;
    if session.is_reaped() {
        return Err("Terminal session is no longer active.".into());
    }
    let account = keyring_account(&scope_id, kind)?;
    let stored = tauri::async_runtime::spawn_blocking(move || {
        let entry = keyring::Entry::new(PRIVILEGE_KEYRING_SERVICE, &account)
            .map_err(|_| "Unable to access system keychain.".to_owned())?;
        entry
            .get_password()
            .map(Zeroizing::new)
            .map_err(|_| "No saved credential found for this target.".to_owned())
    })
    .await
    .map_err(|_| "Keychain task failed.".to_owned())??;

    let (payload_bytes, remaining_seconds, period) = match kind {
        PrivilegeSecretKind::Sudo => {
            validate_sudo_secret(&stored)?;
            let mut buf = Zeroizing::new(Vec::with_capacity(stored.len() + 1));
            buf.extend_from_slice(stored.as_bytes());
            buf.push(b'\r');
            (buf, None, None)
        }
        PrivilegeSecretKind::Totp => {
            let config = parse_totp_spec(&stored)?;
            let now_secs = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| "System clock unavailable.".to_owned())?
                .as_secs();
            let (code, remaining) = generate_totp_at(&config, now_secs);
            let mut buf = Zeroizing::new(Vec::with_capacity(code.len() + 1));
            buf.extend_from_slice(code.as_bytes());
            buf.push(b'\r');
            (buf, Some(remaining), Some(config.period))
        }
    };

    tauri::async_runtime::spawn_blocking(move || session.write(&payload_bytes))
        .await
        .map_err(|_| "Failed to deliver credential to terminal.".to_owned())??;

    Ok(PrivilegeFillResult {
        filled: true,
        remaining_seconds,
        period,
    })
}

#[tauri::command]
pub(crate) async fn ops_delete_privilege_secret(
    scope_id: String,
    kind: PrivilegeSecretKind,
) -> Result<bool, String> {
    let account = keyring_account(&scope_id, kind)?;
    tauri::async_runtime::spawn_blocking(move || {
        let entry = keyring::Entry::new(PRIVILEGE_KEYRING_SERVICE, &account)
            .map_err(|_| "Unable to access system keychain.".to_owned())?;
        let _ = entry.delete_credential();
        Ok(true)
    })
    .await
    .map_err(|_| "Keychain task failed.".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_rfc6238_test_vector_and_parses_otpauth_uri() {
        let uri = "otpauth://totp/Ops:prod?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8&period=30&algorithm=SHA1";
        let cfg = parse_totp_spec(uri).unwrap();
        let (code, remaining) = generate_totp_at(&cfg, 59);
        assert_eq!(code.as_str(), "94287082");
        assert_eq!(remaining, 1);

        let cfg6 = parse_totp_spec("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ").unwrap();
        let (code6, _) = generate_totp_at(&cfg6, 59);
        assert_eq!(code6.as_str(), "287082");
    }

    #[test]
    fn rejects_hotp_uri_and_multiline_sudo_secret_injection() {
        assert!(parse_totp_spec("otpauth://hotp/Ops:prod?secret=GEZDGNBVGY3TQOJQ").is_err());
        assert!(validate_sudo_secret("good-pass\nrm -rf /").is_err());
        assert!(validate_sudo_secret("good-pass\rwhoami").is_err());
        assert!(validate_sudo_secret("good\0pass").is_err());
        assert!(validate_sudo_secret("s3cr3t!@#").is_ok());
    }
}
