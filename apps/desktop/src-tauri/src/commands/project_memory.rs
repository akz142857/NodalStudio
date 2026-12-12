use serde::Deserialize;
use snapshot_store::{LocalSnapshotStore, project_memory::ProjectMemoryEntry};
use tauri::{AppHandle, Manager};

use crate::{AppState, code_view::review::ReviewState, safe_store_error};

use super::local_agent_sessions::repository_for;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveProjectMemory {
    project_root: String,
    source_session_id: String,
    kind: String,
    text: String,
    scope_path: String,
    tags: String,
    supersedes_id: Option<String>,
}

fn safe_scope(path: &str) -> bool {
    path.is_empty()
        || path.split('/').all(|part| {
            !part.is_empty() && !matches!(part, "." | "..") && !part.contains(['\\', ':', '\0'])
        })
}

fn matches_scope(scope: &str, path: &str) -> bool {
    safe_scope(scope)
        && safe_scope(path)
        && (path == scope
            || path
                .strip_prefix(scope)
                .is_some_and(|suffix| suffix.starts_with('/')))
}

pub(super) async fn applicable(
    store: &LocalSnapshotStore,
    repository_id: &str,
    paths: &[String],
) -> Result<Vec<ProjectMemoryEntry>, String> {
    Ok(store
        .list_project_memory(repository_id, true)
        .await
        .map_err(safe_store_error)?
        .into_iter()
        .filter(|entry| {
            entry.scope_path.is_empty()
                || paths
                    .iter()
                    .any(|path| matches_scope(&entry.scope_path, path))
        })
        .collect())
}

pub(super) fn render(entries: &[ProjectMemoryEntry]) -> String {
    entries
        .iter()
        .map(|entry| {
            format!(
                "- [{} / {}] {}",
                entry.kind,
                entry.id,
                super::agent_handoffs::quote(&entry.text)
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[tauri::command]
pub(crate) async fn list_agent_project_memory(
    app: AppHandle,
    project_root: String,
) -> Result<Vec<ProjectMemoryEntry>, String> {
    let repository = repository_for(&app, &app.state::<ReviewState>(), &project_root)?;
    app.state::<AppState>()
        .store
        .list_project_memory(&repository, false)
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn save_agent_project_memory(
    app: AppHandle,
    input: SaveProjectMemory,
) -> Result<ProjectMemoryEntry, String> {
    let repository = repository_for(&app, &app.state::<ReviewState>(), &input.project_root)?;
    let state = app.state::<AppState>();
    let source = state
        .store
        .local_agent_session(&repository, &input.source_session_id)
        .await
        .map_err(safe_store_error)?
        .ok_or("The source conversation is unavailable in this project.")?;
    let scope_path = input.scope_path.trim();
    let text = input.text.trim();
    if !matches!(
        input.kind.as_str(),
        "decision" | "constraint" | "convention" | "pointer"
    ) || text.is_empty()
        || text.chars().count() > 280
        || input.tags.len() > 256
        || scope_path.len() > 512
        || !safe_scope(scope_path)
    {
        return Err("Use a short confirmed entry and, optionally, a project-relative path.".into());
    }
    if [&input.text, &input.scope_path, &input.tags]
        .iter()
        .any(|value| super::agent_handoffs::redact(value) != value.as_str())
    {
        return Err("Remove credentials from the project memory entry before saving.".into());
    }
    let entry = ProjectMemoryEntry {
        id: uuid::Uuid::new_v4().to_string(),
        repository_id: repository,
        kind: input.kind,
        text: text.to_owned(),
        scope_path: scope_path.to_owned(),
        tags: input.tags,
        source_session_id: source.local_session_id,
        source_available: true,
        status: "active".into(),
        supersedes_id: input.supersedes_id,
        confirmed_at: chrono::Utc::now().timestamp_millis(),
    };
    state
        .store
        .insert_project_memory(&entry)
        .await
        .map_err(safe_store_error)?;
    Ok(entry)
}

#[tauri::command]
pub(crate) async fn revoke_agent_project_memory(
    app: AppHandle,
    project_root: String,
    memory_id: String,
) -> Result<(), String> {
    let repository = repository_for(&app, &app.state::<ReviewState>(), &project_root)?;
    app.state::<AppState>()
        .store
        .revoke_project_memory(&repository, &memory_id)
        .await
        .map_err(safe_store_error)
}

#[test]
fn scoped_memory_requires_normalized_relative_components() {
    assert!(matches_scope("src", "src"));
    assert!(matches_scope("src", "src/模块/file.rs"));
    for path in [
        "src2/lib",
        "src/../other",
        "src//lib",
        "src/./lib",
        "src/a\\b",
        "/src",
    ] {
        assert!(!matches_scope("src", path));
    }
    assert!(!matches_scope("src/..", "src/../lib"));
}
