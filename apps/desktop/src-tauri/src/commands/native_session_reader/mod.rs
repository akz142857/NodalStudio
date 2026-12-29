//! Device-local discovery and read-only history for external agent sessions.
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::{AppState, code_view::review::ReviewState};

#[cfg(not(feature = "mac-app-store"))]
mod antigravity;
#[cfg(not(feature = "mac-app-store"))]
mod claude;
#[cfg(not(feature = "mac-app-store"))]
pub(super) mod images;

#[cfg(not(feature = "mac-app-store"))]
use super::local_agent_sessions::{
    ProjectScope, authorized_root, engine_profile, external_discovery_update, project_scope,
};
#[cfg(not(feature = "mac-app-store"))]
use snapshot_store::local_agent_sessions::LocalAgentSession;
#[cfg(not(feature = "mac-app-store"))]
use std::path::{Path, PathBuf};

#[derive(Serialize)]
pub(crate) struct NativePreviewItem {
    pub(super) id: String,
    pub(super) role: &'static str,
    pub(super) text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) images: Vec<Option<String>>,
}

#[derive(Serialize)]
pub(crate) struct NativePreviewTurn {
    pub(super) id: String,
    pub(super) items: Vec<NativePreviewItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) codex: Option<CodexPreviewMeta>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexPreviewMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) client_message_id: Option<String>,
    pub(super) status: Option<String>,
    pub(super) phases: std::collections::HashMap<String, String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) tool_activities: Vec<super::agent_cli_driver::AgentCliToolActivity>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeHistoryPage {
    pub(super) turns: Vec<NativePreviewTurn>,
    pub(super) next_cursor: Option<String>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ExternalEngine {
    ClaudeCode,
    Antigravity,
}

#[cfg(not(feature = "mac-app-store"))]
impl ExternalEngine {
    fn id(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude_code",
            Self::Antigravity => "antigravity",
        }
    }
}

#[cfg(not(feature = "mac-app-store"))]
pub(super) struct ExternalSession {
    pub(super) id: String,
    pub(super) cwd: PathBuf,
    pub(super) title: String,
    pub(super) updated_at: i64,
    pub(super) created_at: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExternalDiscoveryPage {
    count: usize,
    next_cursor: Option<String>,
}

#[cfg(feature = "mac-app-store")]
const RESTRICTED: &str =
    "sandbox_restricted::Native history is unavailable in the Mac App Store edition.";
#[cfg(not(feature = "mac-app-store"))]
const SESSION_UNAVAILABLE: &str =
    "session_unavailable::This native conversation is unavailable in the selected project.";
#[cfg(not(feature = "mac-app-store"))]
const PAGE_SIZE: usize = 50;
#[cfg(not(feature = "mac-app-store"))]
const MAX_MESSAGE_CHARS: usize = 32_768;

#[cfg(not(feature = "mac-app-store"))]
pub(super) fn bounded_text(value: &str, limit: usize) -> String {
    if let Some((end, _)) = value.char_indices().nth(limit) {
        format!("{}…", &value[..end])
    } else {
        value.to_owned()
    }
}

#[cfg(not(feature = "mac-app-store"))]
pub(super) async fn reader_scope(
    app: &AppHandle,
    review: &ReviewState,
    state: &AppState,
    project_path: &str,
) -> Result<ProjectScope, String> {
    super::agent_cli_driver::ensure_remote_ai_allowed(&state.store, None).await?;
    let root = authorized_root(app, review, project_path)?;
    tokio::task::spawn_blocking(move || project_scope(&root))
        .await
        .map_err(|_| "project_unavailable::Could not read the project worktrees.")?
}

#[cfg(not(feature = "mac-app-store"))]
fn validate_cursor(cursor: Option<&str>) -> Result<(), String> {
    if cursor.is_some_and(|value| value.is_empty() || value.len() > 4096) {
        return Err("invalid_input::Invalid native history cursor.".into());
    }
    Ok(())
}

#[cfg(not(feature = "mac-app-store"))]
fn history_page(
    items: Vec<NativePreviewItem>,
    cursor: Option<&str>,
) -> Result<NativeHistoryPage, String> {
    let mut turns: Vec<NativePreviewTurn> = Vec::new();
    for item in items {
        if item.role == "user" || turns.is_empty() {
            turns.push(NativePreviewTurn {
                id: item.id.clone(),
                items: vec![item],
                codex: None,
            });
        } else if let Some(turn) = turns.last_mut() {
            turn.items.push(item);
        }
    }
    let end = match cursor {
        Some(id) => turns
            .iter()
            .position(|turn| turn.id == id)
            .ok_or("history_changed::This history position changed. Refresh the conversation.")?,
        None => turns.len(),
    };
    let start = end.saturating_sub(12);
    let next_cursor = (start > 0).then(|| turns[start].id.clone());
    let mut page = NativeHistoryPage {
        turns: turns.drain(start..end).collect(),
        next_cursor,
    };
    page.limit_inline_images();
    Ok(page)
}

#[cfg(not(feature = "mac-app-store"))]
impl NativeHistoryPage {
    pub(super) fn limit_inline_images(&mut self) {
        let mut remaining: usize = 16 * 1024 * 1024;
        for image in self
            .turns
            .iter_mut()
            .rev()
            .flat_map(|turn| &mut turn.items)
            .flat_map(|item| &mut item.images)
        {
            if let Some(src) = image.as_ref().filter(|src| src.starts_with("data:")) {
                if let Some(next) = remaining.checked_sub(src.len()) {
                    remaining = next;
                } else {
                    *image = None;
                }
            }
        }
    }
}

// Reject a retired window before launching a reader. The storage transaction
// repeats the check because a reset may commit while a native scan is running.
#[cfg(not(feature = "mac-app-store"))]
pub(super) async fn ensure_discovery_workspace(
    store: &snapshot_store::LocalSnapshotStore,
    generation: Option<&str>,
) -> Result<(), String> {
    let current = store
        .workspace_reset_generation()
        .await
        .map_err(crate::safe_store_error)?;
    if current.as_deref() != generation {
        return Err(crate::safe_store_error(
            snapshot_store::SnapshotStoreError::StaleWorkspace,
        ));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn discover_external_agent_sessions(
    project_path: String,
    engine: ExternalEngine,
    cursor: Option<String>,
    workspace_reset_generation: Option<String>,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<ExternalDiscoveryPage, String> {
    #[cfg(not(feature = "mac-app-store"))]
    {
        validate_cursor(cursor.as_deref())?;
        let generation = workspace_reset_generation.as_deref();
        ensure_discovery_workspace(&state.store, generation).await?;
        let scope = reader_scope(&app, &review, &state, &project_path).await?;
        let profile = engine_profile(engine.id());
        let (updates, next_cursor) = match engine {
            ExternalEngine::ClaudeCode => tokio::task::spawn_blocking(move || {
                let (sessions, next) =
                    claude::discover(Path::new(&profile), &scope, cursor.as_deref())?;
                Ok::<_, String>((discovery_updates(&scope, engine, &profile, sessions), next))
            })
            .await
            .map_err(|_| "reader_unavailable::Could not list Claude Code conversations.")??,
            ExternalEngine::Antigravity => {
                let (sessions, next) = antigravity::discover(&scope, cursor.as_deref()).await?;
                (discovery_updates(&scope, engine, &profile, sessions), next)
            }
        };
        let count = updates.len();
        state
            .store
            .observe_external_agent_page(updates, generation)
            .await
            .map_err(crate::safe_store_error)?;
        Ok(ExternalDiscoveryPage { count, next_cursor })
    }
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (
            project_path,
            engine,
            cursor,
            workspace_reset_generation,
            app,
            review,
            state,
        );
        Err(RESTRICTED.into())
    }
}

#[cfg(not(feature = "mac-app-store"))]
fn discovery_updates(
    scope: &ProjectScope,
    engine: ExternalEngine,
    profile: &str,
    sessions: Vec<ExternalSession>,
) -> Vec<snapshot_store::local_agent_sessions::SessionUpdate> {
    sessions
        .into_iter()
        .filter_map(|session| external_discovery_update(scope, engine.id(), profile, session).ok())
        .collect()
}

#[cfg(not(feature = "mac-app-store"))]
fn binding<'a>(
    scope: &ProjectScope,
    row: &'a LocalAgentSession,
) -> Result<(ExternalEngine, &'a str, &'a Path), String> {
    let engine = match row.engine.as_str() {
        "claude_code" => ExternalEngine::ClaudeCode,
        "antigravity" => ExternalEngine::Antigravity,
        _ => return Err(SESSION_UNAVAILABLE.into()),
    };
    let id = row
        .provider_session_id
        .as_deref()
        .ok_or(SESSION_UNAVAILABLE)?;
    super::agent_cli_driver::validate_provider_session_id(id)?;
    let cwd = Path::new(row.cwd.as_deref().ok_or(SESSION_UNAVAILABLE)?);
    if row.profile != engine_profile(engine.id()) || scope.match_cwd(cwd).is_none() {
        return Err(SESSION_UNAVAILABLE.into());
    }
    Ok((engine, id, cwd))
}

#[cfg(not(feature = "mac-app-store"))]
pub(super) async fn validate_binding(
    scope: &ProjectScope,
    row: &LocalAgentSession,
) -> Result<(), String> {
    let (engine, id, cwd) = binding(scope, row)?;
    match engine {
        ExternalEngine::ClaudeCode => {
            let (profile, id, cwd) = (row.profile.clone(), id.to_owned(), cwd.to_path_buf());
            tokio::task::spawn_blocking(move || claude::find(Path::new(&profile), &id, &cwd))
                .await
                .map_err(|_| SESSION_UNAVAILABLE)??;
        }
        ExternalEngine::Antigravity => antigravity::validate(id, cwd).await?,
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn read_external_agent_session_page(
    project_path: String,
    local_session_id: String,
    cursor: Option<String>,
    app: AppHandle,
    review: State<'_, ReviewState>,
    state: State<'_, AppState>,
) -> Result<NativeHistoryPage, String> {
    #[cfg(not(feature = "mac-app-store"))]
    {
        validate_cursor(cursor.as_deref())?;
        let scope = reader_scope(&app, &review, &state, &project_path).await?;
        let row = state
            .store
            .manageable_local_agent_session(&scope.repository_id, &local_session_id)
            .await
            .map_err(crate::safe_store_error)?
            .ok_or(SESSION_UNAVAILABLE)?;
        let (engine, id, cwd) = binding(&scope, &row)?;
        let items = match engine {
            ExternalEngine::ClaudeCode => {
                let (id, cwd) = (id.to_owned(), cwd.to_path_buf());
                tokio::task::spawn_blocking(move || {
                    let transcript = claude::find(Path::new(&row.profile), &id, &cwd)?;
                    claude::read(&transcript, &id)
                })
                .await
                .map_err(|_| "reader_unavailable::Could not read the Claude Code history.")??
            }
            ExternalEngine::Antigravity => antigravity::read(id, cwd).await?,
        };
        history_page(items, cursor.as_deref())
    }
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (project_path, local_session_id, cursor, app, review, state);
        Err(RESTRICTED.into())
    }
}

#[cfg(all(test, not(feature = "mac-app-store")))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn discovery_preflight_rejects_retired_windows_before_reading_history() {
        let store = snapshot_store::LocalSnapshotStore::open("sqlite::memory:")
            .await
            .unwrap();
        ensure_discovery_workspace(&store, None).await.unwrap();
        for _ in 0..2 {
            let old = store.workspace_reset_generation().await.unwrap();
            store.factory_reset().await.unwrap();
            assert_eq!(
                ensure_discovery_workspace(&store, old.as_deref())
                    .await
                    .unwrap_err(),
                crate::safe_store_error(snapshot_store::SnapshotStoreError::StaleWorkspace)
            );
            let current = store.workspace_reset_generation().await.unwrap().unwrap();
            ensure_discovery_workspace(&store, Some(&current))
                .await
                .unwrap();
        }
    }

    #[test]
    fn older_page_uses_the_first_turn_as_an_anchor_after_new_messages_arrive() {
        let items = |count: usize| {
            (1..=count)
                .flat_map(|turn| {
                    [
                        NativePreviewItem {
                            id: format!("q{turn}"),
                            role: "user",
                            text: "Question".into(),
                            images: Vec::new(),
                        },
                        NativePreviewItem {
                            id: format!("a{turn}"),
                            role: "assistant",
                            text: "Answer".into(),
                            images: Vec::new(),
                        },
                    ]
                })
                .collect()
        };
        let newest = history_page(items(14), None).unwrap();
        assert_eq!(newest.turns.len(), 12);
        assert_eq!(newest.turns[0].id, "q3");
        let older = history_page(items(15), newest.next_cursor.as_deref()).unwrap();
        assert_eq!(older.turns.len(), 2);
        assert_eq!(older.turns[1].id, "q2");
        assert!(older.next_cursor.is_none());
    }
}
