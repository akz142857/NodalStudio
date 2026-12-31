//! Tauri IPC commands for GitHub accounts, `OAuth` Device Flow, repository bindings, tasks, mutations, and managed worktrees.

pub mod reviews;

use chrono::Utc;
use serde::Deserialize;
use tauri::State;
use zeroize::Zeroizing;

use super::{
    cache::GitHubState,
    client::{
        CreateDraftPrParams, GitHubClient, ListTasksParams, PostPrCommentInput, TaskDetailParams,
        TaskStatusParams,
        diagnostics::{DiagnosticInput, DiagnosticReport},
        packaging::{PackagingInput, PackagingStatus},
    },
    credentials, oauth,
    types::{
        ERR_OAUTH_UNCONFIGURED, ERR_OFFLINE, ERR_SSO_REQUIRED, ERR_UNAUTHENTICATED, ERR_VALIDATION,
        GitHubAccountSource, GitHubAccountSummary, GitHubCommentItem, GitHubDraftPrResult,
        GitHubManagedWorktreeRecord, GitHubOAuthPollResponse, GitHubOAuthStartResponse,
        GitHubRepoBinding, GitHubTaskDetail, GitHubTaskItem, GitHubTaskKind,
        GitHubTaskListResponse, GitHubTaskStatusSnapshot, github_err, make_account_id,
        normalize_host,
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
    #[serde(default)]
    pub cache_only: bool,
    #[serde(default)]
    pub background: bool,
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
    #[serde(default)]
    pub cache_only: bool,
    #[serde(default)]
    pub background: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub struct TaskStatusInput {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub kind: GitHubTaskKind,
    pub number: u64,
    pub account_id: Option<String>,
    pub known_head_sha: Option<String>,
    #[serde(default)]
    pub include_checks: bool,
    #[serde(default)]
    pub force_refresh: bool,
    #[serde(default)]
    pub cache_only: bool,
    #[serde(default)]
    pub background: bool,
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

fn ensure_online(app_state: &crate::AppState) -> Result<(), String> {
    if *app_state.subscribe_offline().borrow() {
        return Err(github_err(
            ERR_OFFLINE,
            "Offline mode is enabled. Disable offline mode in Settings to connect to GitHub.",
        ));
    }
    Ok(())
}

fn has_err_code(err: &str, code: &str) -> bool {
    err.strip_prefix(code)
        .is_some_and(|rest| rest.starts_with("::"))
}

async fn resolve_account_only(
    state: &GitHubState,
    host: &str,
    account_id: Option<&str>,
) -> Result<GitHubAccountSummary, String> {
    let clean_host = normalize_host(host)?;
    let requested_id = account_id.map(str::trim).filter(|id| !id.is_empty());

    if let Some(id) = requested_id {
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
        return Ok(found);
    }

    let saved = state.list_accounts().await?;
    saved
        .into_iter()
        .find(|acct| acct.host.eq_ignore_ascii_case(&clean_host))
        .ok_or_else(|| {
            github_err(
                ERR_UNAUTHENTICATED,
                format!("No GitHub account is connected for {clean_host}. Sign in to continue."),
            )
        })
}

async fn load_fresh_token(
    state: &GitHubState,
    account: &GitHubAccountSummary,
    background: bool,
) -> Result<Zeroizing<String>, String> {
    let loaded = match account.source {
        GitHubAccountSource::GhCli => {
            credentials::load_gh_cli_token(&account.host, &account.login).await
        }
        GitHubAccountSource::Pat | GitHubAccountSource::Oauth => {
            credentials::load_token(&account.id).await
        }
    };
    match loaded {
        Ok(token) => {
            state
                .put_cached_token(&account.id, account.source, &token)
                .await;
            Ok(token)
        }
        Err(err) => {
            if background {
                state.record_auth_failure(&account.id).await;
            }
            Err(err)
        }
    }
}

async fn resolve_account_and_token(
    state: &GitHubState,
    host: &str,
    account_id: Option<&str>,
    background: bool,
) -> Result<(GitHubAccountSummary, Zeroizing<String>, bool), String> {
    let clean_host = normalize_host(host)?;
    let requested_id = account_id.map(str::trim).filter(|id| !id.is_empty());

    let account = match resolve_account_only(state, &clean_host, requested_id).await {
        Ok(found) => found,
        Err(err) if requested_id.is_none() && !background => {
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
            matched.ok_or(err)?
        }
        Err(err) => return Err(err),
    };

    if let Some(cached_token) = state.get_cached_token(&account.id).await {
        return Ok((account, cached_token, true));
    }

    if background && state.is_in_auth_cooldown(&account.id).await {
        return Err(github_err(
            ERR_UNAUTHENTICATED,
            "Background GitHub sync paused until authentication is refreshed.",
        ));
    }

    let token = load_fresh_token(state, &account, background).await?;
    Ok((account, token, false))
}

async fn run_with_account_token<T, F, Fut>(
    state: &GitHubState,
    host: &str,
    account_id: Option<&str>,
    background: bool,
    mut op: F,
) -> Result<(GitHubAccountSummary, T), String>
where
    F: FnMut(GitHubAccountSummary, Zeroizing<String>) -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let (account, token, from_token_cache) =
        resolve_account_and_token(state, host, account_id, background).await?;
    match op(account.clone(), token).await {
        Ok(value) => Ok((account, value)),
        Err(err) => {
            let is_unauth = has_err_code(&err, ERR_UNAUTHENTICATED);
            let is_sso = has_err_code(&err, ERR_SSO_REQUIRED);
            if is_unauth || is_sso {
                if background {
                    state.record_auth_failure(&account.id).await;
                } else {
                    state.invalidate_cached_token(&account.id).await;
                }
                if !background && from_token_cache && is_unauth {
                    let fresh_token = load_fresh_token(state, &account, false).await?;
                    match op(account.clone(), fresh_token).await {
                        Ok(value) => return Ok((account, value)),
                        Err(retry_err) => {
                            if has_err_code(&retry_err, ERR_UNAUTHENTICATED)
                                || has_err_code(&retry_err, ERR_SSO_REQUIRED)
                            {
                                state.invalidate_cached_token(&account.id).await;
                            }
                            return Err(retry_err);
                        }
                    }
                }
            }
            Err(err)
        }
    }
}

/// Lists all locally known GitHub accounts.
///
/// # Errors
/// Returns an error if the local cache cannot be read.
#[tauri::command]
pub async fn github_list_accounts(
    state: State<'_, GitHubState>,
) -> Result<Vec<GitHubAccountSummary>, String> {
    let _access = state.begin_operation().await?;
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
    let _access = state.begin_operation().await?;
    let detected = credentials::detect_gh_cli_accounts().await?;
    let mut persisted = Vec::with_capacity(detected.len());
    for mut account in detected {
        if let Ok(Some(existing)) = state.get_account(&account.id).await
            && account.avatar_url.is_none()
        {
            account.avatar_url = existing.avatar_url;
        }
        state.upsert_account(&account).await?;
        state.invalidate_cached_token(&account.id).await;
        state.clear_auth_cooldown(&account.id).await;
        persisted.push(account);
    }
    Ok(persisted)
}

// Both callers hold the reset read guard and account mutation lock through
// the main-store transition protecting a replacement token from retries.
pub(super) async fn persist_login(
    state: &GitHubState,
    store: &snapshot_store::LocalSnapshotStore,
    summary: &GitHubAccountSummary,
    secret: &Zeroizing<String>,
    save: impl Future<Output = Result<(), String>>,
) -> Result<(), String> {
    let staged = store
        .stage_github_credential_write(&summary.id)
        .await
        .map_err(crate::safe_store_error)?;
    save.await?;
    state.invalidate_cached_token(&summary.id).await;
    state.upsert_account(summary).await?;
    if staged && let Err(err) = store.confirm_github_credential_write(&summary.id).await {
        // The pending ID is still durable, even if cache cleanup fails here.
        let _ = state.remove_account(&summary.id).await;
        return Err(crate::safe_store_error(err));
    }
    state
        .put_cached_token(&summary.id, summary.source, secret)
        .await;
    let _ = state.clear_http_cache_for_account(&summary.id).await;
    Ok(())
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
    let _access = state.begin_operation().await?;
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

    let _change = state.account_mutations.lock().await;
    persist_login(
        &state,
        &app_state.store,
        &summary,
        &secret,
        credentials::save_token(&summary.id, secret.as_str()),
    )
    .await?;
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
    app_state: State<'_, crate::AppState>,
) -> Result<(), String> {
    let _access = state.begin_operation().await?;
    let _change = state.account_mutations.lock().await;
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
    if needs_keychain_delete {
        app_state
            .store
            .forget_github_credential(trimmed)
            .await
            .map_err(crate::safe_store_error)?;
    }
    state.invalidate_cached_token(trimmed).await;
    state.clear_auth_cooldown(trimmed).await;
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
    oauth::start(
        &state,
        &clean_host,
        &resolved_client_id,
        client.oauth_start(&clean_host, &resolved_client_id),
    )
    .await
}

/// Polls GitHub `OAuth` Device Flow authorization and persists the account + keyring token upon completion.
///
/// # Errors
/// Returns a structured network, validation or keychain error.
#[tauri::command]
pub async fn github_oauth_poll(
    attempt_id: uuid::Uuid,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitHubOAuthPollResponse, String> {
    let client = GitHubClient::new(state.http_client()?);
    oauth::poll(
        &state,
        &app_state.store,
        attempt_id,
        async |host, client_id, code| {
            ensure_online(&app_state)?;
            client.oauth_poll(host, client_id, code).await
        },
        async |host, token| {
            ensure_online(&app_state)?;
            client.get_viewer(host, token).await
        },
        credentials::save_token,
    )
    .await
}

/// Cancels one device authorization or reports its actual committed result.
///
/// # Errors
/// Returns the original error if the authorization has already failed.
#[tauri::command]
pub async fn github_oauth_cancel(
    attempt_id: uuid::Uuid,
    state: State<'_, GitHubState>,
) -> Result<GitHubOAuthPollResponse, String> {
    state.oauth.cancel(attempt_id).await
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
    let _access = state.begin_operation().await?;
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
    let _access = state.begin_operation().await?;
    state.set_repo_binding(input).await
}

/// Lists GitHub issues and/or pull requests for a repository with `ETag` caching.
///
/// # Errors
/// Returns a structured GitHub error if offline, unauthenticated, SSO-blocked, rate-limited, cache-missed, or network-failed.
#[tauri::command]
pub async fn github_list_tasks(
    input: ListTasksInput,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitHubTaskListResponse, String> {
    let _access = state.begin_operation().await?;
    let client = GitHubClient::new(state.http_client()?);
    let params = ListTasksParams {
        host: input.host.clone(),
        owner: input.owner,
        repo: input.repo,
        filter: input.filter.unwrap_or_else(|| "needs_action".to_owned()),
        state: input.state.unwrap_or_else(|| "open".to_owned()),
        query: input.query,
        page: input.page.unwrap_or(1),
        per_page: input.per_page.unwrap_or(30),
        force_refresh: input.force_refresh,
        cache_only: input.cache_only,
    };
    if input.cache_only {
        let account =
            resolve_account_only(&state, &input.host, input.account_id.as_deref()).await?;
        let dummy_token = Zeroizing::new(String::new());
        return client
            .list_tasks(
                &state,
                &account.id,
                &dummy_token,
                Some(&account.login),
                &params,
            )
            .await;
    }

    ensure_online(&app_state)?;
    let state_ref = &*state;
    let (_, response) = run_with_account_token(
        state_ref,
        &input.host,
        input.account_id.as_deref(),
        input.background,
        |account, token| {
            let client = &client;
            let params = &params;
            async move {
                client
                    .list_tasks(state_ref, &account.id, &token, Some(&account.login), params)
                    .await
            }
        },
    )
    .await?;
    Ok(response)
}

/// Fetches full details for a single GitHub issue or pull request.
///
/// # Errors
/// Returns a structured GitHub error if offline, unauthenticated, SSO-blocked, rate-limited, cache-missed, or network-failed.
#[tauri::command]
pub async fn github_get_task_detail(
    input: TaskDetailInput,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitHubTaskDetail, String> {
    let _access = state.begin_operation().await?;
    let client = GitHubClient::new(state.http_client()?);
    let params = TaskDetailParams {
        host: input.host.clone(),
        owner: input.owner,
        repo: input.repo,
        kind: input.kind,
        number: input.number,
        force_refresh: input.force_refresh,
        cache_only: input.cache_only,
    };
    if input.cache_only {
        let account =
            resolve_account_only(&state, &input.host, input.account_id.as_deref()).await?;
        let dummy_token = Zeroizing::new(String::new());
        return client
            .get_task_detail(&state, &account.id, &dummy_token, &params)
            .await;
    }

    ensure_online(&app_state)?;
    let state_ref = &*state;
    let (_, detail) = run_with_account_token(
        state_ref,
        &input.host,
        input.account_id.as_deref(),
        input.background,
        |account, token| {
            let client = &client;
            let params = &params;
            async move {
                client
                    .get_task_detail(state_ref, &account.id, &token, params)
                    .await
            }
        },
    )
    .await?;
    Ok(detail)
}

/// Fetches a lightweight status snapshot for a single GitHub issue or pull request.
///
/// # Errors
/// Returns a structured GitHub error if offline, unauthenticated, SSO-blocked, rate-limited, cache-missed, or network-failed.
#[tauri::command]
pub async fn github_get_task_status(
    input: TaskStatusInput,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitHubTaskStatusSnapshot, String> {
    let _access = state.begin_operation().await?;
    let client = GitHubClient::new(state.http_client()?);
    let params = TaskStatusParams {
        host: input.host.clone(),
        owner: input.owner,
        repo: input.repo,
        kind: input.kind,
        number: input.number,
        known_head_sha: input.known_head_sha,
        include_checks: input.include_checks,
        force_refresh: input.force_refresh,
        cache_only: input.cache_only,
    };
    if input.cache_only {
        let account =
            resolve_account_only(&state, &input.host, input.account_id.as_deref()).await?;
        let dummy_token = Zeroizing::new(String::new());
        return client
            .get_task_status(&state, &account.id, &dummy_token, &params)
            .await;
    }

    ensure_online(&app_state)?;
    let state_ref = &*state;
    let (_, snapshot) = run_with_account_token(
        state_ref,
        &input.host,
        input.account_id.as_deref(),
        input.background,
        |account, token| {
            let client = &client;
            let params = &params;
            async move {
                client
                    .get_task_status(state_ref, &account.id, &token, params)
                    .await
            }
        },
    )
    .await?;
    Ok(snapshot)
}

/// Loads failure evidence on demand. The client never takes a URL from the webview.
///
/// # Errors
/// Returns an error if the selected PR, commit or check no longer matches.
#[tauri::command]
pub async fn github_diagnose_check(
    input: DiagnosticInput,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<DiagnosticReport, String> {
    let _access = state.begin_operation().await?;
    ensure_online(&app_state)?;
    let client = GitHubClient::new(state.http_client()?);
    let (_, report) = run_with_account_token(
        &state,
        &input.host,
        input.account_id.as_deref(),
        false,
        |_, token| {
            let input = &input;
            let client = &client;
            async move { client.diagnose_check(input, &token).await }
        },
    )
    .await?;
    Ok(report)
}

/// Reads the configured workflow and artifacts for a linked PR's merge commit.
///
/// # Errors
/// Returns a structured GitHub error if the repository or Actions data is unavailable.
#[tauri::command]
pub async fn github_get_packaging_status(
    input: PackagingInput,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<PackagingStatus, String> {
    let _access = state.begin_operation().await?;
    let client = GitHubClient::new(state.http_client()?);
    if input.cache_only {
        let account =
            resolve_account_only(&state, &input.host, input.account_id.as_deref()).await?;
        return client
            .get_packaging_status(&state, &account.id, &Zeroizing::new(String::new()), &input)
            .await;
    }
    ensure_online(&app_state)?;
    let state_ref = &*state;
    let (_, status) = run_with_account_token(
        state_ref,
        &input.host,
        input.account_id.as_deref(),
        input.background,
        |account, token| {
            let client = &client;
            let input = &input;
            async move {
                client
                    .get_packaging_status(state_ref, &account.id, &token, input)
                    .await
            }
        },
    )
    .await?;
    Ok(status)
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
    let _access = state.begin_operation().await?;
    ensure_online(&app_state)?;
    let client = GitHubClient::new(state.http_client()?);
    let (account, updated) = run_with_account_token(
        &state,
        &input.host,
        input.account_id.as_deref(),
        false,
        |_account, token| {
            let client = &client;
            let host = &input.host;
            let owner = &input.owner;
            let repo = &input.repo;
            let assignees = &input.assignees;
            let number = input.number;
            async move {
                client
                    .assign_issue(host, owner, repo, number, assignees, &token)
                    .await
            }
        },
    )
    .await?;
    let _ = state
        .clear_http_cache_for_repo(&account.id, &input.host, &input.owner, &input.repo)
        .await;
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
    let _access = state.begin_operation().await?;
    ensure_online(&app_state)?;
    let params = CreateDraftPrParams {
        host: input.host.clone(),
        owner: input.owner,
        repo: input.repo,
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
    };
    let client = GitHubClient::new(state.http_client()?);
    let (account, result) = run_with_account_token(
        &state,
        &input.host,
        input.account_id.as_deref(),
        false,
        |_account, token| {
            let client = &client;
            let params = &params;
            async move { client.create_draft_pull(params, &token).await }
        },
    )
    .await?;
    let _ = state
        .clear_http_cache_for_repo(&account.id, &params.host, &params.owner, &params.repo)
        .await;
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
    let _access = state.begin_operation().await?;
    ensure_online(&app_state)?;
    let client = GitHubClient::new(state.http_client()?);
    let (account, comment) = run_with_account_token(
        &state,
        &input.host,
        input.account_id.as_deref(),
        false,
        |_account, token| {
            let client = &client;
            let input = &input;
            let app_state = &app_state;
            async move {
                client
                    .post_pr_summary_comment(input, &token, || ensure_online(app_state))
                    .await
            }
        },
    )
    .await?;
    let _ = state
        .clear_http_cache_for_repo(&account.id, &input.host, &input.owner, &input.repo)
        .await;
    Ok(comment)
}

#[cfg(not(feature = "mac-app-store"))]
pub(crate) async fn verify_merged_pull(
    state: &GitHubState,
    target: &super::client::closeout::MergedPull,
) -> Result<(GitHubAccountSummary, String), String> {
    let client = GitHubClient::new(state.http_client()?);
    run_with_account_token(
        state,
        &target.host,
        target.account_id.as_deref(),
        false,
        |account, token| {
            let client = &client;
            async move {
                client
                    .verify_merged_pull(state, &account.id, &token, target)
                    .await
            }
        },
    )
    .await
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
    let _access = state.begin_operation().await?;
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
    let _access = state.begin_operation().await?;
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
    let _access = state.begin_operation().await?;
    state
        .delete_managed_worktree_record(&repo_key, &worktree_path)
        .await
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use super::*;

    #[tokio::test]
    async fn resolve_account_only_and_cached_token_cooldown_work_offline() {
        let dir = tempfile::tempdir().unwrap();
        let state = GitHubState::new(dir.path());
        let account = GitHubAccountSummary {
            id: "pat:github.com:alice".into(),
            host: "github.com".into(),
            login: "alice".into(),
            source: GitHubAccountSource::Pat,
            scopes: vec!["repo".into()],
            avatar_url: None,
            updated_at: "2026-12-06T00:00:00Z".into(),
        };
        state.upsert_account(&account).await.unwrap();

        // resolve_account_only works offline and validates host match.
        let found = resolve_account_only(&state, "GitHub.com", None)
            .await
            .unwrap();
        assert_eq!(found.id, account.id);
        let mismatch = resolve_account_only(&state, "git.corp.internal", Some(&account.id))
            .await
            .unwrap_err();
        assert!(mismatch.starts_with("validation::"));

        // Cached token hit returns immediately without touching keychain.
        let cached_secret = Zeroizing::new("ghp_cached".to_owned());
        state
            .put_cached_token(&account.id, account.source, &cached_secret)
            .await;
        let (acct, tok, from_cache) =
            resolve_account_and_token(&state, "github.com", Some(&account.id), true)
                .await
                .unwrap();
        assert_eq!(acct.id, account.id);
        assert_eq!(tok.as_str(), "ghp_cached");
        assert!(from_cache);

        // Background auth failure evicts cached token, sets cooldown, and does not retry.
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);
        let bg_err = run_with_account_token(
            &state,
            "github.com",
            Some(&account.id),
            true,
            |_acct, _tok| {
                calls_clone.fetch_add(1, Ordering::SeqCst);
                async { Err::<(), String>(github_err(ERR_UNAUTHENTICATED, "bad credentials")) }
            },
        )
        .await
        .unwrap_err();
        assert!(bg_err.starts_with("unauthenticated::"));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(state.get_cached_token(&account.id).await.is_none());
        assert!(state.is_in_auth_cooldown(&account.id).await);

        // Subsequent background call short-circuits in cooldown without touching keychain.
        let paused = resolve_account_and_token(&state, "github.com", Some(&account.id), true)
            .await
            .unwrap_err();
        assert!(paused.starts_with("unauthenticated::"));
        assert!(paused.contains("paused"));

        // Foreground SSO error invalidates cached token without retrying.
        state
            .put_cached_token(&account.id, account.source, &cached_secret)
            .await;
        let sso_calls = Arc::new(AtomicUsize::new(0));
        let sso_calls_clone = Arc::clone(&sso_calls);
        let sso_err = run_with_account_token(
            &state,
            "github.com",
            Some(&account.id),
            false,
            |_acct, _tok| {
                sso_calls_clone.fetch_add(1, Ordering::SeqCst);
                async { Err::<(), String>(github_err(ERR_SSO_REQUIRED, "SAML SSO required")) }
            },
        )
        .await
        .unwrap_err();
        assert!(sso_err.starts_with("sso_required::"));
        assert_eq!(sso_calls.load(Ordering::SeqCst), 1);
        assert!(state.get_cached_token(&account.id).await.is_none());
        assert!(!state.is_in_auth_cooldown(&account.id).await);
    }
}
