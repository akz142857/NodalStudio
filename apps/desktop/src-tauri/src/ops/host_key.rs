//! SSH host-key preflight verification and TOFU/replacement approval against `known_hosts`.
//!
//! Security Invariants:
//! - INV-HK-1 (No Entry Injection): `ops_trust_host_key` strictly parses exactly 3 tokens,
//!   forbids control/newline characters, verifies host-token ownership and SHA-256 fingerprint,
//!   and reconstructs the canonical line in Rust rather than writing raw IPC strings.
//! - INV-HK-2 (Atomic 0600 Write & Symlink Rejection): Updates write via `NamedTempFile` with
//!   `0o600` mode, `sync_all`, and atomic `persist`, refusing symlink targets.
//! - INV-HK-3 (Multi-Host Preservation): Replacing a changed host strips only the matching
//!   host token from comma-separated lines, preserving unrelated sibling hosts.
//! - INV-HK-4 (Hashed `known_hosts` Support): Matches OpenSSH `|1|<salt>|<hash>` HMAC-SHA1
//!   entries in addition to plaintext hostnames.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
use ring::hmac;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State};
use tempfile::NamedTempFile;
use tokio::process::Command;
use uuid::Uuid;

use super::catalog::valid_hostname;
use super::{OpsState, is_offline_mode, load_host_and_all};

const KEYSCAN_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum HostKeyCheckResult {
    Verified {
        fingerprint: String,
        key_type: String,
    },
    Unknown {
        fingerprint: String,
        key_type: String,
        host_entry: String,
    },
    Changed {
        expected_fingerprint: String,
        actual_fingerprint: String,
        key_type: String,
        host_entry: String,
    },
}

pub(super) fn sha256_fingerprint_from_base64_blob(key_b64: &str) -> Option<String> {
    let trimmed = key_b64.trim();
    if trimmed.is_empty() || trimmed.len() > 16_384 {
        return None;
    }
    let decoded = STANDARD.decode(trimmed).ok()?;
    if decoded.is_empty() {
        return None;
    }
    let digest = Sha256::digest(&decoded);
    Some(format!("SHA256:{}", STANDARD_NO_PAD.encode(digest)))
}

fn valid_key_type(key_type: &str) -> bool {
    !key_type.is_empty()
        && key_type.len() <= 64
        && key_type.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'.' | b'@')
        })
}

fn format_known_hosts_host_field(host: &str, port: u16) -> String {
    let trimmed = host.trim();
    if port == 22 {
        trimmed.to_owned()
    } else {
        format!("[{trimmed}]:{port}")
    }
}

fn matches_hashed_host_token(token: &str, canonical_host: &str) -> bool {
    let Some(rest) = token.strip_prefix("|1|") else {
        return false;
    };
    let Some((salt_b64, expected_b64)) = rest.split_once('|') else {
        return false;
    };
    let (Ok(salt), Ok(expected)) = (STANDARD.decode(salt_b64), STANDARD.decode(expected_b64))
    else {
        return false;
    };
    let key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, &salt);
    hmac::verify(&key, canonical_host.as_bytes(), &expected).is_ok()
}

fn host_token_matches(token: &str, host: &str, port: u16) -> bool {
    let candidate = token.trim();
    if candidate.is_empty() || candidate.starts_with('!') {
        return false;
    }
    let normalized_host = host.trim().to_ascii_lowercase();
    let bracketed = format!("[{normalized_host}]:{port}");
    if candidate.starts_with("|1|") {
        if matches_hashed_host_token(candidate, &bracketed) {
            return true;
        }
        return port == 22 && matches_hashed_host_token(candidate, &normalized_host);
    }
    if candidate.starts_with('|') {
        return false;
    }
    if candidate.eq_ignore_ascii_case(&bracketed) {
        return true;
    }
    port == 22 && candidate.eq_ignore_ascii_case(&normalized_host)
}

/// Parses an OpenSSH `known_hosts` file and returns `(key_type, SHA256:...)` pairs matching `(host, port)`.
#[must_use]
pub(crate) fn find_known_host_fingerprints(
    content: &str,
    host: &str,
    port: u16,
) -> Vec<(String, String)> {
    let mut matches = Vec::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with('@') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(hosts_field) = parts.next() else {
            continue;
        };
        let Some(key_type) = parts.next() else {
            continue;
        };
        let Some(key_b64) = parts.next() else {
            continue;
        };
        if hosts_field
            .split(',')
            .any(|token| host_token_matches(token, host, port))
            && let Some(fp) = sha256_fingerprint_from_base64_blob(key_b64)
        {
            matches.push((key_type.to_owned(), fp));
        }
    }
    matches
}

fn resolve_known_hosts_path(custom_path: Option<&str>) -> Result<PathBuf, String> {
    if let Some(custom) = custom_path.map(str::trim).filter(|p| !p.is_empty()) {
        return Ok(PathBuf::from(custom));
    }
    #[cfg(feature = "sandboxed-ops-ssh")]
    {
        Err(
            "Configure an authorized KnownHosts file path in host settings for sandboxed SSH verification."
                .into(),
        )
    }
    #[cfg(not(feature = "sandboxed-ops-ssh"))]
    {
        let home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .ok_or_else(|| "Could not locate home directory for known_hosts.".to_owned())?;
        Ok(home.join(".ssh").join("known_hosts"))
    }
}

fn parse_keyscan_entry(stdout: &str, host: &str, port: u16) -> Option<(String, String, String)> {
    // Prefer ed25519 -> ecdsa -> rsa
    let mut candidates: Vec<(u8, String, String, String)> = Vec::new();
    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let _host_col = parts.next()?;
        let key_type = parts.next()?;
        let key_b64 = parts.next()?;
        if !valid_key_type(key_type) {
            continue;
        }
        let Some(fp) = sha256_fingerprint_from_base64_blob(key_b64) else {
            continue;
        };
        let rank = match key_type {
            "ssh-ed25519" => 0,
            t if t.starts_with("ecdsa-sha2-") => 1,
            "ssh-rsa" => 2,
            _ => 3,
        };
        let normalized_entry = format!(
            "{} {key_type} {key_b64}",
            format_known_hosts_host_field(host, port)
        );
        candidates.push((rank, key_type.to_owned(), fp, normalized_entry));
    }
    candidates.sort_by_key(|item| item.0);
    candidates
        .into_iter()
        .next()
        .map(|(_, key_type, fp, entry)| (key_type, fp, entry))
}

/// Validates an untrusted IPC `host_entry`, verifies ownership & SHA-256 fingerprint,
/// and returns a freshly reconstructed canonical single-line entry.
fn validate_and_canonicalize_trust_entry(
    host: &str,
    port: u16,
    expected_fingerprint: &str,
    raw_entry: &str,
) -> Result<String, String> {
    if raw_entry
        .bytes()
        .any(|b| matches!(b, b'\r' | b'\n' | b'\0'))
    {
        return Err("Host key entry cannot contain newline or control characters.".into());
    }
    let mut parts = raw_entry.split_whitespace();
    let host_col = parts
        .next()
        .ok_or_else(|| "Invalid host key entry.".to_owned())?;
    let key_type = parts
        .next()
        .ok_or_else(|| "Invalid host key entry.".to_owned())?;
    let key_b64 = parts
        .next()
        .ok_or_else(|| "Invalid host key entry.".to_owned())?;
    if parts.next().is_some() {
        return Err("Host key entry contains unexpected trailing tokens.".into());
    }
    if !host_token_matches(host_col, host, port) {
        return Err("Host key entry does not match the target host and port.".into());
    }
    if !valid_key_type(key_type) {
        return Err("Unsupported SSH host key algorithm.".into());
    }
    let actual_fp = sha256_fingerprint_from_base64_blob(key_b64)
        .ok_or_else(|| "Invalid base64 host key.".to_owned())?;
    if actual_fp != expected_fingerprint.trim() {
        return Err("Host key fingerprint verification mismatch.".into());
    }
    Ok(format!(
        "{} {key_type} {key_b64}",
        format_known_hosts_host_field(host, port)
    ))
}

#[tauri::command]
pub(crate) async fn ops_check_host_key(
    app: AppHandle,
    state: State<'_, OpsState>,
    host_id: Uuid,
) -> Result<HostKeyCheckResult, String> {
    if is_offline_mode(&app).await? {
        return Err("Host key preflight is unavailable in offline mode.".into());
    }
    let (host, _) = load_host_and_all(&app, &state, host_id)?;
    if !valid_hostname(&host.host) {
        return Err("Invalid SSH host name.".into());
    }
    if host.proxy_jump_host_id.is_some()
        || host
            .proxy_jump_raw
            .as_deref()
            .is_some_and(|jump| !jump.trim().is_empty())
    {
        return Err(
            "Direct ssh-keyscan preflight is unavailable for ProxyJump hosts; connect to verify through the jump host."
                .into(),
        );
    }
    let known_hosts_path = resolve_known_hosts_path(host.known_hosts_path.as_deref())?;

    let port_str = host.port.to_string();
    let scan_output = tokio::time::timeout(
        KEYSCAN_TIMEOUT,
        Command::new("ssh-keyscan")
            .args(["-p", &port_str, "-T", "5", "--", &host.host])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Host key scan timed out.".to_owned())?
    .map_err(|e| format!("Failed to run ssh-keyscan: {e}"))?;

    let stdout = String::from_utf8_lossy(&scan_output.stdout);
    let Some((key_type, actual_fp, host_entry)) =
        parse_keyscan_entry(&stdout, &host.host, host.port)
    else {
        return Err("Could not retrieve a public host key from the remote server.".into());
    };

    let existing_content = fs::read_to_string(&known_hosts_path).unwrap_or_default();
    let known = find_known_host_fingerprints(&existing_content, &host.host, host.port);
    if known.is_empty() {
        return Ok(HostKeyCheckResult::Unknown {
            fingerprint: actual_fp,
            key_type,
            host_entry,
        });
    }
    if known.iter().any(|(_, fp)| fp == &actual_fp) {
        return Ok(HostKeyCheckResult::Verified {
            fingerprint: actual_fp,
            key_type,
        });
    }
    let expected_fingerprint = known
        .iter()
        .find(|(kt, _)| kt == &key_type)
        .or_else(|| known.first())
        .map(|(_, fp)| fp.clone())
        .unwrap_or_default();
    Ok(HostKeyCheckResult::Changed {
        expected_fingerprint,
        actual_fingerprint: actual_fp,
        key_type,
        host_entry,
    })
}

fn rewrite_known_hosts_content(
    existing: &str,
    host: &str,
    port: u16,
    canonical_entry: &str,
    replace_existing: bool,
) -> String {
    let mut kept_lines: Vec<String> = Vec::new();
    for line in existing.lines() {
        let trimmed = line.trim();
        if replace_existing
            && !trimmed.is_empty()
            && !trimmed.starts_with('#')
            && !trimmed.starts_with('@')
            && let Some((hosts_field, rest)) = trimmed.split_once(char::is_whitespace)
        {
            let tokens: Vec<&str> = hosts_field.split(',').collect();
            let any_match = tokens
                .iter()
                .any(|token| host_token_matches(token, host, port));
            if any_match {
                let remaining: Vec<&str> = tokens
                    .into_iter()
                    .filter(|token| !host_token_matches(token, host, port))
                    .collect();
                if !remaining.is_empty() {
                    kept_lines.push(format!("{} {}", remaining.join(","), rest.trim_start()));
                }
                continue;
            }
        }
        kept_lines.push(line.to_owned());
    }
    kept_lines.push(canonical_entry.to_owned());
    let mut output = kept_lines.join("\n");
    output.push('\n');
    output
}

fn update_known_hosts_file(
    path: &Path,
    host: &str,
    port: u16,
    canonical_entry: &str,
    replace_existing: bool,
) -> Result<(), String> {
    if fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Err("Refusing to write to a symlinked known_hosts file.".into());
    }
    let parent = path
        .parent()
        .ok_or_else(|| "known_hosts path has no parent directory.".to_owned())?;
    if !parent.exists() {
        fs::create_dir_all(parent).map_err(|e| format!("Could not prepare .ssh directory: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    let existing = fs::read_to_string(path).unwrap_or_default();
    let output =
        rewrite_known_hosts_content(&existing, host, port, canonical_entry, replace_existing);

    let mut temp = NamedTempFile::new_in(parent)
        .map_err(|e| format!("Could not create temp known_hosts file: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Could not set permissions on known_hosts: {e}"))?;
    }
    temp.write_all(output.as_bytes())
        .map_err(|e| format!("Could not write known_hosts: {e}"))?;
    temp.as_file()
        .sync_all()
        .map_err(|e| format!("Could not flush known_hosts: {e}"))?;
    temp.persist(path)
        .map_err(|e| format!("Could not replace known_hosts atomically: {e}"))?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn ops_trust_host_key(
    app: AppHandle,
    state: State<'_, OpsState>,
    host_id: Uuid,
    expected_fingerprint: String,
    host_entry: String,
    replace_existing: bool,
) -> Result<bool, String> {
    let (host, _) = load_host_and_all(&app, &state, host_id)?;
    if !valid_hostname(&host.host) {
        return Err("Invalid SSH host name.".into());
    }
    let canonical_entry = validate_and_canonicalize_trust_entry(
        &host.host,
        host.port,
        &expected_fingerprint,
        &host_entry,
    )?;
    let known_hosts_path = resolve_known_hosts_path(host.known_hosts_path.as_deref())?;
    update_known_hosts_file(
        &known_hosts_path,
        &host.host,
        host.port,
        &canonical_entry,
        replace_existing,
    )?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_known_hosts_including_hashed_entries_and_sha256_fingerprints() {
        let blob = STANDARD.encode(b"ssh-ed25519-test-public-key-bytes");
        // Construct a real OpenSSH |1|salt|hmac-sha1 entry for "hashed.internal"
        let salt = b"0123456789abcdef0123";
        let key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, salt);
        let digest = hmac::sign(&key, b"hashed.internal");
        let hashed_token = format!(
            "|1|{}|{}",
            STANDARD.encode(salt),
            STANDARD.encode(digest.as_ref())
        );

        let content = format!(
            "# comment\nprod.internal,10.0.0.1 ssh-ed25519 {blob}\n[custom.internal]:2222 ssh-ed25519 {blob}\n{hashed_token} ssh-ed25519 {blob}\n"
        );
        let m1 = find_known_host_fingerprints(&content, "prod.internal", 22);
        assert_eq!(m1.len(), 1);
        assert!(m1[0].1.starts_with("SHA256:"));

        let m2 = find_known_host_fingerprints(&content, "custom.internal", 2222);
        assert_eq!(m2.len(), 1);
        assert_eq!(m2[0].1, m1[0].1);

        let m3 = find_known_host_fingerprints(&content, "hashed.internal", 22);
        assert_eq!(m3.len(), 1);
        assert_eq!(m3[0].1, m1[0].1);

        assert!(find_known_host_fingerprints(&content, "custom.internal", 22).is_empty());
    }

    #[test]
    fn rejects_newline_injection_and_forged_host_tokens_and_preserves_siblings() {
        let blob = STANDARD.encode(b"ssh-ed25519-test-public-key-bytes");
        let fp = sha256_fingerprint_from_base64_blob(&blob).unwrap();

        // Counterexample 1: Newline injection with evil second line
        let injected = format!("prod.internal ssh-ed25519 {blob}\n* ssh-ed25519 {blob}");
        assert!(
            validate_and_canonicalize_trust_entry("prod.internal", 22, &fp, &injected).is_err()
        );

        // Counterexample 2: Forged host column targeting another server
        let forged = format!("other.internal ssh-ed25519 {blob}");
        assert!(validate_and_canonicalize_trust_entry("prod.internal", 22, &fp, &forged).is_err());

        // Counterexample 3: Trailing tokens / comment injection
        let trailing = format!("prod.internal ssh-ed25519 {blob} extra");
        assert!(
            validate_and_canonicalize_trust_entry("prod.internal", 22, &fp, &trailing).is_err()
        );

        // Valid entry canonicalizes cleanly
        let canonical = validate_and_canonicalize_trust_entry(
            "prod.internal",
            22,
            &fp,
            &format!("prod.internal ssh-ed25519 {blob}"),
        )
        .unwrap();
        assert_eq!(canonical, format!("prod.internal ssh-ed25519 {blob}"));

        // Counterexample 4: Replacing prod.internal on a multi-host line preserves 10.0.0.1!
        let existing = format!("prod.internal,10.0.0.1 ssh-ed25519 {blob}\n");
        let new_blob = STANDARD.encode(b"ssh-ed25519-rotated-key");
        let new_entry = format!("prod.internal ssh-ed25519 {new_blob}");
        let rewritten =
            rewrite_known_hosts_content(&existing, "prod.internal", 22, &new_entry, true);
        assert!(rewritten.contains(&format!("10.0.0.1 ssh-ed25519 {blob}")));
        assert!(rewritten.contains(&new_entry));
        assert!(!rewritten.contains("prod.internal,10.0.0.1"));
    }
}
