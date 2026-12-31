//! Shared IPC types, validation helpers, and structured error formatting for GitHub integration.

use std::net::{Ipv4Addr, Ipv6Addr};

use reqwest::Url;
use serde::{Deserialize, Serialize};

pub const ERR_UNAUTHENTICATED: &str = "unauthenticated";
pub const ERR_SSO_REQUIRED: &str = "sso_required";
pub const ERR_FORBIDDEN: &str = "forbidden";
pub const ERR_NOT_FOUND: &str = "not_found";
pub const ERR_RATE_LIMITED: &str = "rate_limited";
pub const ERR_NETWORK: &str = "network";
pub const ERR_OFFLINE: &str = "offline";
pub const ERR_VALIDATION: &str = "validation";
pub const ERR_OAUTH_UNCONFIGURED: &str = "oauth_unconfigured";
pub const ERR_CACHE_MISS: &str = "cache_miss";

/// Formats a structured GitHub error string as `{code}::{message}` for IPC consumers.
pub fn github_err(code: &str, message: impl AsRef<str>) -> String {
    format!("{code}::{}", message.as_ref())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum GitHubAccountSource {
    GhCli,
    Pat,
    Oauth,
}

impl GitHubAccountSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::GhCli => "ghCli",
            Self::Pat => "pat",
            Self::Oauth => "oauth",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "ghCli" | "gh_cli" => Some(Self::GhCli),
            "pat" => Some(Self::Pat),
            "oauth" => Some(Self::Oauth),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubAccountSummary {
    pub id: String,
    pub host: String,
    pub login: String,
    pub source: GitHubAccountSource,
    pub scopes: Vec<String>,
    pub avatar_url: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubRepoBinding {
    pub repo_key: String,
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub remote_name: String,
    pub account_id: Option<String>,
    pub branch_pattern: Option<String>,
    pub last_filter: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum GitHubTaskKind {
    Issue,
    Pr,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubTaskItem {
    pub kind: GitHubTaskKind,
    pub number: u64,
    pub title: String,
    pub state: String,
    pub is_draft: bool,
    pub author: String,
    pub author_association: String,
    pub assignees: Vec<String>,
    pub requested_reviewers: Vec<String>,
    pub check_state: Option<String>,
    pub linked_pr_numbers: Vec<u64>,
    pub updated_at: String,
    pub url: String,
    pub base_ref: Option<String>,
    pub head_ref: Option<String>,
    pub base_sha: Option<String>,
    pub head_sha: Option<String>,
    pub is_fork: bool,
    pub repo_id: String,
    pub host: String,
    pub owner: String,
    pub repo: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubCommentItem {
    pub id: u64,
    pub author: String,
    pub author_association: String,
    pub body: String,
    pub has_hidden_html_comments: bool,
    pub created_at: String,
    pub updated_at: String,
    pub url: String,
    pub path: Option<String>,
    pub line: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_line: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_line: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_start_line: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_side: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_hunk: Option<String>,
    pub is_review_comment: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubCheckItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_id: Option<String>,
    pub name: String,
    pub status: String,
    pub conclusion: Option<String>,
    pub details_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubTaskDetail {
    #[serde(default)]
    pub account_id: String,
    pub item: GitHubTaskItem,
    pub body: String,
    pub has_hidden_html_comments: bool,
    pub comments: Vec<GitHubCommentItem>,
    pub checks: Vec<GitHubCheckItem>,
    pub linked_prs: Vec<GitHubTaskItem>,
    pub fetched_at: String,
    pub from_cache: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubTaskStatusSnapshot {
    pub kind: GitHubTaskKind,
    pub number: u64,
    pub title: String,
    pub state: String,
    pub is_draft: bool,
    pub assignees: Vec<String>,
    pub requested_reviewers: Vec<String>,
    pub check_state: Option<String>,
    pub checks: Vec<GitHubCheckItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_synced_at: Option<String>,
    /// Every CI source, including conditional responses, was verified online.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_verified: Option<bool>,
    pub head_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_commit_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    #[serde(default)]
    pub merge_confirmed: bool,
    pub updated_at: String,
    pub fetched_at: String,
    pub from_cache: bool,
    pub rate_limit_remaining: Option<u32>,
    pub rate_limit_reset_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubTaskListResponse {
    pub items: Vec<GitHubTaskItem>,
    pub has_next_page: bool,
    pub next_page: Option<u32>,
    pub fetched_at: String,
    pub from_cache: bool,
    pub viewer_login: Option<String>,
    pub rate_limit_remaining: Option<u32>,
    pub rate_limit_reset_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubOAuthStartResponse {
    pub attempt_id: uuid::Uuid,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubOAuthPollResponse {
    pub status: String,
    pub account: Option<GitHubAccountSummary>,
    pub interval: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubManagedWorktreeRecord {
    pub repo_key: String,
    pub external_key: String,
    pub worktree_path: String,
    pub branch: Option<String>,
    pub purpose: String,
    pub head_sha: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubDraftPrResult {
    pub number: u64,
    pub url: String,
    pub title: String,
    pub is_draft: bool,
    pub reused_existing: bool,
    pub head_sha: Option<String>,
}

fn is_forbidden_ipv4(ip: Ipv4Addr) -> bool {
    ip.is_loopback() || ip.is_unspecified() || ip.is_link_local()
}

fn is_forbidden_ipv6(ip: Ipv6Addr) -> bool {
    ip.is_loopback()
        || ip.is_unspecified()
        || (ip.segments()[0] & 0xffc0) == 0xfe80
        || ip.to_ipv4_mapped().is_some_and(is_forbidden_ipv4)
        || ip.to_ipv4().is_some_and(is_forbidden_ipv4)
}

fn parse_optional_port(raw_port: &str) -> Result<u16, String> {
    if raw_port.is_empty() || !raw_port.bytes().all(|b| b.is_ascii_digit()) {
        return Err(github_err(
            ERR_VALIDATION,
            "GitHub host port must be a valid TCP port (1-65535).",
        ));
    }
    raw_port
        .parse::<u16>()
        .ok()
        .filter(|&port| port > 0)
        .ok_or_else(|| {
            github_err(
                ERR_VALIDATION,
                "GitHub host port must be a valid TCP port (1-65535).",
            )
        })
}

/// Splits a normalized GitHub host (`github.com`, `git.corp.example:8443`, `[2001:db8::1]:8443`)
/// into `(host_without_port, optional_port)`.
pub(crate) fn split_host_and_port(clean_host: &str) -> (&str, Option<u16>) {
    if clean_host.starts_with('[') {
        if let Some(end_bracket) = clean_host.find(']') {
            let host = &clean_host[..=end_bracket];
            let rest = &clean_host[end_bracket + 1..];
            let port = rest.strip_prefix(':').and_then(|p| p.parse::<u16>().ok());
            return (host, port);
        }
        return (clean_host, None);
    }
    if let Some((host, port_str)) = clean_host.rsplit_once(':')
        && let Ok(port) = port_str.parse::<u16>()
    {
        return (host, Some(port));
    }
    (clean_host, None)
}

fn validate_parsed_url_host(normalized: &str) -> Result<(), String> {
    let invalid = || {
        github_err(
            ERR_VALIDATION,
            "GitHub host must be a valid hostname such as github.com.",
        )
    };
    let forbidden = || {
        github_err(
            ERR_VALIDATION,
            "GitHub host cannot target loopback, unspecified, or link-local addresses.",
        )
    };
    let candidate_url = Url::parse(&format!("https://{normalized}")).map_err(|_| invalid())?;
    if candidate_url.path() != "/"
        || candidate_url.query().is_some()
        || candidate_url.fragment().is_some()
        || !candidate_url.username().is_empty()
        || candidate_url.password().is_some()
    {
        return Err(invalid());
    }
    let parsed_host = candidate_url.host_str().ok_or_else(invalid)?;
    if parsed_host.starts_with('[') && parsed_host.ends_with(']') {
        let ipv6 = parsed_host[1..parsed_host.len() - 1]
            .parse::<Ipv6Addr>()
            .map_err(|_| invalid())?;
        if is_forbidden_ipv6(ipv6) {
            return Err(forbidden());
        }
    } else if let Ok(ipv4) = parsed_host.parse::<Ipv4Addr>() {
        if is_forbidden_ipv4(ipv4) {
            return Err(forbidden());
        }
    } else if parsed_host == "localhost" || parsed_host.ends_with(".localhost") {
        return Err(forbidden());
    }
    Ok(())
}

/// Normalizes and validates a GitHub hostname (e.g., `github.com` or `git.corp.example:8443`).
/// Strips default `:443` and rejects malformed labels, loopback, unspecified, and link-local addresses.
///
/// # Errors
/// Returns a `validation::...` error if the hostname is empty, invalid, or targets a restricted host.
pub fn normalize_host(raw: &str) -> Result<String, String> {
    let invalid = || {
        github_err(
            ERR_VALIDATION,
            "GitHub host must be a valid hostname such as github.com.",
        )
    };
    let lowered = raw.trim().to_ascii_lowercase();
    let trimmed = lowered
        .strip_prefix("https://")
        .or_else(|| lowered.strip_prefix("http://"))
        .unwrap_or(&lowered)
        .trim_end_matches('/');

    if trimmed.is_empty()
        || trimmed.len() > 255
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_ascii_whitespace())
        || trimmed.contains(['/', '?', '#', '@', '\\'])
    {
        return Err(invalid());
    }

    let (host_part, port) = if let Some(after_open) = trimmed.strip_prefix('[') {
        let Some((inside, rest)) = after_open.split_once(']') else {
            return Err(invalid());
        };
        let ipv6 = inside.parse::<Ipv6Addr>().map_err(|_| invalid())?;
        if is_forbidden_ipv6(ipv6) {
            return Err(github_err(
                ERR_VALIDATION,
                "GitHub host cannot target loopback, unspecified, or link-local addresses.",
            ));
        }
        let parsed_port = if rest.is_empty() {
            None
        } else if let Some(port_str) = rest.strip_prefix(':') {
            Some(parse_optional_port(port_str)?)
        } else {
            return Err(invalid());
        };
        (format!("[{ipv6}]"), parsed_port)
    } else {
        if trimmed.contains(['[', ']']) || trimmed.matches(':').count() > 1 {
            return Err(invalid());
        }
        let (host_raw, parsed_port) = match trimmed.split_once(':') {
            Some((host_only, port_str)) => (host_only, Some(parse_optional_port(port_str)?)),
            None => (trimmed, None),
        };
        if host_raw.is_empty()
            || host_raw.len() > 253
            || host_raw.starts_with('.')
            || host_raw.ends_with('.')
            || host_raw.starts_with('-')
            || host_raw.ends_with('-')
            || host_raw.contains("..")
            || !host_raw
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-'))
        {
            return Err(invalid());
        }
        for label in host_raw.split('.') {
            if label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
            {
                return Err(invalid());
            }
        }
        (host_raw.to_owned(), parsed_port)
    };

    let normalized = match port {
        Some(443) | None => host_part,
        Some(custom_port) => format!("{host_part}:{custom_port}"),
    };
    validate_parsed_url_host(&normalized)?;
    Ok(normalized)
}

/// Validates a GitHub owner or repository name segment.
///
/// # Errors
/// Returns a `validation::...` error if the segment is empty, dot-relative, or contains unsafe characters.
pub fn validate_repo_segment(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || matches!(trimmed, "." | "..")
        || !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
    {
        return Err(github_err(
            ERR_VALIDATION,
            format!("Invalid GitHub {label} name."),
        ));
    }
    Ok(trimmed.to_owned())
}

/// Builds a deterministic account identifier scoped by credential source, host, and login.
pub fn make_account_id(host: &str, login: &str, source: GitHubAccountSource) -> String {
    format!(
        "{}:{}:{}",
        source.as_str(),
        host.trim().to_ascii_lowercase(),
        login.trim().to_ascii_lowercase()
    )
}

/// Builds a normalized repository identifier `{host}/{owner}/{repo}`.
pub fn make_repo_id(host: &str, owner: &str, repo: &str) -> String {
    format!(
        "{}/{}/{}",
        host.trim().to_ascii_lowercase(),
        owner.trim().to_ascii_lowercase(),
        repo.trim().to_ascii_lowercase()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_structured_errors_and_validates_hosts() {
        assert_eq!(
            github_err(ERR_SSO_REQUIRED, "https://github.com/sso | Authorize"),
            "sso_required::https://github.com/sso | Authorize"
        );
        assert_eq!(normalize_host("https://GitHub.com/").unwrap(), "github.com");
        assert_eq!(
            normalize_host("https://GitHub.com:443/").unwrap(),
            "github.com"
        );
        assert_eq!(normalize_host("github.com:443").unwrap(), "github.com");
        assert_eq!(
            normalize_host("git.corp.internal").unwrap(),
            "git.corp.internal"
        );
        assert_eq!(
            normalize_host("git.corp.internal:8443").unwrap(),
            "git.corp.internal:8443"
        );
        assert_eq!(
            normalize_host("git.corp.internal:443").unwrap(),
            "git.corp.internal"
        );
        assert_eq!(split_host_and_port("github.com"), ("github.com", None));
        assert_eq!(
            split_host_and_port("git.corp.internal:8443"),
            ("git.corp.internal", Some(8443))
        );
        assert!(normalize_host("").is_err());
        assert!(normalize_host("github.com/org").is_err());
        assert!(normalize_host("-bad-host").is_err());
        assert!(normalize_host("bad-host-").is_err());
        assert!(normalize_host(".github.com").is_err());
        assert!(normalize_host("github.com.").is_err());
        assert!(normalize_host("git..github.com").is_err());
        assert!(normalize_host("git.-bad.com").is_err());
        assert!(normalize_host("git.bad-.com").is_err());
        assert!(normalize_host("github.com:0").is_err());
        assert!(normalize_host("github.com:70000").is_err());
        assert!(normalize_host("github.com:abc").is_err());
        assert!(normalize_host("github.com:").is_err());
        assert!(normalize_host("github.com:443:443").is_err());
        // SSRF / loopback / unspecified / link-local rejection
        assert!(normalize_host("localhost").is_err());
        assert!(normalize_host("sub.localhost").is_err());
        assert!(normalize_host("127.0.0.1").is_err());
        assert!(normalize_host("127.0.0.1:8443").is_err());
        assert!(normalize_host("127.1").is_err());
        assert!(normalize_host("2130706433").is_err());
        assert!(normalize_host("0.0.0.0").is_err());
        assert!(normalize_host("169.254.169.254").is_err());
        assert!(normalize_host("::1").is_err());
        assert!(normalize_host("[::1]").is_err());
        assert!(normalize_host("[::1]:8443").is_err());
        assert!(normalize_host("::").is_err());
        assert!(normalize_host("[::]").is_err());
        assert!(normalize_host("fe80::1").is_err());
        assert!(normalize_host("[fe80::1]").is_err());
        assert!(normalize_host("[::ffff:127.0.0.1]").is_err());
        assert!(normalize_host("[::ffff:169.254.169.254]").is_err());
        assert_eq!(
            validate_repo_segment("NodalStudio", "repo").unwrap(),
            "NodalStudio"
        );
        assert!(validate_repo_segment("../evil", "repo").is_err());
        assert!(validate_repo_segment("..", "owner").is_err());
    }

    #[test]
    fn serializes_ipc_types_in_camel_case() {
        let summary = GitHubAccountSummary {
            id: make_account_id("github.com", "octocat", GitHubAccountSource::GhCli),
            host: "github.com".into(),
            login: "octocat".into(),
            source: GitHubAccountSource::GhCli,
            scopes: vec!["repo".into()],
            avatar_url: Some("https://avatars.example/1".into()),
            updated_at: "2026-12-06T00:00:00Z".into(),
        };
        let json = serde_json::to_value(&summary).unwrap();
        assert_eq!(json["source"], "ghCli");
        assert_eq!(json["avatarUrl"], "https://avatars.example/1");
        assert_eq!(json["updatedAt"], "2026-12-06T00:00:00Z");
        assert_eq!(summary.id, "ghCli:github.com:octocat");

        assert_eq!(github_err(ERR_CACHE_MISS, "miss"), "cache_miss::miss");
        let snapshot = GitHubTaskStatusSnapshot {
            kind: GitHubTaskKind::Pr,
            number: 42,
            title: "Sync PR".into(),
            state: "open".into(),
            is_draft: true,
            assignees: vec!["octocat".into()],
            requested_reviewers: vec!["alice".into()],
            check_state: Some("pending".into()),
            checks: vec![GitHubCheckItem {
                run_id: None,
                status_id: None,
                name: "ci".into(),
                status: "in_progress".into(),
                conclusion: None,
                details_url: Some("https://github.com/org/repo/runs/1".into()),
            }],
            checks_error: None,
            checks_synced_at: None,
            checks_verified: None,
            head_sha: Some("deadbeef".into()),
            merge_commit_sha: None,
            base_branch: None,
            merge_confirmed: false,
            updated_at: "2026-12-06T00:01:00Z".into(),
            fetched_at: "2026-12-06T00:02:00Z".into(),
            from_cache: true,
            rate_limit_remaining: Some(4998),
            rate_limit_reset_at: Some("2026-12-06T01:00:00Z".into()),
        };
        let snap_json = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(snap_json["kind"], "pr");
        assert_eq!(snap_json["isDraft"], true);
        assert_eq!(
            snap_json["requestedReviewers"],
            serde_json::json!(["alice"])
        );
        assert_eq!(snap_json["checkState"], "pending");
        assert_eq!(snap_json["headSha"], "deadbeef");
        assert_eq!(snap_json["updatedAt"], "2026-12-06T00:01:00Z");
        assert_eq!(snap_json["fetchedAt"], "2026-12-06T00:02:00Z");
        assert_eq!(snap_json["fromCache"], true);
        assert_eq!(snap_json["rateLimitRemaining"], 4998);
        assert_eq!(snap_json["rateLimitResetAt"], "2026-12-06T01:00:00Z");
    }
}
