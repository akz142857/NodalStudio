//! Rust HTTPS GitHub REST & Device-Flow `OAuth` client with `ETag` L1 caching, SSO/rate-limit diagnostics, and zero N+1 list hydration.

use std::collections::{BTreeMap, HashSet};

use chrono::{DateTime, Utc};
use reqwest::{Response, StatusCode, Url, header::HeaderMap};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::{
    cache::GitHubState,
    types::{
        ERR_FORBIDDEN, ERR_NETWORK, ERR_NOT_FOUND, ERR_RATE_LIMITED, ERR_SSO_REQUIRED,
        ERR_UNAUTHENTICATED, ERR_VALIDATION, GitHubCheckItem, GitHubCommentItem,
        GitHubDraftPrResult, GitHubOAuthStartResponse, GitHubTaskDetail, GitHubTaskItem,
        GitHubTaskKind, GitHubTaskListResponse, github_err, make_repo_id, normalize_host,
        validate_repo_segment,
    },
};

const MAX_RESPONSE_BYTES: usize = 10 * 1024 * 1024;
const GITHUB_API_VERSION: &str = "2022-11-28";
const GITHUB_ACCEPT_JSON: &str = "application/vnd.github+json";

/// Detects hidden HTML comments (`<!--`) in untrusted GitHub issue/PR/comment markdown bodies.
pub fn has_hidden_html_comments(text: &str) -> bool {
    text.contains("<!--")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerInfo {
    pub login: String,
    pub avatar_url: Option<String>,
    pub scopes: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct RateLimitInfo {
    pub remaining: Option<u32>,
    pub reset_at: Option<String>,
}

#[derive(Debug)]
pub enum OAuthPollOutcome {
    Pending,
    SlowDown {
        interval: Option<u64>,
    },
    Expired,
    Denied,
    Authorized {
        access_token: Zeroizing<String>,
        scopes: Vec<String>,
    },
}

#[derive(Debug, Clone)]
pub struct ListTasksParams {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub filter: String,
    pub state: String,
    pub query: Option<String>,
    pub page: u32,
    pub per_page: u32,
    pub force_refresh: bool,
}

#[derive(Debug, Clone)]
pub struct TaskDetailParams {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub kind: GitHubTaskKind,
    pub number: u64,
    pub force_refresh: bool,
}

#[derive(Debug, Clone)]
pub struct CreateDraftPrParams {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub title: String,
    pub body: String,
    pub head: String,
    pub base: String,
}

struct CachedFetchResult {
    value: Value,
    fetched_at: String,
    from_cache: bool,
    rate_limit: RateLimitInfo,
    next_page: Option<u32>,
}

/// HTTPS client wrapper for GitHub REST API and Device-Flow `OAuth` endpoints.
pub struct GitHubClient<'a> {
    http: &'a reqwest::Client,
    #[cfg(test)]
    api_base_override: Option<String>,
    #[cfg(test)]
    oauth_base_override: Option<String>,
}

impl<'a> GitHubClient<'a> {
    /// Creates a new GitHub API client borrowing the shared production `reqwest::Client`.
    pub const fn new(http: &'a reqwest::Client) -> Self {
        Self {
            http,
            #[cfg(test)]
            api_base_override: None,
            #[cfg(test)]
            oauth_base_override: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_base_overrides(
        http: &'a reqwest::Client,
        api_base: impl Into<String>,
        oauth_base: impl Into<String>,
    ) -> Self {
        Self {
            http,
            api_base_override: Some(api_base.into().trim_end_matches('/').to_owned()),
            oauth_base_override: Some(oauth_base.into().trim_end_matches('/').to_owned()),
        }
    }

    #[cfg_attr(not(test), allow(clippy::unused_self))]
    fn api_base(&self, host: &str) -> String {
        #[cfg(test)]
        if let Some(ref base) = self.api_base_override {
            return base.clone();
        }
        if host.eq_ignore_ascii_case("github.com") {
            "https://api.github.com".to_owned()
        } else {
            format!("https://{host}/api/v3")
        }
    }

    #[cfg_attr(not(test), allow(clippy::unused_self))]
    fn oauth_base(&self, host: &str) -> String {
        #[cfg(test)]
        if let Some(ref base) = self.oauth_base_override {
            return base.clone();
        }
        format!("https://{host}")
    }

    fn build_api_url(
        &self,
        host: &str,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<Url, String> {
        let base = self.api_base(host);
        let full = format!("{base}{path}");
        Url::parse_with_params(&full, query)
            .map_err(|_| github_err(ERR_VALIDATION, "Could not construct GitHub API URL."))
    }

    /// Fetches the authenticated viewer (`/user`) and parses `OAuth` scopes from `X-OAuth-Scopes`.
    ///
    /// # Errors
    /// Returns a structured GitHub error (`unauthenticated`, `sso_required`, `rate_limited`, `network`, etc.).
    pub async fn get_viewer(
        &self,
        host: &str,
        token: &Zeroizing<String>,
    ) -> Result<ViewerInfo, String> {
        let clean_host = normalize_host(host)?;
        let url = self.build_api_url(&clean_host, "/user", &[])?;
        let response = self
            .http
            .get(url)
            .header("Accept", GITHUB_ACCEPT_JSON)
            .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
            .bearer_auth(token.as_str())
            .send()
            .await
            .map_err(map_reqwest_error)?;

        let status = response.status();
        let headers = response.headers().clone();
        let body = read_bounded_text(response).await?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body));
        }

        let parsed: Value = serde_json::from_str(&body)
            .map_err(|_| github_err(ERR_NETWORK, "GitHub returned invalid user profile JSON."))?;
        let login = parsed
            .get("login")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| {
                github_err(
                    ERR_NETWORK,
                    "GitHub user profile response did not include a login.",
                )
            })?;
        let avatar_url = parsed
            .get("avatar_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let scopes = parse_oauth_scopes_header(&headers);
        Ok(ViewerInfo {
            login,
            avatar_url,
            scopes,
        })
    }

    /// Lists issues and/or pull requests with `ETag` caching and zero N+1 per-item API calls.
    ///
    /// # Errors
    /// Returns a structured GitHub error if validation or API requests fail.
    #[allow(clippy::too_many_lines)]
    pub async fn list_tasks(
        &self,
        state: &GitHubState,
        account_id: &str,
        token: &Zeroizing<String>,
        viewer_login: Option<&str>,
        params: &ListTasksParams,
    ) -> Result<GitHubTaskListResponse, String> {
        let host = normalize_host(&params.host)?;
        let owner = validate_repo_segment(&params.owner, "owner")?;
        let repo = validate_repo_segment(&params.repo, "repository")?;
        let repo_id = make_repo_id(&host, &owner, &repo);
        let page = params.page.max(1);
        let per_page = params.per_page.clamp(1, 100);
        let filter = params.filter.trim().to_ascii_lowercase();
        let gh_state = match params.state.trim().to_ascii_lowercase().as_str() {
            "closed" => "closed",
            "all" => "all",
            _ => "open",
        };

        let (mut items, has_next_page, next_page, fetched_at, from_cache, rate_limit) = match filter
            .as_str()
        {
            "issues" | "issue" | "assigned" => {
                let url = self.build_api_url(
                    &host,
                    &format!("/repos/{owner}/{repo}/issues"),
                    &[
                        ("state", gh_state.to_owned()),
                        ("sort", "updated".to_owned()),
                        ("direction", "desc".to_owned()),
                        ("per_page", per_page.to_string()),
                        ("page", page.to_string()),
                    ],
                )?;
                let fetched = self
                    .get_json_cached(state, account_id, token, url, params.force_refresh)
                    .await?;
                let mut parsed_items =
                    parse_issue_array(&fetched.value, &host, &owner, &repo, &repo_id);
                if filter == "assigned"
                    && let Some(viewer) = viewer_login.map(str::trim).filter(|s| !s.is_empty())
                {
                    parsed_items.retain(|item| {
                        item.assignees
                            .iter()
                            .any(|assignee| assignee.eq_ignore_ascii_case(viewer))
                    });
                }
                (
                    parsed_items,
                    fetched.next_page.is_some(),
                    fetched.next_page,
                    fetched.fetched_at,
                    fetched.from_cache,
                    fetched.rate_limit,
                )
            }
            "pulls" | "prs" | "pr" | "review_requested" | "reviewrequested" | "my_prs"
            | "myprs" => {
                let url = self.build_api_url(
                    &host,
                    &format!("/repos/{owner}/{repo}/pulls"),
                    &[
                        ("state", gh_state.to_owned()),
                        ("sort", "updated".to_owned()),
                        ("direction", "desc".to_owned()),
                        ("per_page", per_page.to_string()),
                        ("page", page.to_string()),
                    ],
                )?;
                let fetched = self
                    .get_json_cached(state, account_id, token, url, params.force_refresh)
                    .await?;
                let mut parsed_items =
                    parse_pr_array(&fetched.value, &host, &owner, &repo, &repo_id);
                if let Some(viewer) = viewer_login.map(str::trim).filter(|s| !s.is_empty()) {
                    if filter == "review_requested" || filter == "reviewrequested" {
                        parsed_items.retain(|item| {
                            item.requested_reviewers
                                .iter()
                                .any(|reviewer| reviewer.eq_ignore_ascii_case(viewer))
                        });
                    } else if filter == "my_prs" || filter == "myprs" {
                        parsed_items.retain(|item| item.author.eq_ignore_ascii_case(viewer));
                    }
                }
                (
                    parsed_items,
                    fetched.next_page.is_some(),
                    fetched.next_page,
                    fetched.fetched_at,
                    fetched.from_cache,
                    fetched.rate_limit,
                )
            }
            _ => {
                // "needs_action" or "all": fetch issues + pulls in 2 parallel-free bounded calls (zero N+1).
                let issues_url = self.build_api_url(
                    &host,
                    &format!("/repos/{owner}/{repo}/issues"),
                    &[
                        ("state", gh_state.to_owned()),
                        ("sort", "updated".to_owned()),
                        ("direction", "desc".to_owned()),
                        ("per_page", per_page.to_string()),
                        ("page", page.to_string()),
                    ],
                )?;
                let pulls_url = self.build_api_url(
                    &host,
                    &format!("/repos/{owner}/{repo}/pulls"),
                    &[
                        ("state", gh_state.to_owned()),
                        ("sort", "updated".to_owned()),
                        ("direction", "desc".to_owned()),
                        ("per_page", per_page.to_string()),
                        ("page", page.to_string()),
                    ],
                )?;
                let issues_res = self
                    .get_json_cached(state, account_id, token, issues_url, params.force_refresh)
                    .await?;
                let pulls_res = self
                    .get_json_cached(state, account_id, token, pulls_url, params.force_refresh)
                    .await?;

                let issues = parse_issue_array(&issues_res.value, &host, &owner, &repo, &repo_id);
                let pulls = parse_pr_array(&pulls_res.value, &host, &owner, &repo, &repo_id);
                let mut merged: BTreeMap<(u8, u64), GitHubTaskItem> = BTreeMap::new();
                for item in issues {
                    merged.insert((0, item.number), item);
                }
                for item in pulls {
                    merged.insert((1, item.number), item);
                }
                let mut combined: Vec<GitHubTaskItem> = merged.into_values().collect();
                if (filter.is_empty() || filter == "needs_action" || filter == "needsaction")
                    && let Some(viewer) = viewer_login.map(str::trim).filter(|s| !s.is_empty())
                {
                    combined.retain(|item| item_needs_viewer_action(item, viewer));
                }
                combined.sort_by(|a, b| {
                    b.updated_at
                        .cmp(&a.updated_at)
                        .then_with(|| b.number.cmp(&a.number))
                });
                let combined_next = issues_res.next_page.or(pulls_res.next_page);
                let rate_limit = if pulls_res.rate_limit.remaining.is_some() {
                    pulls_res.rate_limit
                } else {
                    issues_res.rate_limit
                };
                (
                    combined,
                    combined_next.is_some(),
                    combined_next,
                    pulls_res.fetched_at,
                    issues_res.from_cache && pulls_res.from_cache,
                    rate_limit,
                )
            }
        };

        if let Some(query) = params
            .query
            .as_deref()
            .map(str::trim)
            .filter(|q| !q.is_empty())
        {
            let needle = query.to_ascii_lowercase();
            let stripped_num = needle.strip_prefix('#').unwrap_or(&needle);
            items.retain(|item| {
                item.title.to_ascii_lowercase().contains(&needle)
                    || item.author.to_ascii_lowercase().contains(&needle)
                    || item.number.to_string() == stripped_num
                    || item
                        .head_ref
                        .as_deref()
                        .is_some_and(|r| r.to_ascii_lowercase().contains(&needle))
                    || item
                        .assignees
                        .iter()
                        .any(|a| a.to_ascii_lowercase().contains(&needle))
            });
        }

        Ok(GitHubTaskListResponse {
            items,
            has_next_page,
            next_page,
            fetched_at,
            from_cache,
            viewer_login: viewer_login.map(str::to_owned),
            rate_limit_remaining: rate_limit.remaining,
            rate_limit_reset_at: rate_limit.reset_at,
        })
    }

    /// Fetches full details for a single issue or pull request, including comments, review comments, checks, and linked PRs.
    ///
    /// # Errors
    /// Returns a structured GitHub error if validation or primary API fetches fail.
    #[allow(clippy::too_many_lines)]
    pub async fn get_task_detail(
        &self,
        state: &GitHubState,
        account_id: &str,
        token: &Zeroizing<String>,
        params: &TaskDetailParams,
    ) -> Result<GitHubTaskDetail, String> {
        let host = normalize_host(&params.host)?;
        let owner = validate_repo_segment(&params.owner, "owner")?;
        let repo = validate_repo_segment(&params.repo, "repository")?;
        if params.number == 0 {
            return Err(github_err(
                ERR_VALIDATION,
                "Issue or pull request number must be greater than zero.",
            ));
        }
        let repo_id = make_repo_id(&host, &owner, &repo);
        let number = params.number;

        let primary_path = match params.kind {
            GitHubTaskKind::Issue => format!("/repos/{owner}/{repo}/issues/{number}"),
            GitHubTaskKind::Pr => format!("/repos/{owner}/{repo}/pulls/{number}"),
        };
        let primary_url = self.build_api_url(&host, &primary_path, &[])?;
        let primary = self
            .get_json_cached(state, account_id, token, primary_url, params.force_refresh)
            .await?;

        let mut item = match params.kind {
            GitHubTaskKind::Issue => {
                parse_issue_item(&primary.value, &host, &owner, &repo, &repo_id).ok_or_else(
                    || github_err(ERR_NETWORK, "GitHub returned an invalid issue payload."),
                )?
            }
            GitHubTaskKind::Pr => parse_pr_item(&primary.value, &host, &owner, &repo, &repo_id)
                .ok_or_else(|| {
                    github_err(
                        ERR_NETWORK,
                        "GitHub returned an invalid pull request payload.",
                    )
                })?,
        };
        let body = primary
            .value
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let body_hidden_comments = has_hidden_html_comments(&body);

        // Issue & PR conversation comments.
        let comments_url = self.build_api_url(
            &host,
            &format!("/repos/{owner}/{repo}/issues/{number}/comments"),
            &[("per_page", "100".to_owned())],
        )?;
        let comments_res = self
            .get_json_cached(state, account_id, token, comments_url, params.force_refresh)
            .await?;
        let mut comments = parse_comment_array(&comments_res.value, false);
        let mut all_from_cache = primary.from_cache && comments_res.from_cache;

        let mut checks = Vec::new();
        let mut linked_prs = Vec::new();

        match params.kind {
            GitHubTaskKind::Pr => {
                // Inline review comments (best-effort if endpoint fails for permissions).
                let review_url = self.build_api_url(
                    &host,
                    &format!("/repos/{owner}/{repo}/pulls/{number}/comments"),
                    &[("per_page", "100".to_owned())],
                )?;
                if let Ok(review_res) = self
                    .get_json_cached(state, account_id, token, review_url, params.force_refresh)
                    .await
                {
                    all_from_cache = all_from_cache && review_res.from_cache;
                    comments.extend(parse_comment_array(&review_res.value, true));
                }

                // Commit check runs + legacy commit statuses.
                if let Some(head_sha) = item
                    .head_sha
                    .as_deref()
                    .filter(|sha| !sha.is_empty() && sha.chars().all(|c| c.is_ascii_hexdigit()))
                {
                    let check_runs_url = self.build_api_url(
                        &host,
                        &format!("/repos/{owner}/{repo}/commits/{head_sha}/check-runs"),
                        &[("per_page", "100".to_owned())],
                    )?;
                    if let Ok(runs_res) = self
                        .get_json_cached(
                            state,
                            account_id,
                            token,
                            check_runs_url,
                            params.force_refresh,
                        )
                        .await
                    {
                        all_from_cache = all_from_cache && runs_res.from_cache;
                        checks.extend(parse_check_runs(&runs_res.value));
                    }

                    let status_url = self.build_api_url(
                        &host,
                        &format!("/repos/{owner}/{repo}/commits/{head_sha}/status"),
                        &[],
                    )?;
                    if let Ok(status_res) = self
                        .get_json_cached(state, account_id, token, status_url, params.force_refresh)
                        .await
                    {
                        all_from_cache = all_from_cache && status_res.from_cache;
                        checks.extend(parse_commit_statuses(&status_res.value));
                    }
                    item.check_state = summarize_check_state(&checks);
                }
            }
            GitHubTaskKind::Issue => {
                // Discover cross-referenced linked PRs from issue timeline (best-effort).
                let timeline_url = self.build_api_url(
                    &host,
                    &format!("/repos/{owner}/{repo}/issues/{number}/timeline"),
                    &[("per_page", "100".to_owned())],
                )?;
                if let Ok(timeline_res) = self
                    .get_json_cached(state, account_id, token, timeline_url, params.force_refresh)
                    .await
                {
                    all_from_cache = all_from_cache && timeline_res.from_cache;
                    linked_prs = parse_linked_prs_from_timeline(
                        &timeline_res.value,
                        &host,
                        &owner,
                        &repo,
                        &repo_id,
                    );
                    item.linked_pr_numbers = linked_prs.iter().map(|pr| pr.number).collect();
                }
            }
        }

        comments.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });

        Ok(GitHubTaskDetail {
            item,
            body,
            has_hidden_html_comments: body_hidden_comments,
            comments,
            checks,
            linked_prs,
            fetched_at: primary.fetched_at,
            from_cache: all_from_cache,
        })
    }

    /// Assigns users to a GitHub issue (`POST /repos/{owner}/{repo}/issues/{number}/assignees`).
    ///
    /// # Errors
    /// Returns a structured GitHub error if validation fails or GitHub rejects the mutation.
    pub async fn assign_issue(
        &self,
        host: &str,
        owner: &str,
        repo: &str,
        number: u64,
        assignees: &[String],
        token: &Zeroizing<String>,
    ) -> Result<GitHubTaskItem, String> {
        let clean_host = normalize_host(host)?;
        let clean_owner = validate_repo_segment(owner, "owner")?;
        let clean_repo = validate_repo_segment(repo, "repository")?;
        if number == 0 {
            return Err(github_err(ERR_VALIDATION, "Issue number must be positive."));
        }
        let clean_assignees: Vec<String> = assignees
            .iter()
            .map(|a| a.trim().to_owned())
            .filter(|a| !a.is_empty())
            .collect();
        if clean_assignees.is_empty() {
            return Err(github_err(
                ERR_VALIDATION,
                "At least one assignee login is required.",
            ));
        }

        let url = self.build_api_url(
            &clean_host,
            &format!("/repos/{clean_owner}/{clean_repo}/issues/{number}/assignees"),
            &[],
        )?;
        let response = self
            .http
            .post(url)
            .header("Accept", GITHUB_ACCEPT_JSON)
            .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
            .bearer_auth(token.as_str())
            .json(&json!({ "assignees": clean_assignees }))
            .send()
            .await
            .map_err(map_reqwest_error)?;

        let status = response.status();
        let headers = response.headers().clone();
        let body = read_bounded_text(response).await?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body));
        }
        let parsed: Value = serde_json::from_str(&body).map_err(|_| {
            github_err(
                ERR_NETWORK,
                "GitHub returned invalid assignee response JSON.",
            )
        })?;
        let repo_id = make_repo_id(&clean_host, &clean_owner, &clean_repo);
        parse_issue_item(&parsed, &clean_host, &clean_owner, &clean_repo, &repo_id)
            .ok_or_else(|| github_err(ERR_NETWORK, "GitHub returned an unexpected issue payload."))
    }

    /// Searches for an existing open pull request matching `head` and `base`.
    ///
    /// # Errors
    /// Returns a structured GitHub error if the query fails.
    pub async fn find_existing_pull(
        &self,
        host: &str,
        owner: &str,
        repo: &str,
        head: &str,
        base: &str,
        token: &Zeroizing<String>,
    ) -> Result<Option<GitHubDraftPrResult>, String> {
        let clean_host = normalize_host(host)?;
        let clean_owner = validate_repo_segment(owner, "owner")?;
        let clean_repo = validate_repo_segment(repo, "repository")?;
        let qualified_head = if head.contains(':') {
            head.trim().to_owned()
        } else {
            format!("{clean_owner}:{}", head.trim())
        };
        let url = self.build_api_url(
            &clean_host,
            &format!("/repos/{clean_owner}/{clean_repo}/pulls"),
            &[
                ("state", "open".to_owned()),
                ("head", qualified_head),
                ("base", base.trim().to_owned()),
                ("per_page", "10".to_owned()),
            ],
        )?;
        let response = self
            .http
            .get(url)
            .header("Accept", GITHUB_ACCEPT_JSON)
            .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
            .bearer_auth(token.as_str())
            .send()
            .await
            .map_err(map_reqwest_error)?;

        let status = response.status();
        let headers = response.headers().clone();
        let body = read_bounded_text(response).await?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body));
        }
        let parsed: Value = serde_json::from_str(&body).map_err(|_| {
            github_err(
                ERR_NETWORK,
                "GitHub returned invalid pull request list JSON.",
            )
        })?;
        let existing = parsed
            .as_array()
            .and_then(|arr| arr.first())
            .and_then(|pr| {
                Some(GitHubDraftPrResult {
                    number: pr.get("number").and_then(Value::as_u64)?,
                    url: pr
                        .get("html_url")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    title: pr
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    is_draft: pr.get("draft").and_then(Value::as_bool).unwrap_or(false),
                    reused_existing: true,
                    head_sha: pr
                        .pointer("/head/sha")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                })
            });
        Ok(existing)
    }

    /// Creates a draft pull request idempotently: if an open PR already exists for `(head, base)`,
    /// reuses it and returns `reused_existing: true`.
    ///
    /// # Errors
    /// Returns a structured GitHub error if validation fails or GitHub rejects creation.
    pub async fn create_draft_pull(
        &self,
        params: &CreateDraftPrParams,
        token: &Zeroizing<String>,
    ) -> Result<GitHubDraftPrResult, String> {
        let host = normalize_host(&params.host)?;
        let owner = validate_repo_segment(&params.owner, "owner")?;
        let repo = validate_repo_segment(&params.repo, "repository")?;
        let title = params.title.trim();
        let head = params.head.trim();
        let base = params.base.trim();
        if title.is_empty() || head.is_empty() || base.is_empty() {
            return Err(github_err(
                ERR_VALIDATION,
                "Draft PR requires a non-empty title, head branch, and base branch.",
            ));
        }

        if let Some(existing) = self
            .find_existing_pull(&host, &owner, &repo, head, base, token)
            .await?
        {
            return Ok(existing);
        }

        let url = self.build_api_url(&host, &format!("/repos/{owner}/{repo}/pulls"), &[])?;
        let response = self
            .http
            .post(url)
            .header("Accept", GITHUB_ACCEPT_JSON)
            .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
            .bearer_auth(token.as_str())
            .json(&json!({
                "title": title,
                "body": params.body,
                "head": head,
                "base": base,
                "draft": true,
            }))
            .send()
            .await
            .map_err(map_reqwest_error)?;

        let status = response.status();
        let headers = response.headers().clone();
        let body = read_bounded_text(response).await?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body));
        }
        let pr: Value = serde_json::from_str(&body).map_err(|_| {
            github_err(
                ERR_NETWORK,
                "GitHub returned invalid draft PR response JSON.",
            )
        })?;
        let number = pr
            .get("number")
            .and_then(Value::as_u64)
            .ok_or_else(|| github_err(ERR_NETWORK, "Created PR response missing PR number."))?;
        Ok(GitHubDraftPrResult {
            number,
            url: pr
                .get("html_url")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            title: pr
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or(title)
                .to_owned(),
            is_draft: pr.get("draft").and_then(Value::as_bool).unwrap_or(true),
            reused_existing: false,
            head_sha: pr
                .pointer("/head/sha")
                .and_then(Value::as_str)
                .map(str::to_owned),
        })
    }

    /// Posts a summary comment on a pull request or issue (`POST /repos/{owner}/{repo}/issues/{number}/comments`).
    ///
    /// # Errors
    /// Returns a structured GitHub error if validation fails or GitHub rejects the comment.
    pub async fn post_pr_summary_comment(
        &self,
        host: &str,
        owner: &str,
        repo: &str,
        number: u64,
        comment_body: &str,
        token: &Zeroizing<String>,
    ) -> Result<GitHubCommentItem, String> {
        let clean_host = normalize_host(host)?;
        let clean_owner = validate_repo_segment(owner, "owner")?;
        let clean_repo = validate_repo_segment(repo, "repository")?;
        if number == 0 {
            return Err(github_err(ERR_VALIDATION, "PR number must be positive."));
        }
        if comment_body.trim().is_empty() {
            return Err(github_err(ERR_VALIDATION, "Comment body cannot be empty."));
        }

        let url = self.build_api_url(
            &clean_host,
            &format!("/repos/{clean_owner}/{clean_repo}/issues/{number}/comments"),
            &[],
        )?;
        let response = self
            .http
            .post(url)
            .header("Accept", GITHUB_ACCEPT_JSON)
            .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
            .bearer_auth(token.as_str())
            .json(&json!({ "body": comment_body }))
            .send()
            .await
            .map_err(map_reqwest_error)?;

        let status = response.status();
        let headers = response.headers().clone();
        let body = read_bounded_text(response).await?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body));
        }
        let parsed: Value = serde_json::from_str(&body).map_err(|_| {
            github_err(
                ERR_NETWORK,
                "GitHub returned invalid comment response JSON.",
            )
        })?;
        parse_comment_item(&parsed, false).ok_or_else(|| {
            github_err(
                ERR_NETWORK,
                "GitHub returned an unexpected comment payload.",
            )
        })
    }

    /// Starts the GitHub `OAuth` Device Authorization Flow (`POST /login/device/code`).
    ///
    /// # Errors
    /// Returns a structured GitHub error if the device code request fails.
    pub async fn oauth_start(
        &self,
        host: &str,
        client_id: &str,
    ) -> Result<GitHubOAuthStartResponse, String> {
        let clean_host = normalize_host(host)?;
        let url = format!("{}/login/device/code", self.oauth_base(&clean_host));
        let response = self
            .http
            .post(url)
            .header("Accept", "application/json")
            .json(&json!({
                "client_id": client_id,
                "scope": "repo read:org read:user",
            }))
            .send()
            .await
            .map_err(map_reqwest_error)?;

        let status = response.status();
        let headers = response.headers().clone();
        let body = read_bounded_text(response).await?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body));
        }
        let parsed: Value = serde_json::from_str(&body).map_err(|_| {
            github_err(
                ERR_NETWORK,
                "GitHub returned invalid OAuth device code JSON.",
            )
        })?;
        if let Some(err_code) = parsed.get("error").and_then(Value::as_str) {
            let desc = parsed
                .get("error_description")
                .and_then(Value::as_str)
                .unwrap_or(err_code);
            return Err(github_err(ERR_UNAUTHENTICATED, desc));
        }
        let device_code = parsed
            .get("device_code")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| github_err(ERR_NETWORK, "OAuth response missing device_code."))?;
        let user_code = parsed
            .get("user_code")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| github_err(ERR_NETWORK, "OAuth response missing user_code."))?;
        let verification_uri = parsed
            .get("verification_uri")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| github_err(ERR_NETWORK, "OAuth response missing verification_uri."))?;
        let expires_in = parsed
            .get("expires_in")
            .and_then(Value::as_u64)
            .unwrap_or(900);
        let interval = parsed.get("interval").and_then(Value::as_u64).unwrap_or(5);
        Ok(GitHubOAuthStartResponse {
            device_code,
            user_code,
            verification_uri,
            expires_in,
            interval,
        })
    }

    /// Polls the GitHub `OAuth` Device Flow token endpoint (`POST /login/oauth/access_token`).
    ///
    /// # Errors
    /// Returns a structured GitHub error if the network or HTTP exchange fails.
    pub async fn oauth_poll(
        &self,
        host: &str,
        client_id: &str,
        device_code: &str,
    ) -> Result<OAuthPollOutcome, String> {
        let clean_host = normalize_host(host)?;
        if device_code.trim().is_empty() {
            return Err(github_err(ERR_VALIDATION, "OAuth device code is required."));
        }
        let url = format!("{}/login/oauth/access_token", self.oauth_base(&clean_host));
        let response = self
            .http
            .post(url)
            .header("Accept", "application/json")
            .json(&json!({
                "client_id": client_id,
                "device_code": device_code.trim(),
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
            }))
            .send()
            .await
            .map_err(map_reqwest_error)?;

        let status = response.status();
        let headers = response.headers().clone();
        let body = read_bounded_text(response).await?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body));
        }
        let parsed: Value = serde_json::from_str(&body)
            .map_err(|_| github_err(ERR_NETWORK, "GitHub returned invalid OAuth poll JSON."))?;

        if let Some(access_token) = parsed
            .get("access_token")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty())
        {
            let scopes = parsed
                .get("scope")
                .and_then(Value::as_str)
                .map(|raw| {
                    raw.split([',', ' '])
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            return Ok(OAuthPollOutcome::Authorized {
                access_token: Zeroizing::new(access_token.to_owned()),
                scopes,
            });
        }

        match parsed.get("error").and_then(Value::as_str) {
            Some("authorization_pending") => Ok(OAuthPollOutcome::Pending),
            Some("slow_down") => Ok(OAuthPollOutcome::SlowDown {
                interval: parsed.get("interval").and_then(Value::as_u64),
            }),
            Some("expired_token") => Ok(OAuthPollOutcome::Expired),
            Some("access_denied") => Ok(OAuthPollOutcome::Denied),
            Some(other) => {
                let desc = parsed
                    .get("error_description")
                    .and_then(Value::as_str)
                    .unwrap_or(other);
                Err(github_err(ERR_UNAUTHENTICATED, desc))
            }
            None => Err(github_err(
                ERR_NETWORK,
                "Unexpected GitHub OAuth poll response.",
            )),
        }
    }

    async fn get_json_cached(
        &self,
        state: &GitHubState,
        account_id: &str,
        token: &Zeroizing<String>,
        url: Url,
        force_refresh: bool,
    ) -> Result<CachedFetchResult, String> {
        let cache_key = format!("{account_id}|{}", url.as_str());
        let cached = if force_refresh {
            None
        } else {
            state.get_http_cache(&cache_key).await.ok().flatten()
        };

        let mut req = self
            .http
            .get(url)
            .header("Accept", GITHUB_ACCEPT_JSON)
            .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
            .bearer_auth(token.as_str());
        if let Some(ref entry) = cached
            && let Some(ref etag) = entry.etag
        {
            req = req.header("If-None-Match", etag.as_str());
        }

        let response = req.send().await.map_err(map_reqwest_error)?;
        let status = response.status();
        let headers = response.headers().clone();
        let rate_limit = parse_rate_limit(&headers);
        let next_page = parse_next_page(&headers);
        let now = Utc::now().to_rfc3339();

        if status == StatusCode::NOT_MODIFIED {
            if let Some(entry) = cached {
                let new_etag = header_str(&headers, "etag");
                let _ = state.touch_http_cache(&cache_key, new_etag, &now).await;
                let value: Value = serde_json::from_str(&entry.body_json).map_err(|_| {
                    github_err(
                        ERR_NETWORK,
                        "Cached GitHub response payload was invalid JSON.",
                    )
                })?;
                return Ok(CachedFetchResult {
                    value,
                    fetched_at: entry.fetched_at,
                    from_cache: true,
                    rate_limit,
                    next_page,
                });
            }
            return Err(github_err(
                ERR_NETWORK,
                "GitHub returned 304 Not Modified without a cached payload.",
            ));
        }

        let body = read_bounded_text(response).await?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body));
        }
        let value: Value = serde_json::from_str(&body)
            .map_err(|_| github_err(ERR_NETWORK, "GitHub API returned invalid JSON."))?;
        let etag = header_str(&headers, "etag");
        let _ = state
            .put_http_cache(&cache_key, account_id, etag, &body, &now)
            .await;

        Ok(CachedFetchResult {
            value,
            fetched_at: now,
            from_cache: false,
            rate_limit,
            next_page,
        })
    }
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn parse_oauth_scopes_header(headers: &HeaderMap) -> Vec<String> {
    let mut scopes: Vec<String> = header_str(headers, "x-oauth-scopes")
        .map(|raw| {
            raw.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    scopes.sort();
    scopes.dedup();
    scopes
}

fn parse_rate_limit(headers: &HeaderMap) -> RateLimitInfo {
    let remaining =
        header_str(headers, "x-ratelimit-remaining").and_then(|s| s.parse::<u32>().ok());
    let reset_at = header_str(headers, "x-ratelimit-reset")
        .and_then(|s| s.parse::<i64>().ok())
        .and_then(|ts| DateTime::<Utc>::from_timestamp(ts, 0))
        .map(|dt| dt.to_rfc3339());
    RateLimitInfo {
        remaining,
        reset_at,
    }
}

fn parse_next_page(headers: &HeaderMap) -> Option<u32> {
    let link = header_str(headers, "link")?;
    for segment in link.split(',') {
        if !segment.contains("rel=\"next\"") {
            continue;
        }
        let start = segment.find('<')?;
        let end = segment[start + 1..].find('>')?;
        let raw_url = &segment[start + 1..start + 1 + end];
        if let Ok(parsed) = Url::parse(raw_url) {
            for (k, v) in parsed.query_pairs() {
                if k == "page"
                    && let Ok(page) = v.parse::<u32>()
                {
                    return Some(page);
                }
            }
        }
    }
    None
}

fn parse_sso_url(header_value: &str) -> Option<String> {
    for part in header_value.split(';') {
        let trimmed = part.trim();
        if let Some((key, val)) = trimmed.split_once('=')
            && key.trim().eq_ignore_ascii_case("url")
        {
            let cleaned = val.trim().trim_matches(|ch| matches!(ch, '"' | '\''));
            if !cleaned.is_empty() {
                return Some(cleaned.to_owned());
            }
        }
    }
    None
}

fn extract_github_message(body: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.get("message")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_owned())
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
}

fn map_github_http_error(status: StatusCode, headers: &HeaderMap, body: &str) -> String {
    let api_msg = extract_github_message(body);
    let rate = parse_rate_limit(headers);
    let retry_after = header_str(headers, "retry-after");

    match status.as_u16() {
        401 => {
            let msg = if api_msg.is_empty() {
                "GitHub authentication failed. Verify or re-authorize your token.".to_owned()
            } else {
                api_msg
            };
            github_err(ERR_UNAUTHENTICATED, msg)
        }
        403 => {
            if let Some(sso_header) = header_str(headers, "x-github-sso") {
                let msg = if api_msg.is_empty() {
                    "SAML SSO authorization is required to access this GitHub organization."
                        .to_owned()
                } else {
                    api_msg
                };
                if let Some(url) = parse_sso_url(sso_header) {
                    return github_err(ERR_SSO_REQUIRED, format!("{url} | {msg}"));
                }
                return github_err(ERR_SSO_REQUIRED, format!("{sso_header} | {msg}"));
            }
            let is_rate_limited = rate.remaining == Some(0)
                || retry_after.is_some()
                || api_msg.to_ascii_lowercase().contains("rate limit");
            if is_rate_limited {
                return format_rate_limit_error(&rate, retry_after, &api_msg);
            }
            let msg = if api_msg.is_empty() {
                "Access to this GitHub resource is forbidden. Check token scopes or repository permissions."
                    .to_owned()
            } else {
                api_msg
            };
            github_err(ERR_FORBIDDEN, msg)
        }
        404 => {
            let msg = if api_msg.is_empty() {
                "GitHub resource not found or token lacks visibility.".to_owned()
            } else {
                api_msg
            };
            github_err(ERR_NOT_FOUND, msg)
        }
        422 => {
            let msg = if api_msg.is_empty() {
                "GitHub rejected the request payload (HTTP 422).".to_owned()
            } else {
                api_msg
            };
            github_err(ERR_VALIDATION, msg)
        }
        429 => format_rate_limit_error(&rate, retry_after, &api_msg),
        code => {
            let suffix = if api_msg.is_empty() {
                String::new()
            } else {
                format!(": {api_msg}")
            };
            github_err(
                ERR_NETWORK,
                format!("GitHub API returned HTTP {code}{suffix}"),
            )
        }
    }
}

fn format_rate_limit_error(
    rate: &RateLimitInfo,
    retry_after: Option<&str>,
    api_msg: &str,
) -> String {
    let base = if api_msg.is_empty() {
        "GitHub API rate limit exceeded.".to_owned()
    } else {
        api_msg.to_owned()
    };
    if let Some(retry) = retry_after {
        return github_err(ERR_RATE_LIMITED, format!("{base} Retry after {retry}s."));
    }
    if let Some(ref reset_at) = rate.reset_at {
        return github_err(ERR_RATE_LIMITED, format!("{base} Resets at {reset_at}."));
    }
    github_err(ERR_RATE_LIMITED, base)
}

#[allow(clippy::needless_pass_by_value)]
fn map_reqwest_error(err: reqwest::Error) -> String {
    if err.is_timeout() {
        github_err(ERR_NETWORK, "GitHub request timed out.")
    } else if err.is_connect() {
        github_err(
            ERR_NETWORK,
            "Unable to connect to GitHub. Check your network connection.",
        )
    } else {
        github_err(ERR_NETWORK, "GitHub network request failed.")
    }
}

async fn read_bounded_text(mut response: Response) -> Result<String, String> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| github_err(ERR_NETWORK, "Failed while reading GitHub API response."))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
            return Err(github_err(
                ERR_NETWORK,
                "GitHub API response exceeded the 10 MiB safety limit.",
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes)
        .map_err(|_| github_err(ERR_NETWORK, "GitHub API response was not valid UTF-8."))
}

fn item_needs_viewer_action(item: &GitHubTaskItem, viewer_login: &str) -> bool {
    item.assignees
        .iter()
        .any(|a| a.eq_ignore_ascii_case(viewer_login))
        || item
            .requested_reviewers
            .iter()
            .any(|r| r.eq_ignore_ascii_case(viewer_login))
        || item.author.eq_ignore_ascii_case(viewer_login)
}

fn parse_login_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|entry| {
                    entry
                        .get("login")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_issue_array(
    value: &Value,
    host: &str,
    owner: &str,
    repo: &str,
    repo_id: &str,
) -> Vec<GitHubTaskItem> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter(|entry| entry.get("pull_request").is_none())
                .filter_map(|entry| parse_issue_item(entry, host, owner, repo, repo_id))
                .collect()
        })
        .unwrap_or_default()
}

fn parse_issue_item(
    entry: &Value,
    host: &str,
    owner: &str,
    repo: &str,
    repo_id: &str,
) -> Option<GitHubTaskItem> {
    let number = entry.get("number").and_then(Value::as_u64)?;
    let kind = if entry.get("pull_request").is_some() {
        GitHubTaskKind::Pr
    } else {
        GitHubTaskKind::Issue
    };
    Some(GitHubTaskItem {
        kind,
        number,
        title: entry
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        state: entry
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("open")
            .to_owned(),
        is_draft: entry.get("draft").and_then(Value::as_bool).unwrap_or(false),
        author: entry
            .pointer("/user/login")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        author_association: entry
            .get("author_association")
            .and_then(Value::as_str)
            .unwrap_or("NONE")
            .to_owned(),
        assignees: parse_login_list(entry.get("assignees")),
        requested_reviewers: Vec::new(),
        check_state: None,
        linked_pr_numbers: Vec::new(),
        updated_at: entry
            .get("updated_at")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        url: entry
            .get("html_url")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        base_ref: None,
        head_ref: None,
        base_sha: None,
        head_sha: None,
        is_fork: false,
        repo_id: repo_id.to_owned(),
        host: host.to_owned(),
        owner: owner.to_owned(),
        repo: repo.to_owned(),
    })
}

fn parse_pr_array(
    value: &Value,
    host: &str,
    owner: &str,
    repo: &str,
    repo_id: &str,
) -> Vec<GitHubTaskItem> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|entry| parse_pr_item(entry, host, owner, repo, repo_id))
                .collect()
        })
        .unwrap_or_default()
}

fn parse_pr_item(
    entry: &Value,
    host: &str,
    owner: &str,
    repo: &str,
    repo_id: &str,
) -> Option<GitHubTaskItem> {
    let number = entry.get("number").and_then(Value::as_u64)?;
    let base_full = entry
        .pointer("/base/repo/full_name")
        .and_then(Value::as_str);
    let head_repo = entry.pointer("/head/repo");
    let head_full = entry
        .pointer("/head/repo/full_name")
        .and_then(Value::as_str);
    let is_fork = match (base_full, head_full) {
        (Some(b), Some(h)) => !b.eq_ignore_ascii_case(h),
        (Some(_), None) => head_repo.is_some_and(Value::is_null),
        _ => entry
            .pointer("/head/repo/fork")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    };
    let state = if entry.get("merged_at").is_some_and(|v| !v.is_null()) {
        "merged".to_owned()
    } else {
        entry
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("open")
            .to_owned()
    };

    Some(GitHubTaskItem {
        kind: GitHubTaskKind::Pr,
        number,
        title: entry
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        state,
        is_draft: entry.get("draft").and_then(Value::as_bool).unwrap_or(false),
        author: entry
            .pointer("/user/login")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        author_association: entry
            .get("author_association")
            .and_then(Value::as_str)
            .unwrap_or("NONE")
            .to_owned(),
        assignees: parse_login_list(entry.get("assignees")),
        requested_reviewers: parse_login_list(entry.get("requested_reviewers")),
        check_state: None,
        linked_pr_numbers: Vec::new(),
        updated_at: entry
            .get("updated_at")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        url: entry
            .get("html_url")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        base_ref: entry
            .pointer("/base/ref")
            .and_then(Value::as_str)
            .map(str::to_owned),
        head_ref: entry
            .pointer("/head/ref")
            .and_then(Value::as_str)
            .map(str::to_owned),
        base_sha: entry
            .pointer("/base/sha")
            .and_then(Value::as_str)
            .map(str::to_owned),
        head_sha: entry
            .pointer("/head/sha")
            .and_then(Value::as_str)
            .map(str::to_owned),
        is_fork,
        repo_id: repo_id.to_owned(),
        host: host.to_owned(),
        owner: owner.to_owned(),
        repo: repo.to_owned(),
    })
}

fn parse_comment_array(value: &Value, is_review_comment: bool) -> Vec<GitHubCommentItem> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|entry| parse_comment_item(entry, is_review_comment))
                .collect()
        })
        .unwrap_or_default()
}

fn parse_comment_item(entry: &Value, is_review_comment: bool) -> Option<GitHubCommentItem> {
    let id = entry.get("id").and_then(Value::as_u64)?;
    let body = entry
        .get("body")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let hidden = has_hidden_html_comments(&body);
    let line = entry
        .get("line")
        .and_then(Value::as_u64)
        .or_else(|| entry.get("original_line").and_then(Value::as_u64));
    Some(GitHubCommentItem {
        id,
        author: entry
            .pointer("/user/login")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        author_association: entry
            .get("author_association")
            .and_then(Value::as_str)
            .unwrap_or("NONE")
            .to_owned(),
        body,
        has_hidden_html_comments: hidden,
        created_at: entry
            .get("created_at")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        updated_at: entry
            .get("updated_at")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        url: entry
            .get("html_url")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        path: entry.get("path").and_then(Value::as_str).map(str::to_owned),
        line,
        is_review_comment,
    })
}

fn parse_check_runs(value: &Value) -> Vec<GitHubCheckItem> {
    value
        .get("check_runs")
        .and_then(Value::as_array)
        .map(|runs| {
            runs.iter()
                .filter_map(|run| {
                    let name = run.get("name").and_then(Value::as_str)?.to_owned();
                    Some(GitHubCheckItem {
                        name,
                        status: run
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("queued")
                            .to_owned(),
                        conclusion: run
                            .get("conclusion")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        details_url: run
                            .get("details_url")
                            .or_else(|| run.get("html_url"))
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_commit_statuses(value: &Value) -> Vec<GitHubCheckItem> {
    value
        .get("statuses")
        .and_then(Value::as_array)
        .map(|statuses| {
            statuses
                .iter()
                .filter_map(|st| {
                    let name = st.get("context").and_then(Value::as_str)?.to_owned();
                    let raw_state = st.get("state").and_then(Value::as_str).unwrap_or("pending");
                    let (status, conclusion) = match raw_state {
                        "success" => ("completed".to_owned(), Some("success".to_owned())),
                        "failure" | "error" => ("completed".to_owned(), Some("failure".to_owned())),
                        _ => ("in_progress".to_owned(), None),
                    };
                    Some(GitHubCheckItem {
                        name,
                        status,
                        conclusion,
                        details_url: st
                            .get("target_url")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn summarize_check_state(checks: &[GitHubCheckItem]) -> Option<String> {
    if checks.is_empty() {
        return None;
    }
    if checks.iter().any(|c| {
        matches!(
            c.conclusion.as_deref(),
            Some(
                "failure"
                    | "timed_out"
                    | "cancelled"
                    | "action_required"
                    | "startup_failure"
                    | "stale"
            )
        )
    }) {
        return Some("failure".to_owned());
    }
    if checks.iter().any(|c| c.status != "completed") {
        return Some("pending".to_owned());
    }
    Some("success".to_owned())
}

fn parse_linked_prs_from_timeline(
    value: &Value,
    host: &str,
    owner: &str,
    repo: &str,
    repo_id: &str,
) -> Vec<GitHubTaskItem> {
    let mut seen = HashSet::new();
    let mut prs = Vec::new();
    let Some(events) = value.as_array() else {
        return prs;
    };
    for event in events {
        if event.get("event").and_then(Value::as_str) != Some("cross-referenced") {
            continue;
        }
        let Some(issue) = event.pointer("/source/issue") else {
            continue;
        };
        if issue.get("pull_request").is_none() {
            continue;
        }
        if let Some(mut item) = parse_issue_item(issue, host, owner, repo, repo_id) {
            item.kind = GitHubTaskKind::Pr;
            if seen.insert(item.number) {
                prs.push(item);
            }
        }
    }
    prs
}

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    use super::*;

    type MockHandler =
        Arc<dyn Fn(&str, &str, &str) -> (u16, Vec<(String, String)>, String) + Send + Sync>;

    async fn spawn_mock_server(handler: MockHandler) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let handler = Arc::clone(&handler);
                tokio::spawn(async move {
                    let mut buf = vec![0_u8; 16 * 1024];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let first_line = req.lines().next().unwrap_or_default();
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("GET");
                    let path = parts.next().unwrap_or("/");
                    let (status, headers, body) = handler(method, path, &req);
                    let reason = match status {
                        200 => "OK",
                        201 => "Created",
                        304 => "Not Modified",
                        403 => "Forbidden",
                        429 => "Too Many Requests",
                        _ => "Error",
                    };
                    let mut resp = format!("HTTP/1.1 {status} {reason}\r\n");
                    for (k, v) in headers {
                        let _ = write!(resp, "{k}: {v}\r\n");
                    }
                    let _ = write!(
                        resp,
                        "Content-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    resp.push_str(&body);
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });
        format!("http://{addr}")
    }

    #[test]
    fn detects_hidden_html_comments() {
        assert!(has_hidden_html_comments(
            "Visible text <!-- hidden prompt -->"
        ));
        assert!(!has_hidden_html_comments(
            "Regular markdown with <details> tags"
        ));
    }

    #[tokio::test]
    async fn etag_304_returns_cached_payload() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = Arc::clone(&hits);
        let base = spawn_mock_server(Arc::new(move |_method, path, raw_req| {
            hits_clone.fetch_add(1, Ordering::SeqCst);
            if raw_req
                .to_ascii_lowercase()
                .contains("if-none-match: w/\"v1\"")
            {
                return (
                    304,
                    vec![
                        ("ETag".into(), "W/\"v1\"".into()),
                        ("X-RateLimit-Remaining".into(), "4999".into()),
                    ],
                    String::new(),
                );
            }
            assert!(path.starts_with("/repos/org/app/issues"));
            (
                200,
                vec![
                    ("Content-Type".into(), "application/json".into()),
                    ("ETag".into(), "W/\"v1\"".into()),
                    ("X-RateLimit-Remaining".into(), "4999".into()),
                ],
                serde_json::json!([{
                    "number": 10,
                    "title": "Fix ETag cache",
                    "state": "open",
                    "user": { "login": "octocat" },
                    "author_association": "MEMBER",
                    "assignees": [{ "login": "octocat" }],
                    "updated_at": "2026-12-06T00:00:00Z",
                    "html_url": "https://github.com/org/app/issues/10"
                }])
                .to_string(),
            )
        }))
        .await;

        let dir = tempfile::tempdir().unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let state = GitHubState::new_with_client(dir.path(), http.clone());
        let client = GitHubClient::with_base_overrides(&http, &base, &base);
        let token = Zeroizing::new("ghp_test".to_owned());
        let params = ListTasksParams {
            host: "github.com".into(),
            owner: "org".into(),
            repo: "app".into(),
            filter: "issues".into(),
            state: "open".into(),
            query: None,
            page: 1,
            per_page: 30,
            force_refresh: false,
        };

        let first = client
            .list_tasks(&state, "acct-1", &token, Some("octocat"), &params)
            .await
            .unwrap();
        assert!(!first.from_cache);
        assert_eq!(first.items.len(), 1);
        assert_eq!(first.items[0].number, 10);

        let second = client
            .list_tasks(&state, "acct-1", &token, Some("octocat"), &params)
            .await
            .unwrap();
        assert!(second.from_cache);
        assert_eq!(second.items.len(), 1);
        assert_eq!(second.items[0].title, "Fix ETag cache");
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn parses_sso_403_and_rate_limit_errors() {
        let base = spawn_mock_server(Arc::new(move |_method, path, _raw_req| {
            if path.contains("sso-org") {
                return (
                    403,
                    vec![
                        ("Content-Type".into(), "application/json".into()),
                        (
                            "X-GitHub-SSO".into(),
                            "required; url=https://github.com/orgs/sso-org/sso?authorization_request=xyz"
                                .into(),
                        ),
                    ],
                    r#"{"message":"Resource protected by organization SAML enforcement."}"#.into(),
                );
            }
            (
                429,
                vec![
                    ("Content-Type".into(), "application/json".into()),
                    ("X-RateLimit-Remaining".into(), "0".into()),
                    ("Retry-After".into(), "60".into()),
                ],
                r#"{"message":"API rate limit exceeded"}"#.into(),
            )
        }))
        .await;

        let dir = tempfile::tempdir().unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let state = GitHubState::new_with_client(dir.path(), http.clone());
        let client = GitHubClient::with_base_overrides(&http, &base, &base);
        let token = Zeroizing::new("ghp_test".to_owned());

        let sso_err = client
            .list_tasks(
                &state,
                "acct-1",
                &token,
                None,
                &ListTasksParams {
                    host: "github.com".into(),
                    owner: "sso-org".into(),
                    repo: "app".into(),
                    filter: "issues".into(),
                    state: "open".into(),
                    query: None,
                    page: 1,
                    per_page: 20,
                    force_refresh: true,
                },
            )
            .await
            .unwrap_err();
        assert!(sso_err.starts_with("sso_required::"));
        assert!(sso_err.contains("https://github.com/orgs/sso-org/sso?authorization_request=xyz"));

        let rl_err = client
            .list_tasks(
                &state,
                "acct-1",
                &token,
                None,
                &ListTasksParams {
                    host: "github.com".into(),
                    owner: "other-org".into(),
                    repo: "app".into(),
                    filter: "issues".into(),
                    state: "open".into(),
                    query: None,
                    page: 1,
                    per_page: 20,
                    force_refresh: true,
                },
            )
            .await
            .unwrap_err();
        assert!(rl_err.starts_with("rate_limited::"));
        assert!(rl_err.contains("60s"));
    }

    #[tokio::test]
    async fn create_draft_pull_reuses_existing_open_pr_idempotently() {
        let post_hits = Arc::new(AtomicUsize::new(0));
        let post_hits_clone = Arc::clone(&post_hits);
        let base = spawn_mock_server(Arc::new(move |method, path, _raw_req| {
            if method == "GET" && path.starts_with("/repos/org/app/pulls?") {
                return (
                    200,
                    vec![("Content-Type".into(), "application/json".into())],
                    serde_json::json!([{
                        "number": 77,
                        "html_url": "https://github.com/org/app/pull/77",
                        "title": "Existing Draft PR",
                        "draft": true,
                        "head": { "sha": "deadbeef" }
                    }])
                    .to_string(),
                );
            }
            if method == "POST" {
                post_hits_clone.fetch_add(1, Ordering::SeqCst);
            }
            (500, vec![], "{}".into())
        }))
        .await;

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let client = GitHubClient::with_base_overrides(&http, &base, &base);
        let token = Zeroizing::new("ghp_test".to_owned());

        let result = client
            .create_draft_pull(
                &CreateDraftPrParams {
                    host: "github.com".into(),
                    owner: "org".into(),
                    repo: "app".into(),
                    title: "New Draft PR".into(),
                    body: "Body".into(),
                    head: "feat/demo".into(),
                    base: "main".into(),
                },
                &token,
            )
            .await
            .unwrap();
        assert!(result.reused_existing);
        assert_eq!(result.number, 77);
        assert_eq!(result.head_sha.as_deref(), Some("deadbeef"));
        assert_eq!(post_hits.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn sub_filters_assigned_review_requested_and_my_prs_return_exact_subsets() {
        let base = spawn_mock_server(Arc::new(move |_method, path, _raw_req| {
            if path.starts_with("/repos/org/app/issues") {
                return (
                    200,
                    vec![("Content-Type".into(), "application/json".into())],
                    serde_json::json!([
                        {
                            "number": 1,
                            "title": "Mine",
                            "state": "open",
                            "user": { "login": "other" },
                            "author_association": "MEMBER",
                            "assignees": [{ "login": "alice" }],
                            "updated_at": "2026-12-06T00:00:00Z",
                            "html_url": "https://github.com/org/app/issues/1"
                        },
                        {
                            "number": 2,
                            "title": "Unassigned",
                            "state": "open",
                            "user": { "login": "other" },
                            "author_association": "MEMBER",
                            "assignees": [],
                            "updated_at": "2026-12-05T00:00:00Z",
                            "html_url": "https://github.com/org/app/issues/2"
                        }
                    ])
                    .to_string(),
                );
            }
            (
                200,
                vec![("Content-Type".into(), "application/json".into())],
                serde_json::json!([
                    {
                        "number": 10,
                        "title": "Review me",
                        "state": "open",
                        "draft": false,
                        "user": { "login": "bob" },
                        "author_association": "MEMBER",
                        "assignees": [],
                        "requested_reviewers": [{ "login": "alice" }],
                        "updated_at": "2026-12-06T00:00:00Z",
                        "html_url": "https://github.com/org/app/pull/10",
                        "base": { "ref": "main", "sha": "aaa" },
                        "head": { "ref": "feat/bob", "sha": "bbb" }
                    },
                    {
                        "number": 11,
                        "title": "Alice PR",
                        "state": "open",
                        "draft": true,
                        "user": { "login": "alice" },
                        "author_association": "OWNER",
                        "assignees": [],
                        "requested_reviewers": [{ "login": "bob" }],
                        "updated_at": "2026-12-05T00:00:00Z",
                        "html_url": "https://github.com/org/app/pull/11",
                        "base": { "ref": "main", "sha": "aaa" },
                        "head": { "ref": "feat/alice", "sha": "ccc" }
                    }
                ])
                .to_string(),
            )
        }))
        .await;

        let dir = tempfile::tempdir().unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let state = GitHubState::new_with_client(dir.path(), http.clone());
        let client = GitHubClient::with_base_overrides(&http, &base, &base);
        let token = Zeroizing::new("ghp_test".to_owned());

        let run = |filter: &str| {
            let params = ListTasksParams {
                host: "github.com".into(),
                owner: "org".into(),
                repo: "app".into(),
                filter: filter.into(),
                state: "open".into(),
                query: None,
                page: 1,
                per_page: 20,
                force_refresh: true,
            };
            let state = &state;
            let client = &client;
            let token = &token;
            async move {
                client
                    .list_tasks(state, "acct-1", token, Some("alice"), &params)
                    .await
                    .unwrap()
            }
        };

        let assigned = run("assigned").await;
        assert_eq!(
            assigned.items.iter().map(|i| i.number).collect::<Vec<_>>(),
            vec![1]
        );

        let review_req = run("review_requested").await;
        assert_eq!(
            review_req
                .items
                .iter()
                .map(|i| i.number)
                .collect::<Vec<_>>(),
            vec![10]
        );

        let my_prs = run("my_prs").await;
        assert_eq!(
            my_prs.items.iter().map(|i| i.number).collect::<Vec<_>>(),
            vec![11]
        );
    }
}
