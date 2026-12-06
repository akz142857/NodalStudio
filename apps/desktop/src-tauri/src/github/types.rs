//! Shared IPC types, validation helpers, and structured error formatting for GitHub integration.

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
    pub is_review_comment: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubCheckItem {
    pub name: String,
    pub status: String,
    pub conclusion: Option<String>,
    pub details_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitHubTaskDetail {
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
    pub device_code: String,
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

/// Normalizes and validates a GitHub hostname (e.g., `github.com` or `git.corp.example`).
///
/// # Errors
/// Returns a `validation::...` error if the hostname is empty or contains invalid characters.
pub fn normalize_host(raw: &str) -> Result<String, String> {
    let raw_trimmed = raw.trim();
    let trimmed = raw_trimmed
        .strip_prefix("https://")
        .or_else(|| raw_trimmed.strip_prefix("http://"))
        .unwrap_or(raw_trimmed)
        .trim_end_matches('/');
    if trimmed.is_empty()
        || trimmed.len() > 255
        || trimmed.starts_with('-')
        || trimmed.starts_with('.')
        || !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | ':'))
    {
        return Err(github_err(
            ERR_VALIDATION,
            "GitHub host must be a valid hostname such as github.com.",
        ));
    }
    Ok(trimmed.to_ascii_lowercase())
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
            normalize_host("git.corp.internal").unwrap(),
            "git.corp.internal"
        );
        assert!(normalize_host("").is_err());
        assert!(normalize_host("github.com/org").is_err());
        assert!(normalize_host("-bad-host").is_err());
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
    }
}
