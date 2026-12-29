//! Project-scoped history and archive operations for Codex. Discovery never loads a transcript.
//! Preview is available on linked worktrees; execution additionally requires directory authorization.
use super::native_session_reader::NativeHistoryPage;
#[cfg(not(feature = "mac-app-store"))]
use super::native_session_reader::ensure_discovery_workspace;
use crate::AppState;
use crate::code_view::review::ReviewState;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

#[cfg(not(feature = "mac-app-store"))]
mod protocol;

// Keep provider observations and local state writes ordered with archive actions in this process.
#[cfg(not(feature = "mac-app-store"))]
pub(super) static ARCHIVE_SYNC: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexSessionTarget {
    pub provider_session_id: String,
    pub profile: String,
    pub cwd: String,
    pub worktree_path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexSessionSummary {
    #[serde(flatten)]
    pub(super) target: CodexSessionTarget,
    branch: Option<String>,
    pub(super) title: String,
    updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) provider_created_at: Option<i64>,
    #[cfg(not(feature = "mac-app-store"))]
    #[serde(skip)]
    archived: Option<bool>,
    #[cfg(not(feature = "mac-app-store"))]
    #[serde(skip)]
    predates_checkout: bool,
    source: String,
    busy: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiscoveryPage {
    sessions: Vec<CodexSessionSummary>,
    next_cursor: Option<String>,
}

#[cfg(feature = "mac-app-store")]
const RESTRICTED: &str =
    "sandbox_restricted::Native Codex history is unavailable in the Mac App Store edition.";

#[cfg(not(feature = "mac-app-store"))]
mod local {
    use super::{
        AppHandle, AppState, CodexSessionSummary, CodexSessionTarget, DiscoveryPage, ReviewState,
        protocol,
    };
    use crate::commands::agent_cli_driver::ensure_remote_ai_allowed;
    use crate::commands::local_agent_sessions::{ProjectScope, engine_profile, project_scope};
    use crate::commands::native_session_reader::bounded_text;
    use std::path::{Path, PathBuf};

    pub(super) async fn scope(
        app: &AppHandle,
        review: &ReviewState,
        state: &AppState,
        project_path: &str,
    ) -> Result<ProjectScope, String> {
        // App Server may perform its own startup network activity. In offline/restricted
        // mode callers render local SQLite records only and no process is launched.
        ensure_remote_ai_allowed(&state.store, None).await?;
        let root = authorized_dir(app, review, project_path)?;
        tokio::task::spawn_blocking(move || project_scope(&root))
            .await
            .map_err(|_| "project_unavailable::Could not read the project worktrees.")?
    }

    pub(super) fn authorized_dir(
        app: &AppHandle,
        review: &ReviewState,
        path: &str,
    ) -> Result<PathBuf, String> {
        if !Path::new(path).is_absolute() {
            return Err("directory_unavailable::An absolute local directory is required.".into());
        }
        let authorized = review.authorized_project_root(app, Some(path))
            .ok_or("project_unauthorized::Open the original worktree in Code before continuing this session.")?;
        if !authorized.is_dir() {
            return Err(
                "directory_unavailable::The original directory is no longer available.".into(),
            );
        }
        Ok(authorized)
    }

    pub(super) fn profile(expected: Option<&str>) -> Result<String, String> {
        let profile = engine_profile("codex");
        if expected.is_some_and(|value| value != profile) {
            return Err(
                "profile_mismatch::This session belongs to a different local Codex profile.".into(),
            );
        }
        Ok(profile)
    }

    pub(super) fn validate_cursor(cursor: Option<&str>) -> Result<(), String> {
        if cursor.is_some_and(|v| v.is_empty() || v.len() > 4096) {
            return Err("invalid_input::Invalid Codex pagination cursor.".into());
        }
        Ok(())
    }

    pub(super) fn summary(
        scope: &ProjectScope,
        thread: protocol::Thread,
        profile: &str,
    ) -> Option<CodexSessionSummary> {
        let source = thread.source.as_str()?;
        if thread.ephemeral
            || !protocol::SOURCES.contains(&source)
            || uuid::Uuid::parse_str(&thread.id).is_err()
        {
            return None;
        }
        let tree = scope.match_cwd(&thread.cwd)?;
        let title = thread
            .name
            .as_deref()
            .filter(|name| !name.trim().is_empty())
            .or_else(|| thread.preview.lines().find(|line| !line.trim().is_empty()))
            .unwrap_or("Codex");
        let updated = chrono::DateTime::from_timestamp(thread.updated_at, 0)?;
        let provider_created_at = thread
            .created_at
            .and_then(|seconds| seconds.checked_mul(1000));
        let archived = thread.archived(Path::new(profile));
        Some(CodexSessionSummary {
            target: CodexSessionTarget {
                provider_session_id: thread.id,
                profile: profile.into(),
                cwd: thread.cwd.to_str()?.to_owned(),
                worktree_path: tree.path.to_str()?.to_owned(),
            },
            branch: tree.branch.clone(),
            title: bounded_text(title.trim(), 180),
            updated_at: updated.to_rfc3339(),
            provider_created_at,
            archived,
            predates_checkout: tree.compare_native_age(provider_created_at)
                == Some(std::cmp::Ordering::Less),
            source: source.into(),
            busy: thread.status["type"] == "active",
        })
    }

    pub(super) async fn find_session(
        reader: &mut protocol::Reader,
        scope: &ProjectScope,
        provider_id: &str,
        profile: &str,
    ) -> Result<CodexSessionSummary, String> {
        uuid::Uuid::parse_str(provider_id)
            .map_err(|_| "invalid_input::Invalid native Codex thread ID.")?;
        let thread = reader.metadata(provider_id).await?;
        if thread.id == provider_id
            && let Some(session) = summary(scope, thread, profile)
        {
            return Ok(session);
        }
        Err("session_unavailable::This Codex session is outside the selected project or its directory was removed.".into())
    }

    pub(super) async fn discover(
        reader: &mut protocol::Reader,
        scope: &ProjectScope,
        profile: &str,
        mut cursor: Option<String>,
        limit: usize,
        archived: bool,
    ) -> Result<DiscoveryPage, String> {
        let mut sessions = Vec::new();
        // Keep the provider cursor at the first unconsumed row even if every row matches.
        // Up to 250 summaries are inspected per click; the caller can explicitly continue.
        for _ in 0..5 {
            let page = reader
                .list(cursor.as_deref(), limit - sessions.len(), archived)
                .await?;
            sessions.extend(
                page.data
                    .into_iter()
                    .filter(|thread| {
                        let state = thread.archived(Path::new(profile));
                        if archived {
                            state == Some(true)
                        } else {
                            state.is_none_or(|is_archived| !is_archived)
                        }
                    })
                    .filter_map(|thread| summary(scope, thread, profile)),
            );
            if cursor.is_some() && cursor == page.next_cursor {
                return Err("reader_unavailable::The Codex listing cursor did not advance.".into());
            }
            cursor = page.next_cursor;
            if sessions.len() >= limit || cursor.is_none() {
                break;
            }
        }
        Ok(DiscoveryPage {
            sessions,
            next_cursor: cursor,
        })
    }

    pub(super) fn check_target(
        summary: &CodexSessionSummary,
        target: &CodexSessionTarget,
    ) -> Result<(), String> {
        let actual = &summary.target;
        if summary.predates_checkout {
            return Err(
                "directory_mismatch::The original session predates the current checkout.".into(),
            );
        }
        if Path::new(&actual.cwd)
            .canonicalize()
            .ok()
            .zip(Path::new(&target.cwd).canonicalize().ok())
            .is_none_or(|(left, right)| left != right)
            || Path::new(&target.worktree_path)
                .canonicalize()
                .ok()
                .as_deref()
                != Some(Path::new(&actual.worktree_path))
        {
            return Err("directory_mismatch::The current session directory differs from its saved worktree or original directory.".into());
        }
        if summary.busy {
            return Err(
                "session_busy::Codex reports an active turn. Refresh after it finishes.".into(),
            );
        }
        Ok(())
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn discover_codex_sessions(
    project_path: String,
    cursor: Option<String>,
    limit: Option<usize>,
    archived: Option<bool>,
    workspace_reset_generation: Option<String>,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<DiscoveryPage, String> {
    #[cfg(not(feature = "mac-app-store"))]
    {
        local::validate_cursor(cursor.as_deref())?;
        let generation = workspace_reset_generation.as_deref();
        ensure_discovery_workspace(&state.store, generation).await?;
        let scope = local::scope(&app, &review, &state, &project_path).await?;
        let profile = local::profile(None)?;
        let _sync = ARCHIVE_SYNC.lock().await;
        // A previous discovery or archive operation may have held the lock
        // across reset. Do not start a new Codex process for a retired page.
        ensure_discovery_workspace(&state.store, generation).await?;
        let mut reader = protocol::Reader::open(&profile).await?;
        let archived = archived.unwrap_or(false);
        let page = local::discover(
            &mut reader,
            &scope,
            &profile,
            cursor,
            limit.unwrap_or(50).clamp(1, 50),
            archived,
        )
        .await?;
        let updates = page
            .sessions
            .iter()
            .map(|session| {
                let updated_at = chrono::DateTime::parse_from_rfc3339(&session.updated_at)
                    .map_err(|_| "Invalid native session timestamp.")?
                    .timestamp_millis();
                crate::commands::local_agent_sessions::codex_discovery_update(
                    &scope, session, updated_at,
                )
            })
            .collect::<Result<Vec<_>, _>>()?;
        state
            .store
            .observe_codex_archive_page(updates, archived, generation)
            .await
            .map_err(crate::safe_store_error)?;
        Ok(page)
    }
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (
            project_path,
            cursor,
            limit,
            archived,
            workspace_reset_generation,
            app,
            review,
            state,
        );
        Err(RESTRICTED.into())
    }
}

#[cfg(not(feature = "mac-app-store"))]
pub(super) async fn set_archived(
    app: &AppHandle,
    review: &ReviewState,
    state: &AppState,
    project_path: &str,
    target: &CodexSessionTarget,
    archived: bool,
) -> Result<(), String> {
    let scope = local::scope(app, review, state, project_path).await?;
    let profile = local::profile(Some(&target.profile))?;
    let mut reader = protocol::Reader::open(&profile).await?;
    let actual =
        local::find_session(&mut reader, &scope, &target.provider_session_id, &profile).await?;
    if actual.busy {
        return Err(
            "session_busy::Codex reports an active turn. Refresh after it finishes.".into(),
        );
    }
    if actual.archived != Some(archived) {
        reader
            .set_archived(&target.provider_session_id, archived)
            .await?;
    }
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn read_codex_session_page(
    project_path: String,
    provider_session_id: String,
    profile: String,
    cursor: Option<String>,
    include_tool_items: Option<bool>,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<NativeHistoryPage, String> {
    #[cfg(not(feature = "mac-app-store"))]
    {
        local::validate_cursor(cursor.as_deref())?;
        let scope = local::scope(&app, &review, &state, &project_path).await?;
        let profile = local::profile(Some(&profile))?;
        let mut reader = protocol::Reader::open(&profile).await?;
        local::find_session(&mut reader, &scope, &provider_session_id, &profile).await?;
        let include_tools = include_tool_items.unwrap_or_default();
        match reader
            .turns(&provider_session_id, cursor.as_deref(), include_tools)
            .await
        {
            Err(error) if include_tools && error.starts_with("preview_too_large::") => {
                // A fresh reader starts on a frame boundary after an oversized response.
                drop(reader);
                protocol::Reader::open(&profile)
                    .await?
                    .turns(&provider_session_id, cursor.as_deref(), false)
                    .await
            }
            result => result,
        }
    }
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (
            project_path,
            provider_session_id,
            profile,
            cursor,
            include_tool_items,
            app,
            review,
            state,
        );
        Err(RESTRICTED.into())
    }
}

#[cfg_attr(feature = "mac-app-store", allow(clippy::unused_async))]
pub(crate) async fn validate_for_execution(
    app: &AppHandle,
    review: &ReviewState,
    state: &AppState,
    project_path: &str,
    session: &CodexSessionTarget,
) -> Result<(), String> {
    #[cfg(not(feature = "mac-app-store"))]
    {
        let scope = local::scope(app, review, state, project_path).await?;
        local::authorized_dir(app, review, &session.cwd)?;
        let profile = local::profile(Some(&session.profile))?;
        let mut reader = protocol::Reader::open(&profile).await?;
        let actual =
            local::find_session(&mut reader, &scope, &session.provider_session_id, &profile)
                .await?;
        local::check_target(&actual, session)
    }
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (app, review, state, project_path, session);
        Err(RESTRICTED.into())
    }
}

#[tauri::command]
pub(crate) async fn validate_codex_session_execution(
    project_path: String,
    session: CodexSessionTarget,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    validate_for_execution(&app, &review, &state, &project_path, &session).await
}

#[cfg(all(test, not(feature = "mac-app-store")))]
mod tests {
    use super::*;
    use crate::commands::local_agent_sessions::project_scope;
    use serde_json::json;
    use std::path::Path;

    fn thread(cwd: &Path, id: &str) -> protocol::Thread {
        serde_json::from_value(json!({
            "id":id,"cwd":cwd,"name":null,"preview":"first line\nsecond line",
            "updatedAt":1_800_000_000,"source":"exec","status":{"type":"notLoaded"}
        }))
        .unwrap()
    }

    #[test]
    fn only_matching_local_threads_produce_scoped_summaries() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        let child = project.join("apps/frontend");
        let adjacent = root.path().join("project-copy");
        for path in [&child, &adjacent] {
            std::fs::create_dir_all(path).unwrap();
        }
        git2::Repository::init(&project).unwrap();
        let nested = project.join("vendor/project");
        git2::Repository::init(&nested).unwrap();
        let scope = project_scope(&project).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let summary = local::summary(&scope, thread(&child, &id), "profile").unwrap();
        assert_eq!(summary.title, "first line");
        assert_eq!(summary.target.cwd, child.to_str().unwrap());
        assert_eq!(
            Path::new(&summary.target.worktree_path),
            project.canonicalize().unwrap()
        );
        assert_eq!(summary.source, "exec");
        assert!(!summary.busy);
        let mut dated = thread(&child, &id);
        dated.created_at = Some(1);
        let old = local::summary(&scope, dated, "profile").unwrap();
        assert_eq!(old.provider_created_at, Some(1000));
        if old.predates_checkout {
            assert!(
                local::check_target(&old, &old.target)
                    .unwrap_err()
                    .starts_with("directory_mismatch")
            );
        }
        assert!(local::summary(&scope, thread(&adjacent, &id), "profile").is_none());
        assert!(local::summary(&scope, thread(&nested, &id), "profile").is_none());
        let mut ephemeral = thread(&child, &id);
        ephemeral.ephemeral = true;
        assert!(local::summary(&scope, ephemeral, "profile").is_none());
        let mut worker = thread(&child, &id);
        worker.source = json!({"subAgent":"review"});
        assert!(local::summary(&scope, worker, "profile").is_none());
    }

    #[test]
    fn execution_requires_both_original_directories_and_no_reported_active_turn() {
        let project = tempfile::tempdir().unwrap();
        let child = project.path().join("nested");
        std::fs::create_dir(&child).unwrap();
        let scope = project_scope(project.path()).unwrap();
        let mut summary = local::summary(
            &scope,
            thread(&child, &uuid::Uuid::new_v4().to_string()),
            "profile",
        )
        .unwrap();
        let mut target = summary.target.clone();
        assert!(local::check_target(&summary, &target).is_ok());
        target.cwd = target.worktree_path.clone();
        assert!(
            local::check_target(&summary, &target)
                .unwrap_err()
                .starts_with("directory_mismatch")
        );
        target = summary.target.clone();
        target.worktree_path = target.cwd.clone();
        assert!(
            local::check_target(&summary, &target)
                .unwrap_err()
                .starts_with("directory_mismatch")
        );
        summary.busy = true;
        assert!(
            local::check_target(&summary, &summary.target)
                .unwrap_err()
                .starts_with("session_busy")
        );
        summary.busy = false;
        std::fs::remove_dir(child).unwrap();
        assert!(
            local::check_target(&summary, &summary.target)
                .unwrap_err()
                .starts_with("directory_mismatch")
        );
    }
}
