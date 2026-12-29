//! L0 GitHub credential management: OS keychain storage, optional `gh` CLI discovery, and `OAuth` client ID resolution.

use std::time::Duration;

#[cfg(not(feature = "mac-app-store"))]
use chrono::Utc;
use tokio::sync::Semaphore;
use zeroize::Zeroizing;

use super::types::{ERR_UNAUTHENTICATED, ERR_VALIDATION, GitHubAccountSummary, github_err};
#[cfg(not(feature = "mac-app-store"))]
use super::types::{GitHubAccountSource, make_account_id, normalize_host};

const GITHUB_KEYRING_SERVICE: &str = "com.claycosmos.nodalstudio.github";
const KEYRING_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(not(feature = "mac-app-store"))]
const GH_CLI_TIMEOUT: Duration = Duration::from_secs(15);

static GITHUB_KEYRING_SEMAPHORE: Semaphore = Semaphore::const_new(1);

fn validate_account_id(account_id: &str) -> Result<String, String> {
    let trimmed = account_id.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.chars().any(char::is_control) {
        return Err(github_err(
            ERR_VALIDATION,
            "Invalid GitHub account identifier.",
        ));
    }
    Ok(trimmed.to_owned())
}

fn keyring_account(account_id: &str) -> String {
    format!("nodalstudio.github.account.{account_id}")
}

/// Saves a GitHub token (PAT or `OAuth` access token) in the OS keychain.
///
/// # Errors
/// Returns a `validation::...` error for empty inputs or an `unauthenticated::...` error if the keychain fails or times out.
pub async fn save_token(account_id: &str, token: &str) -> Result<(), String> {
    let clean_id = validate_account_id(account_id)?;
    let secret = Zeroizing::new(token.trim().to_owned());
    if secret.is_empty() {
        return Err(github_err(ERR_VALIDATION, "GitHub token cannot be empty."));
    }
    let account = keyring_account(&clean_id);
    let permit = tokio::time::timeout(KEYRING_TIMEOUT, GITHUB_KEYRING_SEMAPHORE.acquire())
        .await
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Keychain write timed out."))?
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Credential store is unavailable."))?;

    let write_task = tokio::task::spawn_blocking(move || {
        // Timing out the JoinHandle does not stop the OS operation. Serialize
        // credential mutations until the worker itself actually completes.
        let _permit = permit;
        let entry = keyring::Entry::new(GITHUB_KEYRING_SERVICE, &account).map_err(|_| {
            github_err(
                ERR_UNAUTHENTICATED,
                "Could not access the system keychain for GitHub credentials.",
            )
        })?;
        entry.set_password(secret.as_str()).map_err(|_| {
            github_err(
                ERR_UNAUTHENTICATED,
                "Could not save the GitHub token in the system keychain.",
            )
        })
    });

    let result = tokio::time::timeout(KEYRING_TIMEOUT, write_task).await;
    result
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Keychain write timed out."))?
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Keychain write failed."))?
}

/// Loads a stored GitHub token from the OS keychain into a zeroizing buffer.
///
/// # Errors
/// Returns an `unauthenticated::...` error if no token exists or the keychain cannot be accessed.
pub async fn load_token(account_id: &str) -> Result<Zeroizing<String>, String> {
    let clean_id = validate_account_id(account_id)?;
    let account = keyring_account(&clean_id);
    let permit = tokio::time::timeout(KEYRING_TIMEOUT, GITHUB_KEYRING_SEMAPHORE.acquire())
        .await
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Keychain lookup timed out."))?
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Credential store is unavailable."))?;

    let lookup_task = tokio::task::spawn_blocking(move || {
        let entry = keyring::Entry::new(GITHUB_KEYRING_SERVICE, &account).map_err(|_| {
            github_err(
                ERR_UNAUTHENTICATED,
                "Could not access the system keychain for GitHub credentials.",
            )
        })?;
        match entry.get_password() {
            Ok(secret) if !secret.trim().is_empty() => Ok(Zeroizing::new(secret)),
            Ok(_) | Err(keyring::Error::NoEntry) => Err(github_err(
                ERR_UNAUTHENTICATED,
                "No GitHub token is stored for this account on this device.",
            )),
            Err(_) => Err(github_err(
                ERR_UNAUTHENTICATED,
                "Could not read the GitHub token from the system keychain.",
            )),
        }
    });

    let result = tokio::time::timeout(KEYRING_TIMEOUT, lookup_task).await;
    drop(permit);
    result
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Keychain lookup timed out."))?
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Keychain lookup failed."))?
}

/// Deletes a stored GitHub token from the OS keychain. Missing entries succeed cleanly.
///
/// # Errors
/// Returns an `unauthenticated::...` error if the keychain cannot be accessed or deletion fails.
pub async fn delete_token(account_id: &str) -> Result<(), String> {
    let clean_id = validate_account_id(account_id)?;
    let account = keyring_account(&clean_id);
    let permit = tokio::time::timeout(KEYRING_TIMEOUT, GITHUB_KEYRING_SEMAPHORE.acquire())
        .await
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Keychain delete timed out."))?
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Credential store is unavailable."))?;

    let delete_task = tokio::task::spawn_blocking(move || {
        // A late reset deletion must never overtake a subsequent login.
        let _permit = permit;
        let entry = keyring::Entry::new(GITHUB_KEYRING_SERVICE, &account).map_err(|_| {
            github_err(
                ERR_UNAUTHENTICATED,
                "Could not access the system keychain for GitHub credentials.",
            )
        })?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(github_err(
                ERR_UNAUTHENTICATED,
                "Could not remove the GitHub token from the system keychain.",
            )),
        }
    });

    let result = tokio::time::timeout(KEYRING_TIMEOUT, delete_task).await;
    result
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Keychain delete timed out."))?
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Keychain delete failed."))?
}

/// Resolves the GitHub `OAuth` Device Flow client ID from an explicit override, compile-time env, or runtime env.
pub fn oauth_client_id(override_client_id: Option<&str>) -> Option<String> {
    if let Some(explicit) = override_client_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Some(explicit.to_owned());
    }
    if let Some(compiled) = option_env!("NODALSTUDIO_GITHUB_OAUTH_CLIENT_ID")
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Some(compiled.to_owned());
    }
    std::env::var("NODALSTUDIO_GITHUB_OAUTH_CLIENT_ID")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

#[cfg(not(feature = "mac-app-store"))]
fn parse_gh_auth_status(output: &str, now_rfc3339: &str) -> Vec<GitHubAccountSummary> {
    let mut accounts: Vec<GitHubAccountSummary> = Vec::new();
    let mut current: Option<GitHubAccountSummary> = None;

    let flush_current = |slot: &mut Option<GitHubAccountSummary>,
                         out: &mut Vec<GitHubAccountSummary>| {
        if let Some(account) = slot.take()
            && !out.iter().any(|existing| existing.id == account.id)
        {
            out.push(account);
        }
    };

    for raw_line in output.lines() {
        let line = raw_line.trim_end();
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Host section headers appear flush-left in `gh auth status`.
        if !line.starts_with(char::is_whitespace)
            && !trimmed.starts_with(['✓', 'X', '!', '-', '*', '•'])
            && normalize_host(trimmed).is_ok()
        {
            flush_current(&mut current, &mut accounts);
            continue;
        }

        if let Some(after_logged_in) = trimmed.split_once("Logged in to ").map(|(_, rest)| rest)
            && !trimmed.contains("Failed to log in")
        {
            flush_current(&mut current, &mut accounts);
            let mut parts = after_logged_in.split_whitespace();
            let raw_host = parts.next().unwrap_or_default();
            let keyword = parts.next().unwrap_or_default();
            let raw_login = parts.next().unwrap_or_default();
            if matches!(keyword, "account" | "as")
                && let Ok(host) = normalize_host(raw_host)
            {
                let login = raw_login
                    .trim_matches(|ch: char| matches!(ch, '\'' | '"' | '(' | ')' | ',' | ':'));
                if !login.is_empty()
                    && !login.starts_with('-')
                    && login
                        .chars()
                        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
                {
                    current = Some(GitHubAccountSummary {
                        id: make_account_id(&host, login, GitHubAccountSource::GhCli),
                        host,
                        login: login.to_owned(),
                        source: GitHubAccountSource::GhCli,
                        scopes: Vec::new(),
                        avatar_url: None,
                        updated_at: now_rfc3339.to_owned(),
                    });
                }
            }
            continue;
        }

        if let Some(scopes_raw) = trimmed.split_once("Token scopes:").map(|(_, rest)| rest)
            && let Some(active) = current.as_mut()
        {
            let mut scopes: Vec<String> = scopes_raw
                .split(',')
                .map(|part| part.trim().trim_matches(|ch| matches!(ch, '\'' | '"')))
                .filter(|part| !part.is_empty())
                .map(str::to_owned)
                .collect();
            scopes.sort();
            scopes.dedup();
            active.scopes = scopes;
        }
    }

    flush_current(&mut current, &mut accounts);
    accounts
}

#[cfg(not(feature = "mac-app-store"))]
fn validate_cli_login(login: &str) -> Result<String, String> {
    let trimmed = login.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.starts_with('-')
        || !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
    {
        return Err(github_err(ERR_VALIDATION, "Invalid GitHub username."));
    }
    Ok(trimmed.to_owned())
}

#[cfg(not(feature = "mac-app-store"))]
fn configure_isolated_gh_command(cmd: &mut tokio::process::Command) {
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("NO_COLOR", "1")
        .env_remove("GH_TOKEN")
        .env_remove("GITHUB_TOKEN")
        .env_remove("GH_ENTERPRISE_TOKEN")
        .env_remove("GITHUB_ENTERPRISE_TOKEN")
        .env_remove("GH_HOST");
    if let Some(path_env) = crate::commands::agent_tools::resolved_shell_path_env() {
        cmd.env("PATH", path_env);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
}

#[cfg(not(feature = "mac-app-store"))]
fn parse_active_gh_login_for_host(output: &str, clean_host: &str) -> Option<String> {
    struct ParsedEntry {
        host: String,
        login: String,
        active: Option<bool>,
    }

    let mut entries: Vec<ParsedEntry> = Vec::new();
    let mut current: Option<ParsedEntry> = None;

    let flush = |slot: &mut Option<ParsedEntry>, out: &mut Vec<ParsedEntry>| {
        if let Some(entry) = slot.take() {
            out.push(entry);
        }
    };

    for raw_line in output.lines() {
        let line = raw_line.trim_end();
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !line.starts_with(char::is_whitespace)
            && !trimmed.starts_with(['✓', 'X', '!', '-', '*', '•'])
            && normalize_host(trimmed).is_ok()
        {
            flush(&mut current, &mut entries);
            continue;
        }

        if let Some(after_logged_in) = trimmed.split_once("Logged in to ").map(|(_, rest)| rest)
            && !trimmed.contains("Failed to log in")
        {
            flush(&mut current, &mut entries);
            let mut parts = after_logged_in.split_whitespace();
            let raw_host = parts.next().unwrap_or_default();
            let keyword = parts.next().unwrap_or_default();
            let raw_login = parts.next().unwrap_or_default();
            if matches!(keyword, "account" | "as")
                && let Ok(host) = normalize_host(raw_host)
            {
                let login = raw_login
                    .trim_matches(|ch: char| matches!(ch, '\'' | '"' | '(' | ')' | ',' | ':'));
                if validate_cli_login(login).is_ok() {
                    current = Some(ParsedEntry {
                        host,
                        login: login.to_owned(),
                        active: None,
                    });
                }
            }
            continue;
        }

        if let Some(active_raw) = trimmed
            .split_once("Active account:")
            .map(|(_, rest)| rest.trim())
            && let Some(entry) = current.as_mut()
        {
            if active_raw.eq_ignore_ascii_case("true") {
                entry.active = Some(true);
            } else if active_raw.eq_ignore_ascii_case("false") {
                entry.active = Some(false);
            }
        }
    }
    flush(&mut current, &mut entries);

    let host_entries: Vec<ParsedEntry> = entries
        .into_iter()
        .filter(|entry| entry.host.eq_ignore_ascii_case(clean_host))
        .collect();

    if let Some(active_entry) = host_entries.iter().find(|entry| entry.active == Some(true)) {
        return Some(active_entry.login.clone());
    }
    if host_entries.len() == 1 && host_entries[0].active.is_none() {
        return Some(host_entries[0].login.clone());
    }
    None
}

/// Detects authenticated GitHub CLI (`gh`) accounts on direct builds.
/// Returns an empty list on Mac App Store builds or when `gh` is not installed.
///
/// # Errors
/// Returns an `unauthenticated::...` error only if executing `gh` fails unexpectedly.
#[cfg(not(feature = "mac-app-store"))]
pub async fn detect_gh_cli_accounts() -> Result<Vec<GitHubAccountSummary>, String> {
    let Some(gh_path) = crate::commands::agent_tools::find_binary_on_system("gh") else {
        return Ok(Vec::new());
    };
    let mut cmd = tokio::process::Command::new(&gh_path);
    cmd.args(["auth", "status"]);
    configure_isolated_gh_command(&mut cmd);

    let output = tokio::time::timeout(GH_CLI_TIMEOUT, cmd.output())
        .await
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Timed out checking `gh auth status`."))?
        .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Failed to run GitHub CLI (`gh`)."))?;

    let mut combined = String::from_utf8_lossy(&output.stdout).into_owned();
    if !output.stderr.is_empty() {
        if !combined.is_empty() {
            combined.push('\n');
        }
        combined.push_str(&String::from_utf8_lossy(&output.stderr));
    }
    let now = Utc::now().to_rfc3339();
    Ok(parse_gh_auth_status(&combined, &now))
}

/// Mac App Store builds cannot invoke external `gh` binaries; returns an empty account list.
///
/// # Errors
/// Never returns an error in Mac App Store builds.
#[cfg(feature = "mac-app-store")]
#[allow(clippy::unused_async)]
pub async fn detect_gh_cli_accounts() -> Result<Vec<GitHubAccountSummary>, String> {
    Ok(Vec::new())
}

/// Fetches a token on-demand from the local GitHub CLI (`gh`) into a zeroizing buffer.
///
/// # Errors
/// Returns a `validation::...` error for invalid arguments or `unauthenticated::...` if `gh` cannot supply a token.
#[cfg(not(feature = "mac-app-store"))]
pub async fn load_gh_cli_token(host: &str, login: &str) -> Result<Zeroizing<String>, String> {
    let clean_host = normalize_host(host)?;
    let clean_login = validate_cli_login(login)?;
    let gh_path = crate::commands::agent_tools::find_binary_on_system("gh").ok_or_else(|| {
        github_err(
            ERR_UNAUTHENTICATED,
            "GitHub CLI (`gh`) is not installed or could not be found on PATH.",
        )
    })?;

    let run_gh = |args: Vec<String>| {
        let gh_bin = gh_path.clone();
        async move {
            let mut cmd = tokio::process::Command::new(&gh_bin);
            cmd.args(&args);
            configure_isolated_gh_command(&mut cmd);
            tokio::time::timeout(GH_CLI_TIMEOUT, cmd.output())
                .await
                .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Timed out reading token from `gh`."))?
                .map_err(|_| github_err(ERR_UNAUTHENTICATED, "Failed to invoke GitHub CLI (`gh`)."))
        }
    };

    let primary_output = run_gh(vec![
        "auth".into(),
        "token".into(),
        "--hostname".into(),
        clean_host.clone(),
        "--user".into(),
        clean_login.clone(),
    ])
    .await?;
    let primary_stdout = Zeroizing::new(primary_output.stdout);

    let (status_ok, token_stdout) = if !primary_output.status.success()
        && String::from_utf8_lossy(&primary_output.stderr).contains("unknown flag: --user")
    {
        drop(primary_stdout);
        // Legacy `gh` without `--user`: verify the active logged-in user for `clean_host` matches `clean_login`.
        let status_output = run_gh(vec![
            "auth".into(),
            "status".into(),
            "--hostname".into(),
            clean_host.clone(),
        ])
        .await?;
        let mut combined_status = String::from_utf8_lossy(&status_output.stdout).into_owned();
        if !status_output.stderr.is_empty() {
            if !combined_status.is_empty() {
                combined_status.push('\n');
            }
            combined_status.push_str(&String::from_utf8_lossy(&status_output.stderr));
        }
        let active_login = parse_active_gh_login_for_host(&combined_status, &clean_host);
        if !active_login
            .as_deref()
            .is_some_and(|active| active.eq_ignore_ascii_case(&clean_login))
        {
            return Err(github_err(
                ERR_UNAUTHENTICATED,
                format!(
                    "Active GitHub CLI account for {clean_host} does not match `{clean_login}`. Switch accounts with `gh auth switch` or upgrade `gh`."
                ),
            ));
        }
        let fallback_output = run_gh(vec![
            "auth".into(),
            "token".into(),
            "--hostname".into(),
            clean_host,
        ])
        .await?;
        (
            fallback_output.status.success(),
            Zeroizing::new(fallback_output.stdout),
        )
    } else {
        (primary_output.status.success(), primary_stdout)
    };

    if !status_ok {
        return Err(github_err(
            ERR_UNAUTHENTICATED,
            format!(
                "GitHub CLI could not provide a token for `{clean_login}`. Run `gh auth login` or add a PAT/OAuth account."
            ),
        ));
    }

    let decoded = Zeroizing::new(String::from_utf8_lossy(&token_stdout).into_owned());
    let token = Zeroizing::new(decoded.trim().to_owned());
    drop(decoded);
    drop(token_stdout);
    if token.is_empty() {
        return Err(github_err(
            ERR_UNAUTHENTICATED,
            "GitHub CLI returned an empty token.",
        ));
    }
    Ok(token)
}

/// Mac App Store builds cannot invoke external `gh` binaries.
///
/// # Errors
/// Always returns `unauthenticated::...` in Mac App Store builds.
#[cfg(feature = "mac-app-store")]
#[allow(clippy::unused_async)]
pub async fn load_gh_cli_token(_host: &str, _login: &str) -> Result<Zeroizing<String>, String> {
    Err(github_err(
        ERR_UNAUTHENTICATED,
        "GitHub CLI accounts are not available in Mac App Store builds. Sign in with OAuth or a Personal Access Token.",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_oauth_client_id_override_first() {
        assert_eq!(
            oauth_client_id(Some("  Iv1.override123  ")).as_deref(),
            Some("Iv1.override123")
        );
    }

    #[cfg(not(feature = "mac-app-store"))]
    #[test]
    fn parses_modern_and_legacy_gh_auth_status_output() {
        let output = r"
github.com
  ✓ Logged in to github.com account octocat (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo'

  ✓ Logged in to github.com account octocat-work (/Users/dev/.config/gh/hosts.yml)
  - Active account: false
  - Token scopes: 'repo', 'workflow'

  X Failed to log in to github.com account broken-acct (keyring)

git.corp.example
  ✓ Logged in to git.corp.example as corp-dev (/Users/dev/.config/gh/hosts.yml)
  ✓ Token scopes: repo, read:org
";
        let accounts = parse_gh_auth_status(output, "2026-12-06T00:00:00Z");
        assert_eq!(accounts.len(), 3);
        assert_eq!(accounts[0].host, "github.com");
        assert_eq!(accounts[0].login, "octocat");
        assert_eq!(accounts[0].source, GitHubAccountSource::GhCli);
        assert_eq!(accounts[0].scopes, vec!["gist", "read:org", "repo"]);
        assert_eq!(accounts[1].login, "octocat-work");
        assert_eq!(accounts[1].scopes, vec!["repo", "workflow"]);
        assert_eq!(accounts[2].host, "git.corp.example");
        assert_eq!(accounts[2].login, "corp-dev");
        assert_eq!(accounts[2].scopes, vec!["read:org", "repo"]);

        assert_eq!(
            parse_active_gh_login_for_host(output, "github.com").as_deref(),
            Some("octocat")
        );
        assert_eq!(
            parse_active_gh_login_for_host(output, "git.corp.example").as_deref(),
            Some("corp-dev")
        );
        assert_eq!(
            parse_active_gh_login_for_host(output, "other.example"),
            None
        );

        // Multiple accounts without any Active account flag must fail closed.
        let ambiguous = r"
github.com
  ✓ Logged in to github.com account alice (keyring)
  ✓ Logged in to github.com account bob (keyring)
";
        assert_eq!(
            parse_active_gh_login_for_host(ambiguous, "github.com"),
            None
        );
    }
}
