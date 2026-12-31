//! User-triggered review reads and single-attempt writes.
use super::{
    GitHubClient, GitHubState, State, ensure_online, resolve_account_and_token,
    run_with_account_token,
};
use crate::github::client::reviews::{ReviewAction, ReviewSnapshot, ReviewTarget};

/// Loads the current PR without consulting the task cache.
///
/// # Errors
/// Returns a structured error when offline, inaccessible, or out of date.
#[tauri::command]
pub async fn github_review_snapshot(
    input: ReviewTarget,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<ReviewSnapshot, String> {
    let _access = state.begin_operation().await?;
    ensure_online(&app_state)?;
    let client = GitHubClient::new(state.http_client()?);
    let (_, snapshot) = run_with_account_token(
        &state,
        &input.host,
        input.account_id.as_deref(),
        false,
        |account, token| {
            let input = &input;
            let client = &client;
            async move { client.review_snapshot(input, &account, &token).await }
        },
    )
    .await?;
    Ok(snapshot)
}

/// Checks the exact account and PR again before sending the approved action.
///
/// # Errors
/// Returns a structured error if the review changed, the operation was denied
/// or the remote outcome could not be verified.
#[tauri::command]
pub async fn github_submit_review_action(
    input: ReviewTarget,
    action: ReviewAction,
    state: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
) -> Result<(), String> {
    let _access = state.begin_operation().await?;
    ensure_online(&app_state)?;
    // Do not replay a write on auth errors. Refreshing the review can renew the account.
    let (account, token, _) =
        resolve_account_and_token(&state, &input.host, input.account_id.as_deref(), false).await?;
    let client = GitHubClient::new(state.http_client()?);
    let current = client.review_snapshot(&input, &account, &token).await?;
    ensure_online(&app_state)?;
    let result = client
        .submit_review_action(&input, &current, &action, &token)
        .await;
    let _ = state
        .clear_http_cache_for_repo(&account.id, &input.host, &input.owner, &input.repo)
        .await;
    result
}
