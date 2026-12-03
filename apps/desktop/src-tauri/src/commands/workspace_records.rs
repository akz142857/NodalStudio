//! Unified sync-ready workspace records commands backed by `LocalSnapshotStore`.

use serde::{Deserialize, Serialize};
use snapshot_store::{LocalSnapshotStore, UpsertWorkspaceRecord, WorkspaceRecord};
use tauri::State;

use crate::{
    AppState,
    connection_sync::{
        entity_codec::{GLOBAL_NOTE_ENTITY_TYPE, GLOBAL_NOTE_RECORD_KEY, GLOBAL_NOTE_SCOPE_KEY},
        folder::FolderRuntime,
    },
    safe_store_error,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListWorkspaceRecordsInput {
    entity_type: Option<String>,
    scope_key: Option<String>,
    #[serde(default)]
    include_deleted: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteWorkspaceRecordInput {
    entity_type: String,
    scope_key: String,
    record_key: String,
    workspace_id: Option<String>,
}

#[tauri::command]
pub(crate) async fn list_workspace_records(
    input: ListWorkspaceRecordsInput,
    state: State<'_, AppState>,
) -> Result<Vec<WorkspaceRecord>, String> {
    let rows = state
        .store
        .list_workspace_records(
            input.entity_type.as_deref(),
            input.scope_key.as_deref(),
            input.include_deleted,
        )
        .await
        .map_err(safe_store_error)?;
    Ok(rows
        .into_iter()
        .filter(|row| row.entity_type != super::search_aliases::ENTITY)
        .collect())
}

#[tauri::command]
pub(crate) async fn upsert_workspace_record(
    input: UpsertWorkspaceRecord,
    state: State<'_, AppState>,
) -> Result<WorkspaceRecord, String> {
    if input.entity_type == super::search_aliases::ENTITY {
        return Err("Use the dedicated personal search alias commands.".into());
    }
    state
        .store
        .upsert_workspace_record(&input)
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn batch_upsert_workspace_records(
    records: Vec<UpsertWorkspaceRecord>,
    state: State<'_, AppState>,
) -> Result<usize, String> {
    if records
        .iter()
        .any(|record| record.entity_type == super::search_aliases::ENTITY)
    {
        return Err("Use the dedicated personal search alias commands.".into());
    }
    state
        .store
        .batch_upsert_workspace_records(&records)
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn delete_workspace_record(
    input: DeleteWorkspaceRecordInput,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    if input.entity_type == super::search_aliases::ENTITY {
        return Err("Use the dedicated personal search alias commands.".into());
    }
    state
        .store
        .delete_workspace_record(
            &input.entity_type,
            &input.scope_key,
            &input.record_key,
            input.workspace_id.as_deref(),
        )
        .await
        .map_err(safe_store_error)
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GlobalNote {
    markdown: String,
    version: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GlobalNoteSave {
    note: GlobalNote,
    conflict: bool,
}

#[derive(Deserialize, Serialize)]
struct GlobalNotePayload {
    markdown: String,
}

async fn read_global_note(store: &LocalSnapshotStore) -> Result<GlobalNote, String> {
    let records = store
        .list_workspace_records(
            Some(GLOBAL_NOTE_ENTITY_TYPE),
            Some(GLOBAL_NOTE_SCOPE_KEY),
            true,
        )
        .await
        .map_err(safe_store_error)?;
    let Some(record) = records.into_iter().find(|record| {
        record.workspace_id == "personal" && record.record_key == GLOBAL_NOTE_RECORD_KEY
    }) else {
        return Ok(GlobalNote::default());
    };
    if record.deleted_at.is_some() {
        return Ok(GlobalNote {
            markdown: String::new(),
            version: record.version,
        });
    }
    let payload: GlobalNotePayload = serde_json::from_str(&record.payload_json)
        .map_err(|_| "The Markdown note could not be read.".to_owned())?;
    Ok(GlobalNote {
        markdown: payload.markdown,
        version: record.version,
    })
}

#[tauri::command]
pub(crate) async fn get_global_note(state: State<'_, AppState>) -> Result<GlobalNote, String> {
    read_global_note(&state.store).await
}

#[tauri::command]
pub(crate) async fn save_global_note(
    markdown: String,
    expected_version: i64,
    state: State<'_, AppState>,
    folder: State<'_, FolderRuntime>,
) -> Result<GlobalNoteSave, String> {
    let _write = folder.lock_note_write().await;
    save_note(&state.store, markdown, expected_version).await
}

async fn save_note(
    store: &LocalSnapshotStore,
    markdown: String,
    expected_version: i64,
) -> Result<GlobalNoteSave, String> {
    let current = read_global_note(store).await?;
    if current.markdown == markdown {
        return Ok(GlobalNoteSave {
            note: current,
            conflict: false,
        });
    }
    if current.version != expected_version {
        return Ok(GlobalNoteSave {
            note: current,
            conflict: true,
        });
    }
    let payload = GlobalNotePayload { markdown };
    let payload_json = serde_json::to_string(&payload)
        .map_err(|_| "The Markdown note could not be saved.".to_owned())?;
    let record = store
        .upsert_workspace_record(&UpsertWorkspaceRecord {
            id: None,
            entity_type: GLOBAL_NOTE_ENTITY_TYPE.to_owned(),
            scope_key: GLOBAL_NOTE_SCOPE_KEY.to_owned(),
            record_key: GLOBAL_NOTE_RECORD_KEY.to_owned(),
            workspace_id: None,
            owner_id: None,
            visibility: None,
            status: None,
            payload_json,
            external_ref_json: None,
        })
        .await
        .map_err(safe_store_error)?;
    Ok(GlobalNoteSave {
        note: GlobalNote {
            markdown: payload.markdown,
            version: record.version,
        },
        conflict: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn global_note_rejects_a_save_based_on_an_older_version() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let saved = save_note(&store, "# First".to_owned(), 0).await.unwrap();
        assert_eq!(saved.note.version, 1);
        let stale = save_note(&store, "# Stale".to_owned(), 0).await.unwrap();
        assert!(stale.conflict);
        assert_eq!(stale.note.markdown, "# First");
        let cleared = save_note(&store, String::new(), 1).await.unwrap();
        assert_eq!(cleared.note.version, 2);
        assert!(read_global_note(&store).await.unwrap().markdown.is_empty());
    }

    #[tokio::test]
    async fn global_note_keeps_its_version_after_a_synced_deletion() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let first = save_note(&store, "Before deletion".into(), 0)
            .await
            .unwrap();
        store
            .delete_workspace_record(
                GLOBAL_NOTE_ENTITY_TYPE,
                GLOBAL_NOTE_SCOPE_KEY,
                GLOBAL_NOTE_RECORD_KEY,
                None,
            )
            .await
            .unwrap();
        let deleted = read_global_note(&store).await.unwrap();
        assert!(deleted.markdown.is_empty());
        assert_eq!(deleted.version, first.note.version + 1);
        let stale = save_note(&store, "Unsaved draft".into(), first.note.version)
            .await
            .unwrap();
        assert!(stale.conflict);
        let restored = save_note(&store, "Unsaved draft".into(), deleted.version)
            .await
            .unwrap();
        assert!(!restored.conflict);
        assert_eq!(restored.note.version, deleted.version + 1);
    }
}
