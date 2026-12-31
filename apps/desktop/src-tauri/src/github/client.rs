//! Rust HTTPS GitHub REST & Device-Flow `OAuth` client with `ETag` L1 caching, SSO/rate-limit diagnostics, and zero N+1 list hydration.

use std::{
    collections::{BTreeMap, HashSet},
    net::Ipv4Addr,
};

use chrono::{DateTime, Utc};
use reqwest::{Response, StatusCode, Url, header::HeaderMap};
use serde::Deserialize;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::{
    cache::GitHubState,
    types::{
        ERR_CACHE_MISS, ERR_FORBIDDEN, ERR_NETWORK, ERR_NOT_FOUND, ERR_RATE_LIMITED,
        ERR_SSO_REQUIRED, ERR_UNAUTHENTICATED, ERR_VALIDATION, GitHubCheckItem, GitHubCommentItem,
        GitHubDraftPrResult, GitHubTaskDetail, GitHubTaskItem, GitHubTaskKind,
        GitHubTaskListResponse, GitHubTaskStatusSnapshot, github_err, make_repo_id, normalize_host,
        split_host_and_port, validate_repo_segment,
    },
};

#[cfg(not(feature = "mac-app-store"))]
pub(crate) mod closeout;
#[path = "client/diagnostics.rs"]
pub(super) mod diagnostics;
pub(super) mod packaging;
pub(super) mod reviews;

const MAX_RESPONSE_BYTES: usize = 10 * 1024 * 1024;
const GITHUB_API_VERSION: &str = "2022-11-28";
const GITHUB_ACCEPT_JSON: &str = "application/vnd.github+json";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostPrCommentInput {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub number: u64,
    pub expected_base_sha: String,
    pub expected_head_sha: String,
    pub body: String,
    pub account_id: Option<String>,
}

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

/// The device code stays in the desktop process and never appears in IPC.
pub(super) struct DeviceAuthorization {
    pub device_code: Zeroizing<String>,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
    pub interval: u64,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheFetchMode {
    Normal,
    ForceRefresh,
    CacheOnly,
}

const fn resolve_cache_mode(cache_only: bool, force_refresh: bool) -> CacheFetchMode {
    if cache_only {
        CacheFetchMode::CacheOnly
    } else if force_refresh {
        CacheFetchMode::ForceRefresh
    } else {
        CacheFetchMode::Normal
    }
}

fn valid_head_sha(head_sha: Option<&str>) -> Option<&str> {
    head_sha.filter(|sha| !sha.is_empty() && sha.chars().all(|c| c.is_ascii_hexdigit()))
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
    pub cache_only: bool,
}

#[derive(Debug, Clone)]
pub struct TaskDetailParams {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub kind: GitHubTaskKind,
    pub number: u64,
    pub force_refresh: bool,
    pub cache_only: bool,
}

#[derive(Debug, Clone)]
pub struct TaskStatusParams {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub kind: GitHubTaskKind,
    pub number: u64,
    pub known_head_sha: Option<String>,
    pub include_checks: bool,
    pub force_refresh: bool,
    pub cache_only: bool,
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

struct PrChecks {
    items: Vec<GitHubCheckItem>,
    from_cache: bool,
    error: Option<String>,
}

impl PrChecks {
    fn from_sources(
        runs_res: Result<(Value, bool), String>,
        status_res: Result<(Value, bool), String>,
    ) -> Self {
        let mut checks = Self {
            items: Vec::new(),
            from_cache: runs_res.as_ref().is_ok_and(|(_, cached)| *cached)
                && status_res.as_ref().is_ok_and(|(_, cached)| *cached),
            error: runs_res
                .as_ref()
                .err()
                .or_else(|| status_res.as_ref().err())
                .cloned(),
        };
        if let Ok((runs, _)) = runs_res {
            checks.items.extend(parse_check_runs(&runs));
        }
        if let Ok((status, _)) = status_res {
            checks.items.extend(parse_commit_statuses(&status));
        }
        checks
    }

    fn summary(&self) -> Option<String> {
        if self.error.is_some() {
            Some("unknown".into())
        } else {
            summarize_check_state(&self.items)
        }
    }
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
            return Err(map_github_http_error(status, &headers, &body, &clean_host));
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
        let viewer = viewer_login.map(str::trim).filter(|s| !s.is_empty());
        let is_needs_action =
            filter.is_empty() || filter == "needs_action" || filter == "needsaction";
        let is_viewer_scoped = is_needs_action
            || matches!(
                filter.as_str(),
                "assigned" | "review_requested" | "reviewrequested" | "my_prs" | "myprs"
            );
        if is_viewer_scoped && viewer.is_none() {
            return Ok(GitHubTaskListResponse {
                items: Vec::new(),
                has_next_page: false,
                next_page: None,
                fetched_at: Utc::now().to_rfc3339(),
                from_cache: false,
                viewer_login: None,
                rate_limit_remaining: None,
                rate_limit_reset_at: None,
            });
        }

        let trimmed_query = params
            .query
            .as_deref()
            .map(str::trim)
            .filter(|q| !q.is_empty());
        let cache_mode = resolve_cache_mode(params.cache_only, params.force_refresh);

        let (items, has_next_page, next_page, fetched_at, from_cache, rate_limit) =
            if let Some(raw_query) = trimmed_query {
                let search_q =
                    build_github_search_query(&owner, &repo, &filter, gh_state, viewer, raw_query);
                let url = self.build_api_url(
                    &host,
                    "/search/issues",
                    &[
                        ("q", search_q),
                        ("sort", "updated".to_owned()),
                        ("order", "desc".to_owned()),
                        ("per_page", per_page.to_string()),
                        ("page", page.to_string()),
                    ],
                )?;
                let fetched = self
                    .get_json_cached(state, account_id, token, &host, url, cache_mode)
                    .await?;
                let mut parsed_items =
                    parse_search_items(&fetched.value, &host, &owner, &repo, &repo_id);
                if let Some(v) = viewer {
                    if is_needs_action {
                        parsed_items.retain(|item| {
                            // Exclude viewer-authored issues assigned exclusively to others.
                            item.kind != GitHubTaskKind::Issue
                                || !item.author.eq_ignore_ascii_case(v)
                                || item.assignees.is_empty()
                                || item.assignees.iter().any(|a| a.eq_ignore_ascii_case(v))
                        });
                        parsed_items.sort_by(|a, b| {
                            needs_action_priority(a, v)
                                .cmp(&needs_action_priority(b, v))
                                .then_with(|| b.updated_at.cmp(&a.updated_at))
                                .then_with(|| b.number.cmp(&a.number))
                        });
                    } else if filter == "assigned" {
                        parsed_items.retain(|item| {
                            item.assignees.iter().any(|a| a.eq_ignore_ascii_case(v))
                        });
                    } else if filter == "my_prs" || filter == "myprs" {
                        parsed_items.retain(|item| item.author.eq_ignore_ascii_case(v));
                    }
                }
                let total_count = fetched
                    .value
                    .get("total_count")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let effective_total = total_count.min(1000);
                let shown_so_far = u64::from(page).saturating_mul(u64::from(per_page));
                let computed_next = fetched.next_page.or_else(|| {
                    if shown_so_far < effective_total {
                        page.checked_add(1)
                    } else {
                        None
                    }
                });
                (
                    parsed_items,
                    computed_next.is_some(),
                    computed_next,
                    fetched.fetched_at,
                    fetched.from_cache,
                    fetched.rate_limit,
                )
            } else {
                match filter.as_str() {
                    "issues" | "issue" | "assigned" => {
                        let mut query_params = vec![
                            ("state", gh_state.to_owned()),
                            ("sort", "updated".to_owned()),
                            ("direction", "desc".to_owned()),
                            ("per_page", per_page.to_string()),
                            ("page", page.to_string()),
                        ];
                        if filter == "assigned"
                            && let Some(v) = viewer
                        {
                            query_params.push(("assignee", v.to_owned()));
                        }
                        let url = self.build_api_url(
                            &host,
                            &format!("/repos/{owner}/{repo}/issues"),
                            &query_params,
                        )?;
                        let fetched = self
                            .get_json_cached(state, account_id, token, &host, url, cache_mode)
                            .await?;
                        let mut parsed_items =
                            parse_issue_array(&fetched.value, &host, &owner, &repo, &repo_id);
                        if filter == "assigned"
                            && let Some(v) = viewer
                        {
                            parsed_items.retain(|item| {
                                item.assignees
                                    .iter()
                                    .any(|assignee| assignee.eq_ignore_ascii_case(v))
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
                            .get_json_cached(state, account_id, token, &host, url, cache_mode)
                            .await?;
                        let mut parsed_items =
                            parse_pr_array(&fetched.value, &host, &owner, &repo, &repo_id);
                        if let Some(v) = viewer {
                            if filter == "review_requested" || filter == "reviewrequested" {
                                parsed_items.retain(|item| {
                                    item.requested_reviewers
                                        .iter()
                                        .any(|reviewer| reviewer.eq_ignore_ascii_case(v))
                                });
                            } else if filter == "my_prs" || filter == "myprs" {
                                parsed_items.retain(|item| item.author.eq_ignore_ascii_case(v));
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
                        // "needs_action" or "all": fetch issues + pulls concurrently in 2 bounded calls (zero N+1).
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
                        let (issues_res, pulls_res) = tokio::try_join!(
                            self.get_json_cached(
                                state, account_id, token, &host, issues_url, cache_mode
                            ),
                            self.get_json_cached(
                                state, account_id, token, &host, pulls_url, cache_mode
                            ),
                        )?;

                        let issues =
                            parse_issue_array(&issues_res.value, &host, &owner, &repo, &repo_id);
                        let pulls =
                            parse_pr_array(&pulls_res.value, &host, &owner, &repo, &repo_id);
                        let mut merged: BTreeMap<(u8, u64), GitHubTaskItem> = BTreeMap::new();
                        for item in issues {
                            merged.insert((0, item.number), item);
                        }
                        for item in pulls {
                            merged.insert((1, item.number), item);
                        }
                        let mut combined: Vec<GitHubTaskItem> = merged.into_values().collect();
                        if is_needs_action && let Some(v) = viewer {
                            combined.retain(|item| item_needs_viewer_action(item, v));
                            combined.sort_by(|a, b| {
                                needs_action_priority(a, v)
                                    .cmp(&needs_action_priority(b, v))
                                    .then_with(|| b.updated_at.cmp(&a.updated_at))
                                    .then_with(|| b.number.cmp(&a.number))
                            });
                        } else {
                            combined.sort_by(|a, b| {
                                b.updated_at
                                    .cmp(&a.updated_at)
                                    .then_with(|| b.number.cmp(&a.number))
                            });
                        }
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
                }
            };

        Ok(GitHubTaskListResponse {
            items,
            has_next_page,
            next_page,
            fetched_at,
            from_cache,
            viewer_login: viewer.map(str::to_owned),
            rate_limit_remaining: rate_limit.remaining,
            rate_limit_reset_at: rate_limit.reset_at,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn fetch_pr_checks(
        &self,
        state: &GitHubState,
        account_id: &str,
        token: &Zeroizing<String>,
        host: &str,
        owner: &str,
        repo: &str,
        head_sha: &str,
        cache_mode: CacheFetchMode,
    ) -> PrChecks {
        let prefix = format!("/repos/{owner}/{repo}/commits/{head_sha}");
        let fetch = async |resource: &str, key: &str, mut query: Vec<(&str, String)>| {
            let path = format!("{prefix}/{resource}");
            let mut all_from_cache = true;
            let mut items = Vec::new();
            let mut page = 1;
            let mut expected = None;
            let mut seen_ids = HashSet::new();
            let mut seen_contexts = HashSet::new();
            loop {
                let url = self.build_api_url(host, &path, &query)?;
                let response = self
                    .get_json_cached(state, account_id, token, host, url, cache_mode)
                    .await?;
                all_from_cache &= response.from_cache;
                let mut value = response.value;
                if value
                    .get("sha")
                    .and_then(Value::as_str)
                    .is_some_and(|sha| sha != head_sha)
                    || value
                        .get("total_count")
                        .and_then(Value::as_u64)
                        .is_some_and(|total| {
                            expected.replace(total).is_some_and(|old| old != total)
                        })
                {
                    return Err(github_err(
                        ERR_NETWORK,
                        "CI changed while loading. Refresh the PR.",
                    ));
                }
                let entries = value
                    .get_mut(key)
                    .and_then(Value::as_array_mut)
                    .ok_or_else(|| {
                        github_err(ERR_NETWORK, "GitHub returned an invalid CI response.")
                    })?;
                // A rerun can move a row across pages without changing total_count.
                // Reject overlapping pages before folding jobs by name.
                if items.len() + entries.len() > 2000
                    || !entries.iter().all(|row| {
                        unique_check_row(row, key, head_sha, &mut seen_ids, &mut seen_contexts)
                    })
                {
                    return Err(github_err(
                        ERR_NETWORK,
                        "Incomplete CI results. Check the PR on GitHub.",
                    ));
                }
                items.append(entries);
                let Some(next) = response.next_page else {
                    break;
                };
                if next != page + 1 || next > 20 {
                    return Err(github_err(
                        ERR_NETWORK,
                        "GitHub returned invalid CI pagination.",
                    ));
                }
                page = next;
                query.retain(|(key, _)| *key != "page");
                query.push(("page", page.to_string()));
            }
            if expected.is_some_and(|total| total != items.len() as u64) {
                return Err(github_err(
                    ERR_NETWORK,
                    "Incomplete CI pagination. Refresh the PR.",
                ));
            }
            let payload = Value::Object(serde_json::Map::from_iter([(
                key.to_owned(),
                Value::Array(items),
            )]));
            Ok::<_, String>((payload, all_from_cache))
        };
        let (runs_res, status_res) = tokio::join!(
            fetch(
                "check-runs",
                "check_runs",
                vec![("per_page", "100".to_owned())]
            ),
            fetch("status", "statuses", vec![]),
        );
        PrChecks::from_sources(runs_res, status_res)
    }

    #[allow(clippy::too_many_arguments)]
    async fn fetch_pr_detail(
        &self,
        state: &GitHubState,
        account_id: &str,
        token: &Zeroizing<String>,
        host: &str,
        owner: &str,
        repo: &str,
        repo_id: &str,
        number: u64,
        cache_mode: CacheFetchMode,
    ) -> Result<GitHubTaskDetail, String> {
        let primary_url =
            self.build_api_url(host, &format!("/repos/{owner}/{repo}/pulls/{number}"), &[])?;
        let comments_url = self.build_api_url(
            host,
            &format!("/repos/{owner}/{repo}/issues/{number}/comments"),
            &[("per_page", "100".to_owned())],
        )?;
        let review_url = self.build_api_url(
            host,
            &format!("/repos/{owner}/{repo}/pulls/{number}/comments"),
            &[("per_page", "100".to_owned())],
        )?;

        // Stage 1: fetch PR primary payload, conversation comments, and inline review comments concurrently.
        let (primary_res, comments_res, review_res) = tokio::join!(
            self.get_json_cached(state, account_id, token, host, primary_url, cache_mode),
            self.get_json_cached(state, account_id, token, host, comments_url, cache_mode),
            self.get_json_cached(state, account_id, token, host, review_url, cache_mode),
        );
        let primary = primary_res?;
        let comments_fetched = comments_res?;

        let mut item =
            parse_pr_item(&primary.value, host, owner, repo, repo_id).ok_or_else(|| {
                github_err(
                    ERR_NETWORK,
                    "GitHub returned an invalid pull request payload.",
                )
            })?;
        let body = primary
            .value
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let body_hidden_comments = has_hidden_html_comments(&body);

        let mut comments = parse_comment_array(&comments_fetched.value, false);
        let mut all_from_cache = primary.from_cache && comments_fetched.from_cache;
        if let Ok(review_fetched) = review_res {
            all_from_cache = all_from_cache && review_fetched.from_cache;
            comments.extend(parse_comment_array(&review_fetched.value, true));
        } else {
            all_from_cache = false;
        }

        // Stage 2: fetch check runs + legacy commit statuses concurrently for valid head SHA.
        let mut checks = Vec::new();
        if let Some(head_sha) = valid_head_sha(item.head_sha.as_deref()) {
            let fetched_checks = self
                .fetch_pr_checks(
                    state, account_id, token, host, owner, repo, head_sha, cache_mode,
                )
                .await;
            all_from_cache = all_from_cache && fetched_checks.from_cache;
            item.check_state = fetched_checks.summary();
            checks = fetched_checks.items;
        }

        comments.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });

        Ok(GitHubTaskDetail {
            account_id: account_id.to_owned(),
            item,
            body,
            has_hidden_html_comments: body_hidden_comments,
            comments,
            checks,
            linked_prs: Vec::new(),
            fetched_at: primary.fetched_at,
            from_cache: all_from_cache,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn fetch_issue_detail(
        &self,
        state: &GitHubState,
        account_id: &str,
        token: &Zeroizing<String>,
        host: &str,
        owner: &str,
        repo: &str,
        repo_id: &str,
        number: u64,
        cache_mode: CacheFetchMode,
    ) -> Result<GitHubTaskDetail, String> {
        let primary_url =
            self.build_api_url(host, &format!("/repos/{owner}/{repo}/issues/{number}"), &[])?;
        let comments_url = self.build_api_url(
            host,
            &format!("/repos/{owner}/{repo}/issues/{number}/comments"),
            &[("per_page", "100".to_owned())],
        )?;
        let timeline_url = self.build_api_url(
            host,
            &format!("/repos/{owner}/{repo}/issues/{number}/timeline"),
            &[("per_page", "100".to_owned())],
        )?;

        let (primary_res, comments_res, timeline_res) = tokio::join!(
            self.get_json_cached(state, account_id, token, host, primary_url, cache_mode),
            self.get_json_cached(state, account_id, token, host, comments_url, cache_mode),
            self.get_json_cached(state, account_id, token, host, timeline_url, cache_mode),
        );
        let primary = primary_res?;
        let comments_fetched = comments_res?;

        let mut item = parse_issue_item(&primary.value, host, owner, repo, repo_id)
            .ok_or_else(|| github_err(ERR_NETWORK, "GitHub returned an invalid issue payload."))?;
        let body = primary
            .value
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let body_hidden_comments = has_hidden_html_comments(&body);

        let mut comments = parse_comment_array(&comments_fetched.value, false);
        let mut all_from_cache = primary.from_cache && comments_fetched.from_cache;
        let mut linked_prs = Vec::new();
        if let Ok(timeline_fetched) = timeline_res {
            all_from_cache = all_from_cache && timeline_fetched.from_cache;
            linked_prs =
                parse_linked_prs_from_timeline(&timeline_fetched.value, host, owner, repo, repo_id);
            item.linked_pr_numbers = linked_prs.iter().map(|pr| pr.number).collect();
        } else {
            all_from_cache = false;
        }

        comments.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });

        Ok(GitHubTaskDetail {
            account_id: account_id.to_owned(),
            item,
            body,
            has_hidden_html_comments: body_hidden_comments,
            comments,
            checks: Vec::new(),
            linked_prs,
            fetched_at: primary.fetched_at,
            from_cache: all_from_cache,
        })
    }

    /// Fetches full details for a single issue or pull request, including comments, review comments, checks, and linked PRs.
    ///
    /// # Errors
    /// Returns a structured GitHub error if validation or primary API fetches fail.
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
        let cache_mode = resolve_cache_mode(params.cache_only, params.force_refresh);

        match params.kind {
            GitHubTaskKind::Pr => {
                self.fetch_pr_detail(
                    state,
                    account_id,
                    token,
                    &host,
                    &owner,
                    &repo,
                    &repo_id,
                    params.number,
                    cache_mode,
                )
                .await
            }
            GitHubTaskKind::Issue => {
                self.fetch_issue_detail(
                    state,
                    account_id,
                    token,
                    &host,
                    &owner,
                    &repo,
                    &repo_id,
                    params.number,
                    cache_mode,
                )
                .await
            }
        }
    }

    /// Fetches a lightweight status snapshot for a single issue or pull request (primary item + optional PR checks).
    ///
    /// # Errors
    /// Returns a structured GitHub error if validation or primary API/cache lookup fails.
    pub async fn get_task_status(
        &self,
        state: &GitHubState,
        account_id: &str,
        token: &Zeroizing<String>,
        params: &TaskStatusParams,
    ) -> Result<GitHubTaskStatusSnapshot, String> {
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
        let cache_mode = resolve_cache_mode(params.cache_only, params.force_refresh);

        let primary_path = match params.kind {
            GitHubTaskKind::Issue => format!("/repos/{owner}/{repo}/issues/{number}"),
            GitHubTaskKind::Pr => format!("/repos/{owner}/{repo}/pulls/{number}"),
        };
        let primary_url = self.build_api_url(&host, &primary_path, &[])?;
        let primary = self
            .get_json_cached(state, account_id, token, &host, primary_url, cache_mode)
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

        let mut all_from_cache = primary.from_cache;
        let mut checks = Vec::new();
        let mut checks_error = None;
        let mut checks_synced_at = None;
        if params.kind == GitHubTaskKind::Pr
            && let Some(head_sha) = valid_head_sha(item.head_sha.as_deref())
            && (params.include_checks || params.known_head_sha.as_deref() != Some(head_sha))
        {
            let fetched = self
                .fetch_pr_checks(
                    state, account_id, token, &host, &owner, &repo, head_sha, cache_mode,
                )
                .await;
            all_from_cache = all_from_cache && fetched.from_cache;
            item.check_state = fetched.summary();
            checks_error = fetched.error;
            checks = fetched.items;
            if checks_error.is_none() && cache_mode != CacheFetchMode::CacheOnly {
                checks_synced_at = Some(Utc::now().to_rfc3339());
            }
        }

        let merged = item.kind == GitHubTaskKind::Pr && item.state == "merged";
        let merge_commit_sha = merged
            .then(|| {
                primary
                    .value
                    .get("merge_commit_sha")
                    .and_then(Value::as_str)
            })
            .flatten()
            .and_then(|sha| valid_head_sha(Some(sha)))
            .map(str::to_owned);
        let base_branch = merged
            .then(|| primary.value.pointer("/base/ref").and_then(Value::as_str))
            .flatten()
            .filter(|branch| !branch.is_empty())
            .map(str::to_owned);
        Ok(GitHubTaskStatusSnapshot {
            kind: item.kind,
            number: item.number,
            title: item.title,
            state: item.state,
            is_draft: item.is_draft,
            assignees: item.assignees,
            requested_reviewers: item.requested_reviewers,
            check_state: item.check_state,
            // CacheOnly never contacts GitHub. Normal mode either receives a
            // live response or revalidates EACH cached page with HTTP 304.
            checks_verified: (params.kind == GitHubTaskKind::Pr
                && (params.include_checks || !checks.is_empty() || checks_error.is_some()))
            .then_some(checks_synced_at.is_some()),
            checks,
            checks_error,
            checks_synced_at,
            head_sha: item.head_sha,
            merge_commit_sha,
            base_branch,
            merge_confirmed: merged && cache_mode != CacheFetchMode::CacheOnly,
            updated_at: item.updated_at,
            fetched_at: primary.fetched_at,
            from_cache: all_from_cache,
            rate_limit_remaining: primary.rate_limit.remaining,
            rate_limit_reset_at: primary.rate_limit.reset_at,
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
            return Err(map_github_http_error(status, &headers, &body, &clean_host));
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
            return Err(map_github_http_error(status, &headers, &body, &clean_host));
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
        let head_matches_base = if let Some((head_owner, head_branch)) = head.split_once(':') {
            let trimmed_branch = head_branch.trim();
            if head_owner.trim().is_empty() || trimmed_branch.is_empty() {
                return Err(github_err(
                    ERR_VALIDATION,
                    "Draft PR head branch reference is invalid.",
                ));
            }
            head_owner.trim().eq_ignore_ascii_case(&owner) && trimmed_branch == base
        } else {
            head == base
        };
        if head_matches_base {
            return Err(github_err(
                ERR_VALIDATION,
                "Head branch and base branch must be different to create a pull request.",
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
            // Another publisher can create this PR between the lookup and POST.
            if status == StatusCode::UNPROCESSABLE_ENTITY
                && let Ok(Some(existing)) = self
                    .find_existing_pull(&host, &owner, &repo, head, base, token)
                    .await
            {
                return Ok(existing);
            }
            return Err(map_github_http_error(status, &headers, &body, &host));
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

    /// Re-read both commits on the same account without consulting the detail cache.
    /// GitHub issue comments have no atomic compare-and-post operation.
    ///
    /// # Errors
    /// Rejects missing or changed revisions, offline transitions and HTTP errors.
    pub async fn post_pr_summary_comment(
        &self,
        input: &PostPrCommentInput,
        token: &Zeroizing<String>,
        ensure_online: impl FnOnce() -> Result<(), String>,
    ) -> Result<GitHubCommentItem, String> {
        let clean_host = normalize_host(&input.host)?;
        let clean_owner = validate_repo_segment(&input.owner, "owner")?;
        let clean_repo = validate_repo_segment(&input.repo, "repository")?;
        let number = input.number;
        let comment_body = &input.body;
        if number == 0
            || comment_body.trim().is_empty()
            || valid_head_sha(Some(&input.expected_base_sha)).is_none()
            || valid_head_sha(Some(&input.expected_head_sha)).is_none()
        {
            return Err(github_err(
                ERR_VALIDATION,
                "A PR, both revisions and a comment are required.",
            ));
        }

        let pr_url = self.build_api_url(
            &clean_host,
            &format!("/repos/{clean_owner}/{clean_repo}/pulls/{number}"),
            &[],
        )?;
        let response = self
            .http
            .get(pr_url)
            .header("Accept", GITHUB_ACCEPT_JSON)
            .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
            .header("Cache-Control", "no-cache")
            .bearer_auth(token.as_str())
            .send()
            .await
            .map_err(map_reqwest_error)?;
        let status = response.status();
        let headers = response.headers().clone();
        let body = read_bounded_text(response).await?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body, &clean_host));
        }
        let pr: Value = serde_json::from_str(&body)
            .map_err(|_| github_err(ERR_NETWORK, "GitHub returned invalid PR response JSON."))?;
        let full_name = format!("{clean_owner}/{clean_repo}");
        if pr.get("number").and_then(Value::as_u64) != Some(number)
            || !pr
                .pointer("/base/repo/full_name")
                .and_then(Value::as_str)
                .is_some_and(|name| name.eq_ignore_ascii_case(&full_name))
            || pr.pointer("/base/sha").and_then(Value::as_str) != Some(&input.expected_base_sha)
            || pr.pointer("/head/sha").and_then(Value::as_str) != Some(&input.expected_head_sha)
        {
            return Err(github_err(
                "git_branch_head_changed",
                "The reviewed PR changed. Refresh and review again.",
            ));
        }

        ensure_online()?;
        let url = self.build_api_url(
            &clean_host,
            &format!("/repos/{clean_owner}/{clean_repo}/issues/{number}/comments"),
            &[],
        )?;
        let uncertain = || github_err("comment_unconfirmed", "Check the PR before posting again.");
        let response = self
            .http
            .post(url)
            .header("Accept", GITHUB_ACCEPT_JSON)
            .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
            .bearer_auth(token.as_str())
            .json(&json!({ "body": comment_body }))
            .send()
            .await
            .map_err(|_| uncertain())?;

        let status = response.status();
        if status.is_server_error() {
            return Err(uncertain());
        }
        let headers = response.headers().clone();
        let body = read_bounded_text(response).await.map_err(|_| uncertain())?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body, &clean_host));
        }
        let parsed: Value = serde_json::from_str(&body).map_err(|_| uncertain())?;
        parse_comment_item(&parsed, false).ok_or_else(uncertain)
    }

    /// Starts the GitHub `OAuth` Device Authorization Flow (`POST /login/device/code`).
    ///
    /// # Errors
    /// Returns a structured GitHub error if the device code request fails.
    pub(super) async fn oauth_start(
        &self,
        host: &str,
        client_id: &str,
    ) -> Result<DeviceAuthorization, String> {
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
            return Err(map_github_http_error(status, &headers, &body, &clean_host));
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
        let raw_verification_uri = parsed
            .get("verification_uri")
            .and_then(Value::as_str)
            .ok_or_else(|| github_err(ERR_NETWORK, "OAuth response missing verification_uri."))?;
        let verification_uri = validate_github_https_url(raw_verification_uri, &clean_host)
            .ok_or_else(|| {
                github_err(
                    ERR_NETWORK,
                    "GitHub OAuth response returned an invalid or untrusted verification_uri.",
                )
            })?;
        let expires_in = parsed
            .get("expires_in")
            .and_then(Value::as_u64)
            .unwrap_or(900);
        let interval = parsed.get("interval").and_then(Value::as_u64).unwrap_or(5);
        Ok(DeviceAuthorization {
            device_code: Zeroizing::new(device_code),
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
        let body = read_bounded_zeroizing_text(response).await?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body, &clean_host));
        }
        let parsed: OAuthPollRawResponse = serde_json::from_str(&body)
            .map_err(|_| github_err(ERR_NETWORK, "GitHub returned invalid OAuth poll JSON."))?;

        if let Some(raw_token) = parsed.access_token {
            let trimmed = raw_token.trim();
            if !trimmed.is_empty() {
                let access_token = if trimmed.len() == raw_token.len() {
                    raw_token
                } else {
                    Zeroizing::new(trimmed.to_owned())
                };
                let scopes = parsed
                    .scope
                    .as_deref()
                    .map(|raw| {
                        raw.split([',', ' '])
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                return Ok(OAuthPollOutcome::Authorized {
                    access_token,
                    scopes,
                });
            }
        }

        match parsed.error.as_deref() {
            Some("authorization_pending") => Ok(OAuthPollOutcome::Pending),
            Some("slow_down") => Ok(OAuthPollOutcome::SlowDown {
                interval: parsed.interval,
            }),
            Some("expired_token") => Ok(OAuthPollOutcome::Expired),
            Some("access_denied") => Ok(OAuthPollOutcome::Denied),
            Some(other) => {
                let desc = parsed.error_description.as_deref().unwrap_or(other);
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
        clean_host: &str,
        url: Url,
        mode: CacheFetchMode,
    ) -> Result<CachedFetchResult, String> {
        let cache_key = format!("{account_id}|{}", url.as_str());
        if mode == CacheFetchMode::CacheOnly {
            let entry = state
                .get_http_cache(&cache_key)
                .await
                .ok()
                .flatten()
                .ok_or_else(|| {
                    github_err(
                        ERR_CACHE_MISS,
                        "No cached GitHub response available locally.",
                    )
                })?;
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
                rate_limit: RateLimitInfo::default(),
                next_page: entry.next_page,
            });
        }

        let cached = match mode {
            CacheFetchMode::ForceRefresh => None,
            CacheFetchMode::Normal => state.get_http_cache(&cache_key).await.ok().flatten(),
            CacheFetchMode::CacheOnly => unreachable!(),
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
                let effective_next_page = next_page.or(entry.next_page);
                let _ = state
                    .touch_http_cache(&cache_key, new_etag, &now, next_page)
                    .await;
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
                    next_page: effective_next_page,
                });
            }
            return Err(github_err(
                ERR_NETWORK,
                "GitHub returned 304 Not Modified without a cached payload.",
            ));
        }

        let body = read_bounded_text(response).await?;
        if !status.is_success() {
            return Err(map_github_http_error(status, &headers, &body, clean_host));
        }
        let value: Value = serde_json::from_str(&body)
            .map_err(|_| github_err(ERR_NETWORK, "GitHub API returned invalid JSON."))?;
        let etag = header_str(&headers, "etag");
        let _ = state
            .put_http_cache(&cache_key, account_id, etag, &body, &now, next_page)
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

fn deserialize_opt_zeroizing_string<'de, D>(
    deserializer: D,
) -> Result<Option<Zeroizing<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<String>::deserialize(deserializer)?;
    Ok(opt.map(Zeroizing::new))
}

#[derive(Deserialize)]
struct OAuthPollRawResponse {
    #[serde(default, deserialize_with = "deserialize_opt_zeroizing_string")]
    access_token: Option<Zeroizing<String>>,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    error_description: Option<String>,
    #[serde(default)]
    interval: Option<u64>,
}

/// Validates that a GitHub-supplied URL (`verification_uri`, `X-GitHub-SSO` URL) is HTTPS,
/// contains no userinfo, control characters, or `|`, and belongs to `clean_host` or a subdomain thereof.
pub(crate) fn validate_github_https_url(raw: &str, clean_host: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) || trimmed.contains('|') {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let url_host = parsed.host_str()?;
    let (expected_host, expected_port) = split_host_and_port(clean_host);
    let url_host_lower = url_host.to_ascii_lowercase();
    let expected_host_lower = expected_host.to_ascii_lowercase();

    let host_matches = if expected_host_lower.starts_with('[')
        || expected_host_lower.parse::<Ipv4Addr>().is_ok()
    {
        url_host_lower == expected_host_lower
    } else {
        url_host_lower == expected_host_lower
            || url_host_lower.ends_with(&format!(".{expected_host_lower}"))
    };
    if !host_matches {
        return None;
    }
    let expected_effective_port = expected_port.unwrap_or(443);
    if parsed.port_or_known_default() != Some(expected_effective_port) {
        return None;
    }
    let normalized = parsed.to_string();
    if normalized.chars().any(char::is_control) || normalized.contains('|') {
        return None;
    }
    Some(normalized)
}

fn parse_sso_url(header_value: &str, clean_host: &str) -> Option<String> {
    for part in header_value.split(';') {
        let trimmed = part.trim();
        if let Some((key, val)) = trimmed.split_once('=')
            && key.trim().eq_ignore_ascii_case("url")
        {
            let cleaned = val.trim().trim_matches(|ch| matches!(ch, '"' | '\''));
            if let Some(valid_url) = validate_github_https_url(cleaned, clean_host) {
                return Some(valid_url);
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

fn map_github_http_error(
    status: StatusCode,
    headers: &HeaderMap,
    body: &str,
    clean_host: &str,
) -> String {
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
                if let Some(url) = parse_sso_url(sso_header, clean_host) {
                    return github_err(ERR_SSO_REQUIRED, format!("{url} | {msg}"));
                }
                return github_err(ERR_SSO_REQUIRED, msg);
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

async fn read_bounded_zeroizing_text(mut response: Response) -> Result<Zeroizing<String>, String> {
    let mut bytes = Zeroizing::new(Vec::new());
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
    let taken = std::mem::take(&mut *bytes);
    match String::from_utf8(taken) {
        Ok(text) => Ok(Zeroizing::new(text)),
        Err(err) => {
            let _zeroized = Zeroizing::new(err.into_bytes());
            Err(github_err(
                ERR_NETWORK,
                "GitHub API response was not valid UTF-8.",
            ))
        }
    }
}

fn sanitize_search_query(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let mut tokens = Vec::new();
    for token in cleaned.split_whitespace() {
        let lower = token.to_ascii_lowercase();
        if lower.starts_with("repo:")
            || lower.starts_with("-repo:")
            || lower.starts_with("org:")
            || lower.starts_with("-org:")
            || lower.starts_with("user:")
            || lower.starts_with("-user:")
        {
            continue;
        }
        tokens.push(token);
    }
    tokens.join(" ").chars().take(256).collect()
}

fn build_github_search_query(
    owner: &str,
    repo: &str,
    filter: &str,
    gh_state: &str,
    viewer: Option<&str>,
    raw_query: &str,
) -> String {
    let mut parts = vec![format!("repo:{owner}/{repo}")];
    match gh_state {
        "open" => parts.push("is:open".to_owned()),
        "closed" => parts.push("is:closed".to_owned()),
        _ => {}
    }
    match filter {
        "issues" | "issue" => parts.push("is:issue".to_owned()),
        "assigned" => {
            parts.push("is:issue".to_owned());
            if let Some(v) = viewer {
                parts.push(format!("assignee:{v}"));
            }
        }
        "pulls" | "prs" | "pr" => parts.push("is:pr".to_owned()),
        "review_requested" | "reviewrequested" => {
            parts.push("is:pr".to_owned());
            if let Some(v) = viewer {
                parts.push(format!("review-requested:{v}"));
            }
        }
        "my_prs" | "myprs" => {
            parts.push("is:pr".to_owned());
            if let Some(v) = viewer {
                parts.push(format!("author:{v}"));
            }
        }
        "" | "needs_action" | "needsaction" => {
            if let Some(v) = viewer {
                parts.push(format!("involves:{v}"));
            }
        }
        _ => {}
    }
    let sanitized = sanitize_search_query(raw_query);
    if !sanitized.is_empty() {
        parts.push(sanitized);
    }
    parts.join(" ")
}

fn parse_search_items(
    value: &Value,
    host: &str,
    owner: &str,
    repo: &str,
    repo_id: &str,
) -> Vec<GitHubTaskItem> {
    value
        .get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|entry| parse_issue_item(entry, host, owner, repo, repo_id))
                .collect()
        })
        .unwrap_or_default()
}

fn item_needs_viewer_action(item: &GitHubTaskItem, viewer_login: &str) -> bool {
    let is_assignee = item
        .assignees
        .iter()
        .any(|a| a.eq_ignore_ascii_case(viewer_login));
    let is_requested_reviewer = item
        .requested_reviewers
        .iter()
        .any(|r| r.eq_ignore_ascii_case(viewer_login));
    if is_assignee || is_requested_reviewer {
        return true;
    }
    if item.author.eq_ignore_ascii_case(viewer_login) {
        if item.kind == GitHubTaskKind::Issue && !item.assignees.is_empty() {
            return false;
        }
        return true;
    }
    false
}

fn needs_action_priority(item: &GitHubTaskItem, viewer_login: &str) -> u8 {
    let is_review_requested = item.kind == GitHubTaskKind::Pr
        && item
            .requested_reviewers
            .iter()
            .any(|r| r.eq_ignore_ascii_case(viewer_login));
    if is_review_requested {
        return 0;
    }
    let is_assigned = item
        .assignees
        .iter()
        .any(|a| a.eq_ignore_ascii_case(viewer_login));
    if is_assigned {
        return 1;
    }
    let is_failing_or_authored_pr = item.check_state.as_deref() == Some("failure")
        || (item.kind == GitHubTaskKind::Pr && item.author.eq_ignore_ascii_case(viewer_login));
    if is_failing_or_authored_pr {
        return 2;
    }
    3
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
    let state = if entry
        .pointer("/pull_request/merged_at")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
    {
        "merged".to_owned()
    } else {
        entry
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("open")
            .to_owned()
    };
    Some(GitHubTaskItem {
        kind,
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
    let current_line = entry.get("line").and_then(Value::as_u64);
    let original_line = entry.get("original_line").and_then(Value::as_u64);
    let line = current_line.or(original_line);
    let diff_hunk = if is_review_comment {
        entry
            .get("diff_hunk")
            .and_then(Value::as_str)
            .filter(|hunk| !hunk.is_empty() && hunk.len() <= 64 * 1024)
            .map(str::to_owned)
    } else {
        None
    };
    let original_start_line = entry.get("original_start_line").and_then(Value::as_u64);
    let start_line = if current_line.is_some() {
        entry.get("start_line").and_then(Value::as_u64)
    } else {
        original_start_line
    };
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
        start_line,
        original_line,
        original_start_line,
        side: entry.get("side").and_then(Value::as_str).map(str::to_owned),
        start_side: entry
            .get("start_side")
            .and_then(Value::as_str)
            .map(str::to_owned),
        diff_hunk,
        is_review_comment,
    })
}

fn sanitize_external_check_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(char::is_control) {
        return None;
    }
    let parsed = reqwest::Url::parse(trimmed).ok()?;
    match parsed.scheme() {
        "http" | "https" => Some(parsed.into()),
        _ => None,
    }
}

fn unique_check_row(
    row: &Value,
    key: &str,
    head: &str,
    ids: &mut HashSet<u64>,
    contexts: &mut HashSet<String>,
) -> bool {
    let status = key == "statuses";
    let Some(name) = row[if status { "context" } else { "name" }].as_str() else {
        return false;
    };
    !name.trim().is_empty()
        && row["head_sha"].as_str().is_none_or(|sha| sha == head)
        && row["id"].as_u64().is_none_or(|id| ids.insert(id))
        && (!status || contexts.insert(name.to_owned()))
}

fn parse_check_runs(value: &Value) -> Vec<GitHubCheckItem> {
    // A rerun supersedes its earlier attempt, but two workflows can both
    // have a job called "build". Keep their outcomes independent.
    type Job<'a> = (&'a str, Option<u64>, Option<u64>);
    type RankedCheck = ((u64, String, String), GitHubCheckItem);
    let Some(runs) = value.get("check_runs").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut latest_by_job: BTreeMap<Job<'_>, RankedCheck> = BTreeMap::new();
    for run in runs {
        let Some(name) = run.get("name").and_then(Value::as_str) else {
            continue;
        };
        let id = run.get("id").and_then(Value::as_u64).unwrap_or(0);
        let started_at = run
            .get("started_at")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let completed_at = run
            .get("completed_at")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let rank = (id, started_at.max(completed_at.clone()), completed_at);
        let item = GitHubCheckItem {
            run_id: (id != 0).then(|| id.to_string()),
            status_id: None,
            name: name.to_owned(),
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
                .and_then(sanitize_external_check_url),
        };
        let job = (
            name,
            run.pointer("/app/id").and_then(Value::as_u64),
            run.pointer("/check_suite/id").and_then(Value::as_u64),
        );
        match latest_by_job.get(&job) {
            Some((existing_rank, _)) if existing_rank >= &rank => {}
            _ => {
                latest_by_job.insert(job, (rank, item));
            }
        }
    }
    latest_by_job.into_values().map(|(_, item)| item).collect()
}

fn parse_commit_statuses(value: &Value) -> Vec<GitHubCheckItem> {
    let Some(statuses) = value.get("statuses").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for st in statuses {
        let Some(name) = st.get("context").and_then(Value::as_str) else {
            continue;
        };
        if !seen.insert(name.to_owned()) {
            continue;
        }
        let raw_state = st.get("state").and_then(Value::as_str).unwrap_or("pending");
        let (status, conclusion) = match raw_state {
            "success" => ("completed".to_owned(), Some("success".to_owned())),
            "failure" | "error" => ("completed".to_owned(), Some("failure".to_owned())),
            _ => ("in_progress".to_owned(), None),
        };
        out.push(GitHubCheckItem {
            run_id: None,
            status_id: st
                .get("id")
                .and_then(Value::as_u64)
                .map(|id| id.to_string()),
            name: name.to_owned(),
            status,
            conclusion,
            details_url: st
                .get("target_url")
                .and_then(Value::as_str)
                .and_then(sanitize_external_check_url),
        });
    }
    out
}

fn summarize_check_state(checks: &[GitHubCheckItem]) -> Option<String> {
    if checks.is_empty() {
        return None;
    }
    let any = |values: &[&str]| {
        checks
            .iter()
            .any(|c| c.conclusion.as_deref().is_some_and(|v| values.contains(&v)))
    };
    let state = if any(&[
        "failure",
        "error",
        "timed_out",
        "action_required",
        "startup_failure",
        "stale",
    ]) {
        "failure"
    } else if any(&["cancelled"]) {
        "cancelled"
    } else if checks.iter().any(|c| {
        matches!(
            c.status.as_str(),
            "queued" | "in_progress" | "pending" | "waiting" | "requested"
        )
    }) {
        "pending"
    } else if checks.iter().any(|c| {
        c.status != "completed"
            || !matches!(
                c.conclusion.as_deref(),
                Some("success" | "neutral" | "skipped")
            )
    }) {
        "unknown"
    } else if any(&["skipped"]) {
        "skipped"
    } else if any(&["neutral"]) {
        "neutral"
    } else {
        "success"
    };
    Some(state.to_owned())
}

fn issue_belongs_to_repo(issue: &Value, owner: &str, repo: &str) -> bool {
    let expected_full = format!("{owner}/{repo}");
    if let Some(full_name) = issue
        .pointer("/repository/full_name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return full_name.eq_ignore_ascii_case(&expected_full);
    }
    if let Some(repo_url) = issue
        .get("repository_url")
        .and_then(Value::as_str)
        .and_then(|u| Url::parse(u).ok())
        && let Some(segs) = repo_url.path_segments()
    {
        let parts: Vec<&str> = segs.filter(|s| !s.is_empty()).collect();
        if parts.len() >= 2 {
            let repo_seg = parts[parts.len() - 1];
            let owner_seg = parts[parts.len() - 2];
            return owner_seg.eq_ignore_ascii_case(owner) && repo_seg.eq_ignore_ascii_case(repo);
        }
    }
    if let Some(html_url) = issue
        .get("html_url")
        .and_then(Value::as_str)
        .and_then(|u| Url::parse(u).ok())
        && let Some(segs) = html_url.path_segments()
    {
        let parts: Vec<&str> = segs.filter(|s| !s.is_empty()).collect();
        if parts.len() >= 2 {
            return parts[0].eq_ignore_ascii_case(owner) && parts[1].eq_ignore_ascii_case(repo);
        }
    }
    if let Some(api_url) = issue
        .get("url")
        .and_then(Value::as_str)
        .and_then(|u| Url::parse(u).ok())
        && let Some(segs) = api_url.path_segments()
    {
        let parts: Vec<&str> = segs.filter(|s| !s.is_empty()).collect();
        if let Some(pos) = parts.iter().position(|p| p.eq_ignore_ascii_case("repos"))
            && parts.len() >= pos + 3
        {
            return parts[pos + 1].eq_ignore_ascii_case(owner)
                && parts[pos + 2].eq_ignore_ascii_case(repo);
        }
    }
    false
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
        if issue.get("pull_request").is_none() || !issue_belongs_to_repo(issue, owner, repo) {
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

    pub(super) async fn spawn_mock_server(handler: MockHandler) -> String {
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
    fn never_labels_skips_or_unknown_conclusions_successful() {
        for result in ["neutral", "skipped", "cancelled", "success", "new_result"] {
            let checks = parse_check_runs(&json!({"check_runs": [
                {"id":9, "name":"build", "status":"completed", "check_suite":{"id":1}, "conclusion":"success"},
                {"id":10, "name":"build", "status":"completed", "check_suite":{"id":2}, "conclusion":result},
            ]}));
            assert_eq!(checks.len(), 2);
            assert_eq!(
                summarize_check_state(&checks).as_deref(),
                Some(if result == "new_result" {
                    "unknown"
                } else {
                    result
                })
            );
        }
    }

    #[tokio::test]
    async fn task_status_reads_all_check_pages_and_reports_partial_ci_on_the_current_head() {
        const HEAD: &str = "0123456789abcdef0123456789abcdef01234567";
        let reject_status = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reject_status_flag = Arc::clone(&reject_status);
        let base = spawn_mock_server(Arc::new(move |_, path, _| {
            let (path, query) = path.split_once('?').unwrap_or((path, ""));
            let mut headers = Vec::new();
            let payload = if path == "/repos/org/app/pulls/9" {
                json!({"number": 9, "state": "closed", "merged_at": "2026-12-11T00:00:00Z",
                    "title": "Delivery", "head": {"sha": HEAD}, "base": {"ref": "main"}})
            } else if path == format!("/repos/org/app/commits/{HEAD}/status") {
                if reject_status_flag.load(std::sync::atomic::Ordering::Relaxed) {
                    return (403, vec![], json!({"message":"Status endpoint unavailable"}).to_string());
                }
                json!({"statuses": [{"context": "release", "state": "success"}]})
            } else if path == format!("/repos/org/app/commits/{HEAD}/check-runs") && query.contains("page=2") {
                json!({"check_runs": [{"id": 2, "name": "test", "status": "completed", "conclusion": "failure"}]})
            } else if path == format!("/repos/org/app/commits/{HEAD}/check-runs") {
                headers.push(("Link".to_owned(), format!("<https://api.github.com{path}?per_page=100&page=2>; rel=\"next\"")));
                json!({"check_runs": [{"id": 1, "name": "build", "status": "completed", "conclusion": "success"}]})
            } else {
                return (403, vec![], "{}".to_owned());
            };
            (200, headers, payload.to_string())
        })).await;
        let dir = tempfile::tempdir().unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let state = GitHubState::new_with_client(dir.path(), http.clone());
        let client = GitHubClient::with_base_overrides(&http, &base, &base);
        let token = Zeroizing::new("test".to_owned());
        let params = TaskStatusParams {
            host: "github.com".into(),
            owner: "org".into(),
            repo: "app".into(),
            kind: GitHubTaskKind::Pr,
            number: 9,
            known_head_sha: Some(HEAD.into()),
            include_checks: true,
            force_refresh: false,
            cache_only: false,
        };
        let complete = client
            .get_task_status(&state, "account", &token, &params)
            .await
            .unwrap();
        assert_eq!(complete.check_state.as_deref(), Some("failure"));
        assert_eq!(complete.checks.len(), 3);
        assert!(complete.checks_synced_at.is_some());
        assert!(complete.checks_error.is_none());
        reject_status.store(true, std::sync::atomic::Ordering::Relaxed);
        let partial = client
            .get_task_status(&state, "account", &token, &params)
            .await
            .unwrap();
        assert!(partial.merge_confirmed);
        assert_eq!(complete.checks_verified, Some(true));
        assert_eq!(partial.checks_verified, Some(false));
        assert_eq!(partial.check_state.as_deref(), Some("unknown"));
        assert!(partial.checks_synced_at.is_none());
        assert!(partial.checks_error.unwrap().starts_with("forbidden::"));
    }

    #[tokio::test]
    async fn partial_or_mixed_ci_pages_cannot_report_success() {
        const HEAD: &str = "0123456789abcdef0123456789abcdef01234567";
        let base = spawn_mock_server(Arc::new(|_, path, _| {
            let (path, query) = path.split_once('?').unwrap_or((path, ""));
            let mut headers = Vec::new();
            let value = if path.ends_with("/check-runs") {
                if !query.contains("&page=") {
                    let next = if path.contains("/gap/") { 3 } else { 2 };
                    headers.push(("Link".to_owned(), format!("<https://api.github.com{path}?per_page=100&page={next}>; rel=\"next\"")));
                }
                let id = if query.contains("&page=") && !path.contains("/overlap/") { 2 } else { 1 };
                json!({"total_count": 2, "check_runs": [{"id": id, "name": format!("job-{id}"), "status": "completed", "conclusion": "success"}]})
            } else if path.contains("/contexts/") {
                json!({"statuses": [{"context":"deploy", "state":"success"}, {"context":"deploy", "state":"failure"}]})
            } else {
                let sha = if path.contains("/drift/") { "other" } else { HEAD };
                json!({"sha": sha, "statuses": []})
            };
            (200, headers, value.to_string())
        })).await;
        let dir = tempfile::tempdir().unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let state = GitHubState::new_with_client(dir.path(), http.clone());
        let client = GitHubClient::with_base_overrides(&http, &base, &base);
        let token = Zeroizing::new("test".to_owned());
        for repo in ["complete", "overlap", "gap", "contexts", "drift"] {
            let checks = client
                .fetch_pr_checks(
                    &state,
                    "account",
                    &token,
                    "github.com",
                    "org",
                    repo,
                    HEAD,
                    CacheFetchMode::ForceRefresh,
                )
                .await;
            let expected = if repo == "complete" {
                "success"
            } else {
                "unknown"
            };
            assert_eq!(checks.summary().as_deref(), Some(expected), "{repo}");
        }
    }

    #[tokio::test]
    async fn packaging_uses_the_merge_commit_and_current_attempt_artifacts() {
        const SHA: &str = "0123456789abcdef0123456789abcdef01234567";
        let base = spawn_mock_server(Arc::new(|_, path, _| {
            let payload = match path.split_once('?').map_or(path, |(path, _)| path) {
                "/repos/org/app/pulls/9" => json!({
                    "number": 9, "state": "closed", "merged_at": "2026-12-11T00:00:00Z",
                    "merge_commit_sha": SHA, "head": {"sha": "abcdef"}, "base": {"ref": "main"}
                }),
                "/repos/org/app/actions/workflows/build.yml/runs" if path.contains(&format!("head_sha={SHA}")) && path.contains("branch=main") => {
                    let run = |id, head, repository| json!({
                        "id": id, "head_sha": head, "head_branch": "main",
                        "head_repository": {"full_name": repository},
                        "status": "completed", "conclusion": "success", "run_attempt": 2, "run_number": id,
                    });
                    json!({"workflow_runs": [run(3, "wrong-commit", "org/app"), run(2, SHA, "fork/app"), run(1, SHA, "org/app")]})
                }
                "/repos/org/app/actions/runs/1/attempts/2" => json!({"run_started_at": "2026-12-10T19:00:00Z"}),
                "/repos/org/app/actions/runs/1/artifacts" => {
                    let artifact = |name, created_at, expired| json!({
                        "name": name, "created_at": created_at, "expires_at": "2099-01-01T00:00:00Z", "expired": expired
                    });
                    json!({"artifacts": [
                        artifact("macOS", "2026-12-10T19:05:00Z", false),
                        artifact("Windows", "2026-12-10T18:30:00Z", false),
                        artifact("Linux", "2026-12-10T19:05:00Z", true),
                        artifact("Other", "2026-12-10T19:05:00Z", false)
                    ]})
                }
                _ => return (403, vec![], "{}".to_owned()),
            };
            (200, vec![], payload.to_string())
        })).await;
        let dir = tempfile::tempdir().unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let state = GitHubState::new_with_client(dir.path(), http.clone());
        let client = GitHubClient::with_base_overrides(&http, &base, &base);
        let token = Zeroizing::new("test".to_owned());
        let snapshot = client
            .get_task_status(
                &state,
                "account",
                &token,
                &TaskStatusParams {
                    host: "github.com".into(),
                    owner: "org".into(),
                    repo: "app".into(),
                    kind: GitHubTaskKind::Pr,
                    number: 9,
                    known_head_sha: Some("abcdef".into()),
                    include_checks: false,
                    force_refresh: true,
                    cache_only: false,
                },
            )
            .await
            .unwrap();
        assert_eq!(snapshot.head_sha.as_deref(), Some("abcdef"));
        let mut input = packaging::PackagingInput {
            host: "github.com".into(),
            owner: "org".into(),
            repo: "app".into(),
            sha: snapshot.merge_commit_sha.unwrap(),
            branch: snapshot.base_branch.unwrap(),
            workflow: "build.yml".into(),
            artifacts: vec!["macOS".into(), "Windows".into(), "Linux".into()],
            account_id: None,
            background: false,
            cache_only: false,
        };
        let result = client
            .get_packaging_status(&state, "account", &token, &input)
            .await
            .unwrap();
        let result = serde_json::to_value(result).unwrap();
        assert_eq!(result["run"]["id"], 1);
        assert_eq!(result["sha"], SHA);
        assert_eq!(
            result["artifacts"],
            json!([{"name": "macOS", "expiresAt": "2099-01-01T00:00:00Z"}])
        );
        input.cache_only = true;
        let cached = client
            .get_packaging_status(&state, "account", &Zeroizing::new(String::new()), &input)
            .await
            .unwrap();
        assert_eq!(serde_json::to_value(cached).unwrap(), result);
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

    #[test]
    fn validates_github_https_urls_and_sso_headers() {
        assert_eq!(
            validate_github_https_url("https://github.com/login/device", "github.com").as_deref(),
            Some("https://github.com/login/device")
        );
        assert_eq!(
            validate_github_https_url("https://enterprise.github.com/sso?x=1", "github.com")
                .as_deref(),
            Some("https://enterprise.github.com/sso?x=1")
        );
        assert_eq!(
            validate_github_https_url(
                "https://git.corp.internal:8443/login/device",
                "git.corp.internal:8443"
            )
            .as_deref(),
            Some("https://git.corp.internal:8443/login/device")
        );
        // Reject scheme downgrade, untrusted domain, suffix spoofing, port mismatch, userinfo, pipe, control chars.
        assert!(
            validate_github_https_url("http://github.com/login/device", "github.com").is_none()
        );
        assert!(validate_github_https_url("https://evil.example/login", "github.com").is_none());
        assert!(validate_github_https_url("https://notgithub.com/login", "github.com").is_none());
        assert!(
            validate_github_https_url("https://user@github.com/login/device", "github.com")
                .is_none()
        );
        assert!(validate_github_https_url("https://github.com/login|evil", "github.com").is_none());
        assert!(validate_github_https_url("https://github.com/login\nfoo", "github.com").is_none());
        assert!(
            validate_github_https_url(
                "https://git.corp.internal:9443/login/device",
                "git.corp.internal:8443"
            )
            .is_none()
        );
        assert!(
            validate_github_https_url("https://github.com:8443/login/device", "github.com")
                .is_none()
        );

        let mut evil_headers = HeaderMap::new();
        evil_headers.insert(
            "x-github-sso",
            "required; url=https://evil.example/phish".parse().unwrap(),
        );
        let mapped = map_github_http_error(
            StatusCode::FORBIDDEN,
            &evil_headers,
            r#"{"message":"SAML required"}"#,
            "github.com",
        );
        assert_eq!(mapped, "sso_required::SAML required");
        assert!(!mapped.contains("evil.example"));
        assert!(!mapped.contains('|'));
    }

    #[test]
    fn same_named_jobs_keep_distinct_suites_and_apps() {
        let run = |id, app, suite, conclusion: &str| {
            serde_json::json!({
                "id": id, "name": "build", "app": {"id": app}, "check_suite": {"id": suite},
                "status": "completed", "conclusion": conclusion
            })
        };
        let checks = parse_check_runs(&serde_json::json!({"check_runs": [
            run(10, 1, 7, "failure"), run(11, 1, 8, "cancelled"),
            run(12, 1, 8, "success"), run(13, 2, 8, "success")
        ]}));
        assert_eq!(checks.len(), 3);
        assert_eq!(checks[1].conclusion.as_deref(), Some("success"));
        assert_eq!(summarize_check_state(&checks).as_deref(), Some("failure"));
    }

    #[test]
    fn deduplicates_check_runs_keeping_newest_and_filters_linked_prs_by_repo_and_merged() {
        let runs_json = serde_json::json!({
            "check_runs": [
                {
                    "id": 100,
                    "name": "ci/test",
                    "status": "completed",
                    "conclusion": "failure",
                    "started_at": "2026-12-06T10:00:00Z",
                    "completed_at": "2026-12-06T10:02:00Z"
                },
                {
                    "id": 200,
                    "name": "ci/test",
                    "status": "completed",
                    "conclusion": "success",
                    "started_at": "2026-12-06T10:05:00Z",
                    "completed_at": "2026-12-06T10:07:00Z"
                },
                {
                    "id": 150,
                    "name": "lint",
                    "status": "completed",
                    "conclusion": "success",
                    "started_at": "2026-12-06T10:01:00Z",
                    "completed_at": "2026-12-06T10:01:30Z"
                }
            ]
        });
        let checks = parse_check_runs(&runs_json);
        assert_eq!(checks.len(), 2);
        let ci = checks.iter().find(|c| c.name == "ci/test").unwrap();
        assert_eq!(ci.conclusion.as_deref(), Some("success"));
        assert_eq!(summarize_check_state(&checks).as_deref(), Some("success"));

        let timeline = serde_json::json!([
            {
                "event": "cross-referenced",
                "source": {
                    "issue": {
                        "number": 55,
                        "title": "Same repo merged PR",
                        "state": "closed",
                        "repository": { "full_name": "Org/App" },
                        "pull_request": { "merged_at": "2026-12-06T09:00:00Z" },
                        "user": { "login": "alice" },
                        "html_url": "https://github.com/org/app/pull/55"
                    }
                }
            },
            {
                "event": "cross-referenced",
                "source": {
                    "issue": {
                        "number": 99,
                        "title": "Foreign repo PR",
                        "state": "open",
                        "repository": { "full_name": "other-org/other-repo" },
                        "pull_request": { "merged_at": null },
                        "user": { "login": "bob" },
                        "html_url": "https://github.com/other-org/other-repo/pull/99"
                    }
                }
            }
        ]);
        let linked = parse_linked_prs_from_timeline(
            &timeline,
            "github.com",
            "org",
            "app",
            "github.com/org/app",
        );
        assert_eq!(linked.len(), 1);
        assert_eq!(linked[0].number, 55);
        assert_eq!(linked[0].state, "merged");
    }

    #[test]
    fn refines_needs_action_filtering_and_priority_and_search_query_builder() {
        let base_item = |kind: GitHubTaskKind, number: u64, author: &str| GitHubTaskItem {
            kind,
            number,
            title: format!("Item {number}"),
            state: "open".into(),
            is_draft: false,
            author: author.into(),
            author_association: "MEMBER".into(),
            assignees: Vec::new(),
            requested_reviewers: Vec::new(),
            check_state: None,
            linked_pr_numbers: Vec::new(),
            updated_at: "2026-12-06T00:00:00Z".into(),
            url: String::new(),
            base_ref: None,
            head_ref: None,
            base_sha: None,
            head_sha: None,
            is_fork: false,
            repo_id: "github.com/org/app".into(),
            host: "github.com".into(),
            owner: "org".into(),
            repo: "app".into(),
        };

        let mut delegated_issue = base_item(GitHubTaskKind::Issue, 1, "alice");
        delegated_issue.assignees = vec!["bob".into()];
        assert!(!item_needs_viewer_action(&delegated_issue, "alice"));

        let mut co_assigned = delegated_issue.clone();
        co_assigned.assignees.push("alice".into());
        assert!(item_needs_viewer_action(&co_assigned, "alice"));

        let mut review_pr = base_item(GitHubTaskKind::Pr, 2, "bob");
        review_pr.requested_reviewers = vec!["alice".into()];
        let authored_pr = base_item(GitHubTaskKind::Pr, 3, "alice");
        let unassigned_authored_issue = base_item(GitHubTaskKind::Issue, 4, "alice");

        assert!(
            needs_action_priority(&review_pr, "alice")
                < needs_action_priority(&co_assigned, "alice")
        );
        assert!(
            needs_action_priority(&co_assigned, "alice")
                < needs_action_priority(&authored_pr, "alice")
        );
        assert!(
            needs_action_priority(&authored_pr, "alice")
                < needs_action_priority(&unassigned_authored_issue, "alice")
        );

        let q = build_github_search_query(
            "org",
            "app",
            "assigned",
            "open",
            Some("alice"),
            "repo:evil/other fix crash",
        );
        assert_eq!(q, "repo:org/app is:open is:issue assignee:alice fix crash");
        assert!(!q.contains("evil/other"));
    }

    #[tokio::test]
    async fn viewer_scoped_filters_without_viewer_return_empty_and_draft_pr_rejects_same_branch() {
        let dir = tempfile::tempdir().unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let state = GitHubState::new_with_client(dir.path(), http.clone());
        let client = GitHubClient::new(&http);
        let token = Zeroizing::new("ghp_test".to_owned());

        for filter in ["assigned", "review_requested", "my_prs", "needs_action"] {
            let resp = client
                .list_tasks(
                    &state,
                    "acct-1",
                    &token,
                    None,
                    &ListTasksParams {
                        host: "github.com".into(),
                        owner: "org".into(),
                        repo: "app".into(),
                        filter: filter.into(),
                        state: "open".into(),
                        query: None,
                        page: 1,
                        per_page: 20,
                        force_refresh: false,
                        cache_only: false,
                    },
                )
                .await
                .unwrap();
            assert!(resp.items.is_empty());
            assert!(!resp.has_next_page);
            assert_eq!(resp.next_page, None);
        }

        let same_err = client
            .create_draft_pull(
                &CreateDraftPrParams {
                    host: "github.com".into(),
                    owner: "org".into(),
                    repo: "app".into(),
                    title: "Bad PR".into(),
                    body: String::new(),
                    head: "main".into(),
                    base: "main".into(),
                },
                &token,
            )
            .await
            .unwrap_err();
        assert!(same_err.starts_with("validation::"));

        let qualified_same_err = client
            .create_draft_pull(
                &CreateDraftPrParams {
                    host: "github.com".into(),
                    owner: "org".into(),
                    repo: "app".into(),
                    title: "Bad PR".into(),
                    body: String::new(),
                    head: "ORG:main".into(),
                    base: "main".into(),
                },
                &token,
            )
            .await
            .unwrap_err();
        assert!(qualified_same_err.starts_with("validation::"));
    }

    #[tokio::test]
    async fn conditional_check_pages_are_live_only_after_online_verification() {
        let conditional = Arc::new(AtomicUsize::new(0));
        let hits = Arc::clone(&conditional);
        let base = spawn_mock_server(Arc::new(move |_, path, request| {
            let mut headers = vec![];
            let data = if path.starts_with("/repos/org/app/pulls/9") {
                json!({"number":9,"state":"open","head":{"sha":"abcdef12"},"title":"orders"})
            } else if path.contains("/check-runs") {
                if request.to_ascii_lowercase().contains("if-none-match:") {
                    hits.fetch_add(1,Ordering::SeqCst);
                    return (304,headers,String::new());
                }
                headers.push(("ETag".to_owned(), "v1".to_owned()));
                json!({"total_count":1,"check_runs":[{"id":1,"name":"test","status":"completed","conclusion":"success"}]})
            } else {
                json!({"statuses":[]})
            };
            (200,headers,data.to_string())
        })).await;
        let dir = tempfile::tempdir().unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let state = GitHubState::new_with_client(dir.path(), http.clone());
        let client = GitHubClient::with_base_overrides(&http, &base, &base);
        let token = Zeroizing::new("test".to_owned());
        for cache_only in [false, false, true] {
            let params = TaskStatusParams {
                host: "github.com".into(),
                owner: "org".into(),
                repo: "app".into(),
                kind: GitHubTaskKind::Pr,
                number: 9,
                known_head_sha: None,
                include_checks: true,
                force_refresh: false,
                cache_only,
            };
            let snapshot = client
                .get_task_status(&state, "account", &token, &params)
                .await
                .unwrap();
            assert_eq!(snapshot.checks_verified, Some(!cache_only));
            assert_eq!(snapshot.checks_synced_at.is_some(), !cache_only);
        }
        assert_eq!(conditional.load(Ordering::SeqCst), 1);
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
                    (
                        "Link".into(),
                        "<https://api.github.com/repos/org/app/issues?page=2>; rel=\"next\"".into(),
                    ),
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
            cache_only: false,
        };

        let first = client
            .list_tasks(&state, "acct-1", &token, Some("octocat"), &params)
            .await
            .unwrap();
        assert!(!first.from_cache);
        assert_eq!(first.items.len(), 1);
        assert_eq!(first.items[0].number, 10);
        assert!(first.has_next_page);
        assert_eq!(first.next_page, Some(2));

        let second = client
            .list_tasks(&state, "acct-1", &token, Some("octocat"), &params)
            .await
            .unwrap();
        assert!(second.from_cache);
        assert_eq!(second.items.len(), 1);
        assert_eq!(second.items[0].title, "Fix ETag cache");
        assert!(second.has_next_page);
        assert_eq!(second.next_page, Some(2));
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
                    cache_only: false,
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
                    cache_only: false,
                },
            )
            .await
            .unwrap_err();
        assert!(rl_err.starts_with("rate_limited::"));
        assert!(rl_err.contains("60s"));
    }

    #[tokio::test]
    async fn summary_rechecks_both_revisions_before_posting() {
        let posts = Arc::new(AtomicUsize::new(0));
        let hits = Arc::clone(&posts);
        let base = spawn_mock_server(Arc::new(move |method, path, raw| {
            if method == "GET" && path.trim_end_matches('?') == "/repos/org/app/pulls/77" {
                assert!(raw.to_lowercase().contains("cache-control: no-cache"));
                return (200, vec![], json!({
                    "number":77, "base":{"sha":"abcd","repo":{"full_name":"org/app"}}, "head":{"sha":"1234"}
                }).to_string());
            }
            if method == "POST" && path.trim_end_matches('?') == "/repos/org/app/issues/77/comments" {
                hits.fetch_add(1, Ordering::SeqCst);
                return (201, vec![], json!({"id": 10, "body": "summary"}).to_string());
            }
            (500, vec![], "{}".into())
        })).await;
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let client = GitHubClient::with_base_overrides(&http, &base, &base);
        let token = Zeroizing::new("test".to_owned());
        for (number, expected_base, expected_head) in [
            (77, "abcd", ""),
            (77, "ffff", "1234"),
            (77, "abcd", "4321"),
            (78, "abcd", "1234"),
            (77, "abcd", "1234"),
        ] {
            let result = client
                .post_pr_summary_comment(
                    &PostPrCommentInput {
                        host: "github.com".into(),
                        owner: "org".into(),
                        repo: "app".into(),
                        number,
                        expected_base_sha: expected_base.into(),
                        expected_head_sha: expected_head.into(),
                        body: "summary".into(),
                        account_id: None,
                    },
                    &token,
                    || Ok(()),
                )
                .await;
            assert_eq!(
                result.is_ok(),
                (number, expected_base, expected_head) == (77, "abcd", "1234"),
                "{result:?}"
            );
        }
        assert_eq!(posts.load(Ordering::SeqCst), 1);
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
    async fn create_draft_pull_reuses_the_pr_when_publishers_race() {
        let posts = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&posts);
        let base = spawn_mock_server(Arc::new(move |method, path, _| {
            let url = Url::parse(&format!("http://localhost{path}")).unwrap();
            match (method, url.path()) {
                ("GET", "/repos/org/app/pulls")
                    if url
                        .query_pairs()
                        .any(|(key, value)| key == "head" && value == "org:feat/demo")
                        && url
                            .query_pairs()
                            .any(|(key, value)| key == "base" && value == "main") =>
                {
                    let response = if count.load(Ordering::SeqCst) == 0 {
                        json!([])
                    } else {
                        json!([{ "number": 77, "draft": true, "head": { "sha": "deadbeef" } }])
                    };
                    (200, vec![], response.to_string())
                }
                ("POST", "/repos/org/app/pulls") => {
                    count.fetch_add(1, Ordering::SeqCst);
                    (
                        422,
                        vec![],
                        json!({"message":"A pull request already exists"}).to_string(),
                    )
                }
                _ => (500, vec![], "{}".into()),
            }
        }))
        .await;
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let client = GitHubClient::with_base_overrides(&http, &base, &base);
        let token = Zeroizing::new("test".to_owned());
        let result = client
            .create_draft_pull(
                &CreateDraftPrParams {
                    host: "github.com".into(),
                    owner: "org".into(),
                    repo: "app".into(),
                    title: "Draft".into(),
                    body: String::new(),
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
        assert_eq!(posts.load(Ordering::SeqCst), 1);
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
                cache_only: false,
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

    async fn seed_cached_endpoint(
        state: &GitHubState,
        client: &GitHubClient<'_>,
        account_id: &str,
        path: &str,
        query: &[(&str, String)],
        payload: &Value,
        next_page: Option<u32>,
    ) {
        let url = client.build_api_url("github.com", path, query).unwrap();
        state
            .put_http_cache(
                &format!("{account_id}|{}", url.as_str()),
                account_id,
                Some("W/\"cached\""),
                &payload.to_string(),
                "2026-12-06T03:05:00Z",
                next_page,
            )
            .await
            .unwrap();
    }

    fn sample_pr_payload() -> Value {
        serde_json::json!({
            "number": 42,
            "title": "Async sync engine",
            "body": "PR description",
            "state": "open",
            "draft": true,
            "user": { "login": "alice" },
            "author_association": "OWNER",
            "assignees": [{ "login": "alice" }],
            "requested_reviewers": [{ "login": "bob" }],
            "updated_at": "2026-12-06T03:00:00Z",
            "html_url": "https://github.com/org/app/pull/42",
            "base": { "ref": "main", "sha": "11111111" },
            "head": { "ref": "feat/sync", "sha": "abcdef12" }
        })
    }

    #[tokio::test]
    async fn cache_only_list_tasks_reads_local_sqlite_without_network() {
        let dir = tempfile::tempdir().unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let state = GitHubState::new_with_client(dir.path(), http.clone());
        let client = GitHubClient::new(&http);
        let dummy_token = Zeroizing::new(String::new());
        let account_id = "pat:github.com:alice";

        let params = ListTasksParams {
            host: "github.com".into(),
            owner: "org".into(),
            repo: "app".into(),
            filter: "needs_action".into(),
            state: "open".into(),
            query: None,
            page: 1,
            per_page: 30,
            force_refresh: true,
            cache_only: true,
        };

        let miss = client
            .list_tasks(&state, account_id, &dummy_token, Some("alice"), &params)
            .await
            .unwrap_err();
        assert!(miss.starts_with("cache_miss::"));

        let list_query = [
            ("state", "open".to_owned()),
            ("sort", "updated".to_owned()),
            ("direction", "desc".to_owned()),
            ("per_page", "30".to_owned()),
            ("page", "1".to_owned()),
        ];
        seed_cached_endpoint(
            &state,
            &client,
            account_id,
            "/repos/org/app/issues",
            &list_query,
            &serde_json::json!([{
                "number": 7,
                "title": "Assigned issue",
                "state": "open",
                "user": { "login": "bob" },
                "author_association": "MEMBER",
                "assignees": [{ "login": "alice" }],
                "updated_at": "2026-12-06T01:00:00Z",
                "html_url": "https://github.com/org/app/issues/7"
            }]),
            Some(2),
        )
        .await;
        seed_cached_endpoint(
            &state,
            &client,
            account_id,
            "/repos/org/app/pulls",
            &list_query,
            &serde_json::json!([{
                "number": 12,
                "title": "Review requested PR",
                "state": "open",
                "draft": false,
                "user": { "login": "bob" },
                "author_association": "MEMBER",
                "assignees": [],
                "requested_reviewers": [{ "login": "alice" }],
                "updated_at": "2026-12-06T01:30:00Z",
                "html_url": "https://github.com/org/app/pull/12",
                "base": { "ref": "main", "sha": "aaa111" },
                "head": { "ref": "feat/x", "sha": "bbb222" }
            }]),
            None,
        )
        .await;

        let hit = client
            .list_tasks(&state, account_id, &dummy_token, Some("alice"), &params)
            .await
            .unwrap();
        assert!(hit.from_cache);
        assert!(hit.has_next_page);
        assert_eq!(hit.next_page, Some(2));
        assert_eq!(hit.items.len(), 2);
        assert_eq!(hit.items[0].number, 12);
        assert_eq!(hit.items[1].number, 7);
        assert_eq!(hit.rate_limit_remaining, None);
    }

    #[tokio::test]
    async fn cache_only_task_status_handles_misses_and_selective_pr_checks_offline() {
        let dir = tempfile::tempdir().unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let state = GitHubState::new_with_client(dir.path(), http.clone());
        let client = GitHubClient::new(&http);
        let dummy_token = Zeroizing::new(String::new());
        let account_id = "pat:github.com:alice";

        let base_params = |known_head_sha: Option<&str>, include_checks: bool| TaskStatusParams {
            host: "github.com".into(),
            owner: "org".into(),
            repo: "app".into(),
            kind: GitHubTaskKind::Pr,
            number: 42,
            known_head_sha: known_head_sha.map(str::to_owned),
            include_checks,
            force_refresh: false,
            cache_only: true,
        };

        let status_miss = client
            .get_task_status(&state, account_id, &dummy_token, &base_params(None, false))
            .await
            .unwrap_err();
        assert!(status_miss.starts_with("cache_miss::"));

        seed_cached_endpoint(
            &state,
            &client,
            account_id,
            "/repos/org/app/pulls/42",
            &[],
            &sample_pr_payload(),
            None,
        )
        .await;

        // Matching known_head_sha with include_checks=false skips checks cleanly.
        let skipped = client
            .get_task_status(
                &state,
                account_id,
                &dummy_token,
                &base_params(Some("abcdef12"), false),
            )
            .await
            .unwrap();
        assert!(skipped.from_cache);
        assert_eq!(skipped.number, 42);
        assert!(skipped.is_draft);
        assert!(skipped.checks.is_empty());
        assert_eq!(skipped.check_state, None);

        // Changed SHA with uncached checks does not fail primary snapshot.
        let partial = client
            .get_task_status(
                &state,
                account_id,
                &dummy_token,
                &base_params(Some("00000000"), false),
            )
            .await
            .unwrap();
        assert!(!partial.from_cache);
        assert!(partial.checks.is_empty());

        seed_cached_endpoint(
            &state,
            &client,
            account_id,
            "/repos/org/app/commits/abcdef12/check-runs",
            &[("per_page", "100".to_owned())],
            &serde_json::json!({
                "check_runs": [{ "id": 1, "name": "clippy", "status": "completed", "conclusion": "success" }]
            }),
            None,
        )
        .await;
        seed_cached_endpoint(
            &state,
            &client,
            account_id,
            "/repos/org/app/commits/abcdef12/status",
            &[],
            &serde_json::json!({
                "statuses": [{ "context": "deploy/preview", "state": "pending" }]
            }),
            None,
        )
        .await;

        let with_checks = client
            .get_task_status(
                &state,
                account_id,
                &dummy_token,
                &base_params(Some("abcdef12"), true),
            )
            .await
            .unwrap();
        assert!(with_checks.from_cache);
        assert_eq!(with_checks.checks.len(), 2);
        assert_eq!(with_checks.check_state.as_deref(), Some("pending"));
    }

    #[tokio::test]
    async fn cache_only_pr_detail_reads_local_sqlite_offline() {
        let dir = tempfile::tempdir().unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let state = GitHubState::new_with_client(dir.path(), http.clone());
        let client = GitHubClient::new(&http);
        let dummy_token = Zeroizing::new(String::new());
        let account_id = "pat:github.com:alice";
        let per_100 = [("per_page", "100".to_owned())];

        for (path, query, payload) in [
            ("/repos/org/app/pulls/42", &[][..], sample_pr_payload()),
            (
                "/repos/org/app/issues/42/comments",
                &per_100[..],
                serde_json::json!([{"id": 100, "body": "Looks good", "user": {"login": "bob"}, "created_at": "2026-12-06T03:01:00Z"}]),
            ),
            (
                "/repos/org/app/pulls/42/comments",
                &per_100[..],
                serde_json::json!([{"id": 101, "body": "Nit", "path": "src/lib.rs", "line": 13, "start_line": 12, "side": "RIGHT", "start_side": "RIGHT", "diff_hunk": "@@ -12,1 +12,2 @@\n-old()\n+new()\n+render()", "user": {"login": "bob"}, "created_at": "2026-12-06T03:02:00Z"}]),
            ),
            (
                "/repos/org/app/commits/abcdef12/check-runs",
                &per_100[..],
                serde_json::json!({"check_runs": [{"id": 1, "name": "clippy", "status": "completed", "conclusion": "success"}]}),
            ),
            (
                "/repos/org/app/commits/abcdef12/status",
                &[][..],
                serde_json::json!({"statuses": []}),
            ),
        ] {
            seed_cached_endpoint(&state, &client, account_id, path, query, &payload, None).await;
        }

        let pr_detail = client
            .get_task_detail(
                &state,
                account_id,
                &dummy_token,
                &TaskDetailParams {
                    host: "github.com".into(),
                    owner: "org".into(),
                    repo: "app".into(),
                    kind: GitHubTaskKind::Pr,
                    number: 42,
                    force_refresh: false,
                    cache_only: true,
                },
            )
            .await
            .unwrap();
        assert!(pr_detail.from_cache);
        assert_eq!(pr_detail.comments.len(), 2);
        let comment = pr_detail
            .comments
            .iter()
            .find(|comment| comment.is_review_comment)
            .unwrap();
        assert_eq!(
            comment.diff_hunk.as_deref(),
            Some("@@ -12,1 +12,2 @@\n-old()\n+new()\n+render()")
        );
        assert_eq!(comment.start_line, Some(12));
        assert_eq!(comment.start_side.as_deref(), Some("RIGHT"));
        assert_eq!(comment.side.as_deref(), Some("RIGHT"));
        assert_eq!(pr_detail.checks.len(), 1);
        assert_eq!(pr_detail.item.check_state.as_deref(), Some("success"));
    }

    #[tokio::test]
    async fn cache_only_issue_detail_tolerates_missing_timeline_offline() {
        let dir = tempfile::tempdir().unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let state = GitHubState::new_with_client(dir.path(), http.clone());
        let client = GitHubClient::new(&http);
        let dummy_token = Zeroizing::new(String::new());
        let account_id = "pat:github.com:alice";
        let per_100 = [("per_page", "100".to_owned())];

        seed_cached_endpoint(
            &state,
            &client,
            account_id,
            "/repos/org/app/issues/9",
            &[],
            &serde_json::json!({
                "number": 9,
                "title": "Track sync",
                "body": "Body",
                "state": "open",
                "user": { "login": "alice" },
                "assignees": [],
                "updated_at": "2026-12-06T03:00:00Z",
                "html_url": "https://github.com/org/app/issues/9"
            }),
            None,
        )
        .await;
        seed_cached_endpoint(
            &state,
            &client,
            account_id,
            "/repos/org/app/issues/9/comments",
            &per_100,
            &serde_json::json!([]),
            None,
        )
        .await;

        let issue_detail = client
            .get_task_detail(
                &state,
                account_id,
                &dummy_token,
                &TaskDetailParams {
                    host: "github.com".into(),
                    owner: "org".into(),
                    repo: "app".into(),
                    kind: GitHubTaskKind::Issue,
                    number: 9,
                    force_refresh: false,
                    cache_only: true,
                },
            )
            .await
            .unwrap();
        assert!(!issue_detail.from_cache);
        assert_eq!(issue_detail.item.number, 9);
        assert!(issue_detail.linked_prs.is_empty());
    }
}
