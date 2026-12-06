//! Tauri IPC commands for GitHub accounts, `OAuth` Device Flow, repository bindings, tasks, mutations, and managed worktrees.

use chrono::Utc;
use serde::Deserialize;
use tauri::State;
use zeroize::Zeroizing;

use super::{
    cache::GitHubState,
    client::{
        CreateDraftPrParams, GitHubClient, ListTasksParams, OAuthPollOutcome, TaskDetailParams,
    },
    credentials,
    types::{
        ERR_OAUTH_UNCONFIGURED, ERR_OFFLINE, ERR_UNAUTHENTICATED, ERR_VALIDATION,
        GitHubAccountSource, GitHubAccountSummary, GitHubCommentItem, GitHubDraftPrResult,
        GitHubManagedWorktreeRecord, GitHubOAuthPollResponse, GitHubOAuthStartResponse,
        GitHubRepoBinding, GitHubTaskDetail, GitHubTaskItem, GitHubTaskKind,
        GitHubTaskListResponse, github_err, make_account_id, normalize_host,
    },
};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListTasksInput {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub account_id: Option<String>,
    #[serde(default)]
    pub filter: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub page: Option<u32>,
    #[serde(default)]
    pub per_page: Option<u32>,
    #[serde(default)]
    pub force_refresh: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDetailInput {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub kind: GitHubTaskKind,
    pub number: u64,
    pub account_id: Option<String>,
    #[serde(default)]
    pub force_refresh: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignIssueInput {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub number: u64,
    pub assignees: Vec<String>,
    pub account_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDraftPrInput {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub title: String,
    pub body: String,
    pub head: String,
    pub base: String,
    pub account_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostPrCommentInput {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub number: u64,
    pub body: String,
    pub account_id: Option<String>,
}

fn ensure_online(app_state: &crate::AppState) -> Result<(), String> {
    if *app_state.subscribe_offline().borrow() {
        return Err(github_err(
            ERR_OFFLINE,
            "Offline mode is enabled. Disable offline mode in Settings to connect to GitHub.",
        ));
    }
    Ok(())
}

async fn resolve_account_and_token(
    state: &GitHubState,
    host: &str,
    account_id: Option<&str>,
) -> Result<(GitHubAccountSummary, Zeroizing<String>), String> {
    let clean_host = normalize_host(host)?;
    let requested_id = account_id.map(str::trim).filter(|id| !id.is_empty());

    let account = if let Some(id) = requested_id {
        let found = state.get_account(id).await?.ok_or_else(|| {
            github_err(
                ERR_UNAUTHENTICATED,
                "Selected GitHub account was not found. Sign in again.",
            )
        })?;
        if !found.host.eq_ignore_ascii_case(&clean_host) {
            return Err(github_err(
                ERR_VALIDATION,
                format!(
                    "Selected GitHub account ({}) belongs to {}, not {clean_host}.",
                    found.login, found.host
                ),
            ));
        }
        found
    } else {
        let saved = state.list_accounts().await?;
        if let Some(found) = saved
            .into_iter()
            .find(|acct| acct.host.eq_ignore_ascii_case(&clean_host))
        {
            found
        } else {
            let detected = credentials::detect_gh_cli_accounts()
                .await
                .unwrap_or_default();
            let mut matched = None;
            for acct in detected {
                let _ = state.upsert_account(&acct).await;
                if matched.is_none() && acct.host.eq_ignore_ascii_case(&clean_host) {
                    matched = Some(acct);
                }
            }
            matched.ok_or_else(|| {
                github_err(
                    ERR_UNAUTHENTICATED,
                    format!(
                        "No GitHub account is connected for {clean_host}. Sign in to continue."
                    ),
                )
            })?
        }
    };

    let token = match account.source {
        GitHubAccountSource::GhCli => {
            credentials::load_gh_cli_token(&account.host, &account.login).await?
        }
        GitHubAccountSource::Pat | GitHubAccountSource::Oauth => {
            credentials::load_token(&account.id).await?
        }
    };

    Ok((account, token))
}

/// Lists all locally known GitHub accounts.
///
/// # Errors
/// Returns an error if the local cache cannot be read.
#[tauri::command]
pub async fn github_list_accounts(
    state: State<'_, GitHubState>,
) -> Result<Vec<GitHubAccountSummary>, String> {
    state.list_accounts().await
}

/// Detects authenticated GitHub CLI (`gh`) accounts and upserts them into the local account list.
///
/// # Errors
/// Returns an error if `gh` inspection or cache persistence fails.
#[tauri::command]
pub async fn github_detect_gh_accounts(
    state: State<'_, GitHubState>,
) -> Result<Vec<GitHubAccountSummary>, String> {
    let detected = credentials::detect_gh_cli_accounts().await?;
    let mut persisted = Vec::with_capacity(detected.len());
    for mut account in detected {
        if let Ok(Some(existing)) = state.get_account(&account.id).await
            && account.avatar_url.is_none()
        {
            account.avatar_url = existing.avatar_url;
        }
        state.upsert_account(&account).await?;
        persisted.push(account);
    }
    Ok(persisted)
}

/// Verifies a Personal Access Token against `/user`, stores it in the OS keychain, and persists the account summary.
///
/// # Errors
/// Returns a structured GitHub error if offline, invalid, unauthorized, or keychain storage fails.
#[tauri::command]
pub async fn github_save_pat_account(
    host: String,
    token: String,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitHubAccountSummary, String> {
    let raw_token = Zeroizing::new(token);
    ensure_online(&app_state)?;
    let clean_host = normalize_host(&host)?;
    let secret = Zeroizing::new(raw_token.trim().to_owned());
    drop(raw_token);
    if secret.is_empty() {
        return Err(github_err(
            ERR_VALIDATION,
            "Personal Access Token cannot be empty.",
        ));
    }

    let client = GitHubClient::new(state.http_client()?);
    let viewer = client.get_viewer(&clean_host, &secret).await?;
    let summary = GitHubAccountSummary {
        id: make_account_id(&clean_host, &viewer.login, GitHubAccountSource::Pat),
        host: clean_host,
        login: viewer.login,
        source: GitHubAccountSource::Pat,
        scopes: viewer.scopes,
        avatar_url: viewer.avatar_url,
        updated_at: Utc::now().to_rfc3339(),
    };

    credentials::save_token(&summary.id, secret.as_str()).await?;
    if let Err(err) = state.upsert_account(&summary).await {
        let _ = credentials::delete_token(&summary.id).await;
        return Err(err);
    }
    let _ = state.clear_http_cache_for_account(&summary.id).await;
    Ok(summary)
}

/// Removes a GitHub account, deletes its OS keychain token (if any), and clears its cached HTTP responses.
///
/// # Errors
/// Returns an error if validation, cache cleanup, or keychain deletion fails.
#[tauri::command]
pub async fn github_remove_account(
    account_id: String,
    state: State<'_, GitHubState>,
) -> Result<(), String> {
    let trimmed = account_id.trim();
    if trimmed.is_empty() {
        return Err(github_err(ERR_VALIDATION, "GitHub account ID is required."));
    }
    let existing = state.get_account(trimmed).await?;
    let needs_keychain_delete = existing
        .as_ref()
        .is_none_or(|acc| acc.source != GitHubAccountSource::GhCli);
    if needs_keychain_delete {
        credentials::delete_token(trimmed).await?;
    }
    let _ = state.remove_account(trimmed).await?;
    Ok(())
}

/// Initiates GitHub `OAuth` Device Flow authorization for `host`.
///
/// # Errors
/// Returns `oauth_unconfigured::...` if no `OAuth` client ID is configured, or a network/validation error.
#[tauri::command]
pub async fn github_oauth_start(
    host: String,
    client_id: Option<String>,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitHubOAuthStartResponse, String> {
    ensure_online(&app_state)?;
    let clean_host = normalize_host(&host)?;
    let resolved_client_id = credentials::oauth_client_id(client_id.as_deref()).ok_or_else(|| {
        github_err(
            ERR_OAUTH_UNCONFIGURED,
            "GitHub OAuth client ID is not configured. Provide a client ID or sign in with a Personal Access Token.",
        )
    })?;
    let client = GitHubClient::new(state.http_client()?);
    client.oauth_start(&clean_host, &resolved_client_id).await
}

/// Polls GitHub `OAuth` Device Flow authorization and persists the account + keyring token upon completion.
///
/// # Errors
/// Returns `oauth_unconfigured::...` if no client ID is configured, or a structured network/keychain error.
#[tauri::command]
pub async fn github_oauth_poll(
    host: String,
    device_code: String,
    client_id: Option<String>,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitHubOAuthPollResponse, String> {
    ensure_online(&app_state)?;
    let clean_host = normalize_host(&host)?;
    let resolved_client_id =
        credentials::oauth_client_id(client_id.as_deref()).ok_or_else(|| {
            github_err(
                ERR_OAUTH_UNCONFIGURED,
                "GitHub OAuth client ID is not configured.",
            )
        })?;
    let client = GitHubClient::new(state.http_client()?);
    match client
        .oauth_poll(&clean_host, &resolved_client_id, &device_code)
        .await?
    {
        OAuthPollOutcome::Pending => Ok(GitHubOAuthPollResponse {
            status: "pending".into(),
            account: None,
            interval: None,
        }),
        OAuthPollOutcome::SlowDown { interval } => Ok(GitHubOAuthPollResponse {
            status: "slow_down".into(),
            account: None,
            interval,
        }),
        OAuthPollOutcome::Expired => Ok(GitHubOAuthPollResponse {
            status: "expired".into(),
            account: None,
            interval: None,
        }),
        OAuthPollOutcome::Denied => Ok(GitHubOAuthPollResponse {
            status: "denied".into(),
            account: None,
            interval: None,
        }),
        OAuthPollOutcome::Authorized {
            access_token,
            scopes,
        } => {
            let viewer = client.get_viewer(&clean_host, &access_token).await?;
            let final_scopes = if viewer.scopes.is_empty() {
                scopes
            } else {
                viewer.scopes
            };
            let summary = GitHubAccountSummary {
                id: make_account_id(&clean_host, &viewer.login, GitHubAccountSource::Oauth),
                host: clean_host,
                login: viewer.login,
                source: GitHubAccountSource::Oauth,
                scopes: final_scopes,
                avatar_url: viewer.avatar_url,
                updated_at: Utc::now().to_rfc3339(),
            };
            credentials::save_token(&summary.id, access_token.as_str()).await?;
            if let Err(err) = state.upsert_account(&summary).await {
                let _ = credentials::delete_token(&summary.id).await;
                return Err(err);
            }
            let _ = state.clear_http_cache_for_account(&summary.id).await;
            Ok(GitHubOAuthPollResponse {
                status: "authorized".into(),
                account: Some(summary),
                interval: None,
            })
        }
    }
}

/// Fetches the saved GitHub repository binding for `repo_key`.
///
/// # Errors
/// Returns an error if `repo_key` is invalid or cache lookup fails.
#[tauri::command]
pub async fn github_get_repo_binding(
    repo_key: String,
    state: State<'_, GitHubState>,
) -> Result<Option<GitHubRepoBinding>, String> {
    state.get_repo_binding(&repo_key).await
}

/// Saves or updates a GitHub repository binding.
///
/// # Errors
/// Returns an error if validation fails or persistence fails.
#[tauri::command]
pub async fn github_set_repo_binding(
    input: GitHubRepoBinding,
    state: State<'_, GitHubState>,
) -> Result<GitHubRepoBinding, String> {
    state.set_repo_binding(input).await
}

/// Lists GitHub issues and/or pull requests for a repository with `ETag` caching.
///
/// # Errors
/// Returns a structured GitHub error if offline, unauthenticated, SSO-blocked, rate-limited, or network-failed.
#[tauri::command]
pub async fn github_list_tasks(
    input: ListTasksInput,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitHubTaskListResponse, String> {
    ensure_online(&app_state)?;
    let (account, token) =
        resolve_account_and_token(&state, &input.host, input.account_id.as_deref()).await?;
    let params = ListTasksParams {
        host: input.host,
        owner: input.owner,
        repo: input.repo,
        filter: input.filter.unwrap_or_else(|| "needs_action".to_owned()),
        state: input.state.unwrap_or_else(|| "open".to_owned()),
        query: input.query,
        page: input.page.unwrap_or(1),
        per_page: input.per_page.unwrap_or(30),
        force_refresh: input.force_refresh,
    };
    let client = GitHubClient::new(state.http_client()?);
    client
        .list_tasks(&state, &account.id, &token, Some(&account.login), &params)
        .await
}

/// Fetches full details for a single GitHub issue or pull request.
///
/// # Errors
/// Returns a structured GitHub error if offline, unauthenticated, SSO-blocked, rate-limited, or network-failed.
#[tauri::command]
pub async fn github_get_task_detail(
    input: TaskDetailInput,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitHubTaskDetail, String> {
    ensure_online(&app_state)?;
    let (account, token) =
        resolve_account_and_token(&state, &input.host, input.account_id.as_deref()).await?;
    let params = TaskDetailParams {
        host: input.host,
        owner: input.owner,
        repo: input.repo,
        kind: input.kind,
        number: input.number,
        force_refresh: input.force_refresh,
    };
    let client = GitHubClient::new(state.http_client()?);
    client
        .get_task_detail(&state, &account.id, &token, &params)
        .await
}

/// Assigns one or more logins to a GitHub issue.
///
/// # Errors
/// Returns a structured GitHub error if offline, unauthenticated, validation fails, or GitHub rejects the mutation.
#[tauri::command]
pub async fn github_assign_issue(
    input: AssignIssueInput,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitHubTaskItem, String> {
    ensure_online(&app_state)?;
    let (account, token) =
        resolve_account_and_token(&state, &input.host, input.account_id.as_deref()).await?;
    let client = GitHubClient::new(state.http_client()?);
    let updated = client
        .assign_issue(
            &input.host,
            &input.owner,
            &input.repo,
            input.number,
            &input.assignees,
            &token,
        )
        .await?;
    let _ = state.clear_http_cache_for_account(&account.id).await;
    Ok(updated)
}

/// Creates a draft pull request idempotently (reusing an existing open PR for the same head/base if found).
///
/// # Errors
/// Returns a structured GitHub error if offline, unauthenticated, validation fails, or GitHub rejects creation.
#[tauri::command]
pub async fn github_create_draft_pr(
    input: CreateDraftPrInput,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitHubDraftPrResult, String> {
    ensure_online(&app_state)?;
    let (account, token) =
        resolve_account_and_token(&state, &input.host, input.account_id.as_deref()).await?;
    let params = CreateDraftPrParams {
        host: input.host,
        owner: input.owner,
        repo: input.repo,
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
    };
    let client = GitHubClient::new(state.http_client()?);
    let result = client.create_draft_pull(&params, &token).await?;
    let _ = state.clear_http_cache_for_account(&account.id).await;
    Ok(result)
}

/// Posts a summary comment on a pull request or issue.
///
/// # Errors
/// Returns a structured GitHub error if offline, unauthenticated, validation fails, or GitHub rejects the comment.
#[tauri::command]
pub async fn github_post_pr_summary_comment(
    input: PostPrCommentInput,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitHubCommentItem, String> {
    ensure_online(&app_state)?;
    let (account, token) =
        resolve_account_and_token(&state, &input.host, input.account_id.as_deref()).await?;
    let client = GitHubClient::new(state.http_client()?);
    let comment = client
        .post_pr_summary_comment(
            &input.host,
            &input.owner,
            &input.repo,
            input.number,
            &input.body,
            &token,
        )
        .await?;
    let _ = state.clear_http_cache_for_account(&account.id).await;
    Ok(comment)
}

/// Lists GitHub-managed worktree records for a local repository key.
///
/// # Errors
/// Returns an error if `repo_key` is invalid or the database query fails.
#[tauri::command]
pub async fn github_list_managed_worktrees(
    repo_key: String,
    state: State<'_, GitHubState>,
) -> Result<Vec<GitHubManagedWorktreeRecord>, String> {
    state.list_managed_worktrees(&repo_key).await
}

/// Inserts or updates a GitHub-managed worktree record.
///
/// # Errors
/// Returns an error if validation or persistence fails.
#[tauri::command]
pub async fn github_record_managed_worktree(
    input: GitHubManagedWorktreeRecord,
    state: State<'_, GitHubState>,
) -> Result<GitHubManagedWorktreeRecord, String> {
    state.record_managed_worktree(input).await
}

/// Deletes a GitHub-managed worktree record by `(repo_key, worktree_path)`.
///
/// # Errors
/// Returns an error if validation or deletion fails.
#[tauri::command]
pub async fn github_delete_managed_worktree_record(
    repo_key: String,
    worktree_path: String,
    state: State<'_, GitHubState>,
) -> Result<u64, String> {
    state
        .delete_managed_worktree_record(&repo_key, &worktree_path)
        .await
}
