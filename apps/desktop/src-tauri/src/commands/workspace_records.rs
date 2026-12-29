//! Unified sync-ready workspace records commands backed by `LocalSnapshotStore`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use snapshot_store::{LocalSnapshotStore, UpsertWorkspaceRecord, WorkspaceRecord};
use tauri::State;

use crate::{
    AppState,
    connection_sync::{
        entity_codec::{
            GLOBAL_NOTE_ALIAS_PREFIX, GLOBAL_NOTE_ENTITY_TYPE, GLOBAL_NOTE_SCOPE_KEY,
            LEGACY_GLOBAL_NOTE_IDS, global_note_id_for_record_key, global_note_record_key,
            valid_global_note_alias,
        },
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
pub(crate) async fn workspace_reset_generation(
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    state
        .store
        .workspace_reset_generation()
        .await
        .map_err(safe_store_error)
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
    workspace_reset_generation: Option<String>,
    state: State<'_, AppState>,
) -> Result<WorkspaceRecord, String> {
    if input.entity_type == super::search_aliases::ENTITY {
        return Err("Use the dedicated personal search alias commands.".into());
    }
    state
        .store
        .upsert_webview_record(&input, workspace_reset_generation.as_deref())
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn batch_upsert_workspace_records(
    records: Vec<UpsertWorkspaceRecord>,
    workspace_reset_generation: Option<String>,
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
        .batch_upsert_webview_records(&records, workspace_reset_generation.as_deref())
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn delete_workspace_record(
    input: DeleteWorkspaceRecordInput,
    workspace_reset_generation: Option<String>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    if input.entity_type == super::search_aliases::ENTITY {
        return Err("Use the dedicated personal search alias commands.".into());
    }
    state
        .store
        .delete_webview_record(
            &input.entity_type,
            &input.scope_key,
            &input.record_key,
            input.workspace_id.as_deref(),
            workspace_reset_generation.as_deref(),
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    number: Option<u32>,
}

const GLOBAL_NOTE_CREATE_LIMIT: usize = 3;
const GLOBAL_NOTE_MAX_NUMBER: u32 = 1_000_000;
// A synced status keeps both the Markdown and the removal visible to devices that never saw the note.
const NOTE_REMOVED_PREFIX: &str = "note-removed/";

fn is_removed_note(record: &WorkspaceRecord) -> bool {
    record.status.starts_with(NOTE_REMOVED_PREFIX)
}

#[derive(Serialize)]
pub(crate) struct GlobalNoteEntry {
    id: String,
    alias: Option<String>,
    number: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemovedGlobalNote {
    #[serde(flatten)]
    note: GlobalNoteEntry,
    undo_token: String,
    removed_at: String,
}

#[derive(Deserialize, Serialize)]
struct NoteAliasPayload {
    alias: String,
}

async fn note_inventory(
    store: &LocalSnapshotStore,
) -> Result<(Vec<GlobalNoteEntry>, Vec<RemovedGlobalNote>), String> {
    let records = store
        .list_workspace_records(
            Some(GLOBAL_NOTE_ENTITY_TYPE),
            Some(GLOBAL_NOTE_SCOPE_KEY),
            false,
        )
        .await
        .map_err(safe_store_error)?;
    let mut entries = BTreeMap::from([("first", None)]);
    let mut aliases = BTreeMap::new();
    for record in records
        .iter()
        .filter(|record| record.workspace_id == "personal")
    {
        if let Some(id) = global_note_id_for_record_key(&record.record_key) {
            entries.insert(id, Some(record));
        } else if let Some(id) = record
            .record_key
            .strip_prefix(GLOBAL_NOTE_ALIAS_PREFIX)
            .and_then(global_note_id_for_record_key)
            && let Ok(payload) = serde_json::from_str::<NoteAliasPayload>(&record.payload_json)
            && !payload.alias.is_empty()
            && valid_global_note_alias(&payload.alias)
        {
            aliases.insert(id, payload.alias);
        }
    }
    let mut entries = entries.into_iter().collect::<Vec<_>>();
    entries.sort_unstable_by_key(|(id, _)| (id.starts_with("note-"), *id));
    let mut notes = Vec::new();
    let mut removed = Vec::new();
    for (index, (id, record)) in entries.into_iter().enumerate() {
        let number = record
            .and_then(|record| serde_json::from_str::<GlobalNotePayload>(&record.payload_json).ok())
            .and_then(|payload| payload.number)
            .filter(|number| (1..=GLOBAL_NOTE_MAX_NUMBER).contains(number))
            .unwrap_or_else(|| {
                u32::try_from(index.saturating_add(1))
                    .unwrap_or(GLOBAL_NOTE_MAX_NUMBER)
                    .min(GLOBAL_NOTE_MAX_NUMBER)
            });
        let note = GlobalNoteEntry {
            id: id.to_owned(),
            alias: aliases.remove(id),
            number,
        };
        if let Some(record) = record.filter(|record| is_removed_note(record)) {
            removed.push(RemovedGlobalNote {
                note,
                undo_token: record.status.clone(),
                removed_at: record.updated_at.clone(),
            });
        } else {
            notes.push(note);
        }
    }
    removed.sort_unstable_by(|a, b| (&b.removed_at, &b.note.id).cmp(&(&a.removed_at, &a.note.id)));
    Ok((notes, removed))
}

async fn list_note_entries(store: &LocalSnapshotStore) -> Result<Vec<GlobalNoteEntry>, String> {
    Ok(note_inventory(store).await?.0)
}

#[tauri::command]
pub(crate) async fn list_removed_global_notes(
    state: State<'_, AppState>,
) -> Result<Vec<RemovedGlobalNote>, String> {
    Ok(note_inventory(&state.store).await?.1)
}

#[tauri::command]
pub(crate) async fn list_global_notes(
    state: State<'_, AppState>,
) -> Result<Vec<GlobalNoteEntry>, String> {
    list_note_entries(&state.store).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GlobalNoteCreation {
    notes: Vec<GlobalNoteEntry>,
    created_id: Option<String>,
}

// Factory reset holds the same folder gate through commit, so a verified
// writer cannot cross a reset boundary between reading and saving a note.
async fn lock_current_note<'a>(
    folder: &'a FolderRuntime,
    store: &LocalSnapshotStore,
    expected: Option<&str>,
) -> Result<tokio::sync::MutexGuard<'a, ()>, String> {
    let write = folder.lock_note_write().await;
    let current = store
        .workspace_reset_generation()
        .await
        .map_err(safe_store_error)?;
    if current.as_deref() != expected {
        return Err(safe_store_error(
            snapshot_store::SnapshotStoreError::StaleWorkspace,
        ));
    }
    Ok(write)
}

#[tauri::command]
pub(crate) async fn create_global_note(
    markdown: Option<String>,
    state: State<'_, AppState>,
    folder: State<'_, FolderRuntime>,
    workspace_reset_generation: Option<String>,
) -> Result<GlobalNoteCreation, String> {
    let _write =
        lock_current_note(&folder, &state.store, workspace_reset_generation.as_deref()).await?;
    create_note_with_text(&state.store, markdown.unwrap_or_default()).await
}

#[cfg(test)]
pub(crate) async fn create_note(store: &LocalSnapshotStore) -> Result<GlobalNoteCreation, String> {
    create_note_with_text(store, String::new()).await
}

async fn create_note_with_text(
    store: &LocalSnapshotStore,
    markdown: String,
) -> Result<GlobalNoteCreation, String> {
    let (mut notes, removed) = note_inventory(store).await?;
    if notes.len() >= GLOBAL_NOTE_CREATE_LIMIT {
        return Ok(GlobalNoteCreation {
            notes,
            created_id: None,
        });
    }
    let next_time = notes
        .last()
        .and_then(|note| note.id.strip_prefix("note-"))
        .and_then(|value| value.split_once('-'))
        .and_then(|(time, _)| time.parse::<i64>().ok())
        .map_or(0, |time| (time + 1).min(9_999_999_999_999));
    let time = chrono::Utc::now().timestamp_millis().max(next_time);
    let id = format!("note-{time:013}-{}", uuid::Uuid::new_v4().simple());
    let highest_number = notes
        .iter()
        .chain(removed.iter().map(|entry| &entry.note))
        .map(|note| note.number)
        .max()
        .unwrap_or(0);
    let mut candidates = if highest_number + 5 <= GLOBAL_NOTE_MAX_NUMBER {
        highest_number + 1..=highest_number + 5
    } else {
        1..=5
    };
    let number = candidates
        .find(|number| {
            notes
                .iter()
                .all(|note| (note.number - 1) % 5 != (number - 1) % 5)
        })
        .ok_or_else(|| "Could not allocate a Markdown note number.".to_owned())?;
    write_note_record(store, &id, markdown, Some(number)).await?;
    notes.push(GlobalNoteEntry {
        id: id.clone(),
        alias: None,
        number,
    });
    Ok(GlobalNoteCreation {
        notes,
        created_id: Some(id),
    })
}

#[tauri::command]
pub(crate) async fn set_global_note_alias(
    id: String,
    alias: String,
    state: State<'_, AppState>,
    folder: State<'_, FolderRuntime>,
    workspace_reset_generation: Option<String>,
) -> Result<Option<String>, String> {
    let _write =
        lock_current_note(&folder, &state.store, workspace_reset_generation.as_deref()).await?;
    save_note_alias(&state.store, &id, &alias).await
}

pub(crate) async fn save_note_alias(
    store: &LocalSnapshotStore,
    id: &str,
    alias: &str,
) -> Result<Option<String>, String> {
    let key = global_note_record_key(id).ok_or_else(|| "Invalid Markdown note ID.".to_owned())?;
    let alias = alias.trim();
    if !valid_global_note_alias(alias) {
        return Err("Invalid Markdown note name.".to_owned());
    }
    let notes = list_note_entries(store).await?;
    let note = notes
        .iter()
        .find(|note| note.id == id)
        .ok_or_else(|| "The Markdown note no longer exists.".to_owned())?;
    let next = (!alias.is_empty()).then(|| alias.to_owned());
    if note.alias != next {
        let payload = serde_json::to_string(&NoteAliasPayload {
            alias: alias.to_owned(),
        })
        .map_err(|_| "The Markdown note name could not be saved.".to_owned())?;
        write_personal_note_record(
            store,
            &format!("{GLOBAL_NOTE_ALIAS_PREFIX}{key}"),
            payload,
            None,
        )
        .await?;
    }
    Ok(next)
}

async fn read_global_note(store: &LocalSnapshotStore, id: &str) -> Result<GlobalNote, String> {
    let key = global_note_record_key(id).ok_or_else(|| "Invalid Markdown note ID.".to_owned())?;
    let record = find_note_record(store, key).await?;
    decode_note_record(record.as_ref())
}

async fn find_note_record(
    store: &LocalSnapshotStore,
    key: &str,
) -> Result<Option<WorkspaceRecord>, String> {
    let records = store
        .list_workspace_records(
            Some(GLOBAL_NOTE_ENTITY_TYPE),
            Some(GLOBAL_NOTE_SCOPE_KEY),
            true,
        )
        .await
        .map_err(safe_store_error)?;
    Ok(records
        .into_iter()
        .find(|record| record.workspace_id == "personal" && record.record_key == key))
}

fn decode_note_record(record: Option<&WorkspaceRecord>) -> Result<GlobalNote, String> {
    let Some(record) = record else {
        return Ok(GlobalNote::default());
    };
    if record.deleted_at.is_some() || is_removed_note(record) {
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GlobalNoteRemoval {
    notes: Vec<GlobalNoteEntry>,
    undo_token: Option<String>,
}

#[tauri::command]
pub(crate) async fn remove_global_note(
    id: String,
    state: State<'_, AppState>,
    folder: State<'_, FolderRuntime>,
    workspace_reset_generation: Option<String>,
) -> Result<GlobalNoteRemoval, String> {
    let _write =
        lock_current_note(&folder, &state.store, workspace_reset_generation.as_deref()).await?;
    remove_note(&state.store, &id).await
}

pub(crate) async fn remove_note(
    store: &LocalSnapshotStore,
    id: &str,
) -> Result<GlobalNoteRemoval, String> {
    let key = global_note_record_key(id).ok_or_else(|| "Invalid Markdown note ID.".to_owned())?;
    let existing = find_note_record(store, key).await?;
    let live = existing
        .as_ref()
        .filter(|record| record.deleted_at.is_none());
    let undo_token = if live.is_some_and(is_removed_note) || (live.is_none() && id != "first") {
        None
    } else {
        let mut payload = live.map_or_else(
            || r#"{"markdown":""}"#.to_owned(),
            |record| record.payload_json.clone(),
        );
        if let Ok(serde_json::Value::Object(mut object)) = serde_json::from_str(&payload)
            && !object.contains_key("number")
            && let Some(note) = list_note_entries(store)
                .await?
                .into_iter()
                .find(|note| note.id == id)
        {
            object.insert("number".into(), note.number.into());
            payload = serde_json::Value::Object(object).to_string();
        }
        let token = format!("{NOTE_REMOVED_PREFIX}{}", uuid::Uuid::new_v4());
        write_personal_note_record(store, key, payload, Some(&token)).await?;
        Some(token)
    };
    Ok(GlobalNoteRemoval {
        notes: list_note_entries(store).await?,
        undo_token,
    })
}

#[tauri::command]
pub(crate) async fn undo_global_note_removal(
    id: String,
    undo_token: String,
    state: State<'_, AppState>,
    folder: State<'_, FolderRuntime>,
    workspace_reset_generation: Option<String>,
) -> Result<Vec<GlobalNoteEntry>, String> {
    let _write =
        lock_current_note(&folder, &state.store, workspace_reset_generation.as_deref()).await?;
    restore_note(&state.store, &id, &undo_token).await?;
    list_note_entries(&state.store).await
}

pub(crate) async fn restore_note(
    store: &LocalSnapshotStore,
    id: &str,
    undo_token: &str,
) -> Result<(), String> {
    let key = global_note_record_key(id).ok_or_else(|| "Invalid Markdown note ID.".to_owned())?;
    let record = find_note_record(store, key).await?;
    let Some(record) = record.filter(|record| {
        record.deleted_at.is_none() && record.status == undo_token && is_removed_note(record)
    }) else {
        return Err("The removal can no longer be undone.".to_owned());
    };
    write_personal_note_record(store, key, record.payload_json, None).await?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn get_global_note(
    slot: Option<String>,
    state: State<'_, AppState>,
) -> Result<GlobalNote, String> {
    read_global_note(&state.store, slot.as_deref().unwrap_or("first")).await
}

#[tauri::command]
pub(crate) async fn save_global_note(
    markdown: String,
    expected_version: i64,
    slot: Option<String>,
    state: State<'_, AppState>,
    folder: State<'_, FolderRuntime>,
    workspace_reset_generation: Option<String>,
) -> Result<GlobalNoteSave, String> {
    let _write =
        lock_current_note(&folder, &state.store, workspace_reset_generation.as_deref()).await?;
    save_note(
        &state.store,
        slot.as_deref().unwrap_or("first"),
        markdown,
        expected_version,
    )
    .await
}

async fn save_note(
    store: &LocalSnapshotStore,
    id: &str,
    markdown: String,
    expected_version: i64,
) -> Result<GlobalNoteSave, String> {
    let key = global_note_record_key(id).ok_or_else(|| "Invalid Markdown note ID.".to_owned())?;
    let record = find_note_record(store, key).await?;
    if record
        .as_ref()
        .is_some_and(|record| record.deleted_at.is_none() && is_removed_note(record))
    {
        return Err("The Markdown note was removed.".to_owned());
    }
    let current = decode_note_record(record.as_ref())?;
    if current.version == 0 && !LEGACY_GLOBAL_NOTE_IDS.contains(&id) {
        return Err("Create the Markdown note before saving it.".to_owned());
    }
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
    let stored_number = record
        .as_ref()
        .and_then(|record| serde_json::from_str::<GlobalNotePayload>(&record.payload_json).ok())
        .and_then(|payload| payload.number);
    let number = match stored_number {
        Some(number) => Some(number),
        None => list_note_entries(store)
            .await?
            .iter()
            .find(|note| note.id == id)
            .map(|note| note.number),
    };
    let note = write_note_record(store, key, markdown, number).await?;
    Ok(GlobalNoteSave {
        note,
        conflict: false,
    })
}

async fn write_note_record(
    store: &LocalSnapshotStore,
    key: &str,
    markdown: String,
    number: Option<u32>,
) -> Result<GlobalNote, String> {
    let payload = GlobalNotePayload { markdown, number };
    let payload_json = serde_json::to_string(&payload)
        .map_err(|_| "The Markdown note could not be saved.".to_owned())?;
    let record = write_personal_note_record(store, key, payload_json, None).await?;
    Ok(GlobalNote {
        markdown: payload.markdown,
        version: record.version,
    })
}

async fn write_personal_note_record(
    store: &LocalSnapshotStore,
    key: &str,
    payload_json: String,
    status: Option<&str>,
) -> Result<WorkspaceRecord, String> {
    store
        .upsert_workspace_record(&UpsertWorkspaceRecord {
            id: None,
            entity_type: GLOBAL_NOTE_ENTITY_TYPE.to_owned(),
            scope_key: GLOBAL_NOTE_SCOPE_KEY.to_owned(),
            record_key: key.to_owned(),
            workspace_id: None,
            owner_id: None,
            visibility: None,
            status: status.map(str::to_owned),
            payload_json,
            external_ref_json: None,
        })
        .await
        .map_err(safe_store_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn global_note_waiting_for_a_reset_cannot_recreate_a_version_zero_draft() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let folder = FolderRuntime::default();
        let reset = crate::connection_sync::folder::prepare_factory_reset(&folder, &store)
            .await
            .unwrap();
        let waiting = lock_current_note(&folder, &store, None);
        tokio::pin!(waiting);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(20), &mut waiting)
                .await
                .is_err()
        );
        store.factory_reset().await.unwrap();
        reset.finish().await;
        assert!(waiting.await.is_err());
        let generation = store.workspace_reset_generation().await.unwrap().unwrap();
        let _guard = lock_current_note(&folder, &store, Some(&generation))
            .await
            .unwrap();
        assert_eq!(read_global_note(&store, "first").await.unwrap().version, 0);
        assert!(
            !save_note(&store, "first", "new".into(), 0)
                .await
                .unwrap()
                .conflict
        );
    }

    #[tokio::test]
    async fn global_note_removal_and_undo_keep_content_and_alias() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let removal = remove_note(&store, "first").await.unwrap();
        assert!(removal.notes.is_empty());
        restore_note(&store, "first", &removal.undo_token.unwrap())
            .await
            .unwrap();

        let version = read_global_note(&store, "first").await.unwrap().version;
        save_note(&store, "first", "# Draft".into(), version)
            .await
            .unwrap();
        save_note_alias(&store, "first", "Plan").await.unwrap();
        let removal = remove_note(&store, "first").await.unwrap();
        assert!(removal.notes.is_empty());
        let deleted_version = read_global_note(&store, "first").await.unwrap().version;
        assert!(
            save_note(&store, "first", "Stale editor".into(), deleted_version)
                .await
                .is_err()
        );
        let token = removal.undo_token.unwrap();
        let (_, deleted) = note_inventory(&store).await.unwrap();
        assert_eq!(deleted.len(), 1);
        assert_eq!(deleted[0].undo_token, token);
        assert_eq!(deleted[0].note.number, 1);
        assert_eq!(deleted[0].note.alias.as_deref(), Some("Plan"));
        restore_note(&store, "first", &token).await.unwrap();
        assert!(note_inventory(&store).await.unwrap().1.is_empty());
        assert!(restore_note(&store, "first", &token).await.is_err());
        assert_eq!(
            read_global_note(&store, "first").await.unwrap().markdown,
            "# Draft"
        );
        assert_eq!(
            list_note_entries(&store).await.unwrap()[0].alias.as_deref(),
            Some("Plan")
        );
    }

    #[tokio::test]
    async fn global_note_recovery_saves_the_text_and_preserves_sibling_numbers() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let second = create_note(&store).await.unwrap().created_id.unwrap();
        let third = create_note(&store).await.unwrap().created_id.unwrap();
        let removed = remove_note(&store, &second).await.unwrap();
        assert_eq!(removed.notes[1].id, third);
        assert_eq!(removed.notes[1].number, 3);
        let recovery = create_note_with_text(&store, "Recovered draft".into())
            .await
            .unwrap();
        let id = recovery.created_id.unwrap();
        assert_eq!(recovery.notes[2].number, 4);
        assert_eq!(
            read_global_note(&store, &id).await.unwrap().markdown,
            "Recovered draft"
        );
    }

    #[tokio::test]
    async fn global_note_creation_stops_at_three_without_dropping_existing_notes() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let initial = list_note_entries(&store).await.unwrap();
        assert_eq!(initial.len(), 1);
        assert_eq!(initial[0].id, "first");
        save_note(&store, "third", "Existing content".into(), 0)
            .await
            .unwrap();
        let third = create_note(&store).await.unwrap().created_id.unwrap();
        let note = read_global_note(&store, &third).await.unwrap();
        assert!(note.markdown.is_empty());
        assert_eq!(note.version, 1);
        let limited = create_note(&store).await.unwrap();
        assert!(limited.created_id.is_none());
        let ids: Vec<_> = limited.notes.iter().map(|note| note.id.as_str()).collect();
        assert_eq!(ids, ["first", "third", &third]);
        let existing = "note-9999999999999-00000000000000000000000000000004";
        write_note_record(&store, existing, "Existing fourth note".into(), None)
            .await
            .unwrap();
        let limited = create_note(&store).await.unwrap();
        assert!(limited.created_id.is_none());
        assert_eq!(limited.notes.last().unwrap().id, existing);
        assert_eq!(
            read_global_note(&store, existing).await.unwrap().markdown,
            "Existing fourth note"
        );
        assert_eq!(
            read_global_note(&store, "third").await.unwrap().markdown,
            "Existing content"
        );
    }

    #[tokio::test]
    async fn global_note_alias_changes_only_the_display_name() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let content = save_note(&store, "first", "# Draft".into(), 0)
            .await
            .unwrap()
            .note;
        assert_eq!(
            save_note_alias(&store, "first", "  Plan  ")
                .await
                .unwrap()
                .as_deref(),
            Some("Plan")
        );
        assert_eq!(
            list_note_entries(&store).await.unwrap()[0].alias.as_deref(),
            Some("Plan")
        );
        let after = read_global_note(&store, "first").await.unwrap();
        assert_eq!(
            (after.markdown, after.version),
            (content.markdown, content.version)
        );
        assert_eq!(save_note_alias(&store, "first", " ").await.unwrap(), None);
        assert_eq!(list_note_entries(&store).await.unwrap()[0].alias, None);
    }

    #[tokio::test]
    async fn global_note_rejects_a_save_based_on_an_older_version() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let slot = "first";
        let saved = save_note(&store, slot, "# First".to_owned(), 0)
            .await
            .unwrap();
        assert_eq!(saved.note.version, 1);
        let stale = save_note(&store, slot, "# Stale".to_owned(), 0)
            .await
            .unwrap();
        assert!(stale.conflict);
        assert_eq!(stale.note.markdown, "# First");
        let cleared = save_note(&store, slot, String::new(), 1).await.unwrap();
        assert_eq!(cleared.note.version, 2);
        assert!(
            read_global_note(&store, slot)
                .await
                .unwrap()
                .markdown
                .is_empty()
        );
    }

    #[tokio::test]
    async fn global_note_keeps_its_version_after_a_synced_deletion() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let slot = "first";
        let first = save_note(&store, slot, "Before deletion".into(), 0)
            .await
            .unwrap();
        store
            .delete_workspace_record(
                GLOBAL_NOTE_ENTITY_TYPE,
                GLOBAL_NOTE_SCOPE_KEY,
                global_note_record_key(slot).unwrap(),
                None,
            )
            .await
            .unwrap();
        let deleted = read_global_note(&store, slot).await.unwrap();
        assert!(deleted.markdown.is_empty());
        assert_eq!(deleted.version, first.note.version + 1);
        let stale = save_note(&store, slot, "Unsaved draft".into(), first.note.version)
            .await
            .unwrap();
        assert!(stale.conflict);
        let restored = save_note(&store, slot, "Unsaved draft".into(), deleted.version)
            .await
            .unwrap();
        assert!(!restored.conflict);
        assert_eq!(restored.note.version, deleted.version + 1);
    }

    #[tokio::test]
    async fn first_note_can_be_saved_again_after_soft_removal_and_tombstone() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let slot = "first";
        let _initial = save_note(&store, slot, "Initial".into(), 0).await.unwrap();
        let _removed = remove_note(&store, slot).await.unwrap();
        store
            .delete_workspace_record(
                GLOBAL_NOTE_ENTITY_TYPE,
                GLOBAL_NOTE_SCOPE_KEY,
                global_note_record_key(slot).unwrap(),
                None,
            )
            .await
            .unwrap();
        let current = read_global_note(&store, slot).await.unwrap();
        let saved = save_note(&store, slot, "Fresh note".into(), current.version)
            .await
            .unwrap();
        assert!(!saved.conflict);
        assert_eq!(saved.note.markdown, "Fresh note");
    }
}
