//! Unified sync-ready workspace records commands backed by `LocalSnapshotStore`.

use serde::Deserialize;
use snapshot_store::{UpsertWorkspaceRecord, WorkspaceRecord};
use tauri::State;

use crate::{AppState, safe_store_error};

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
    state
        .store
        .list_workspace_records(
            input.entity_type.as_deref(),
            input.scope_key.as_deref(),
            input.include_deleted,
        )
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn upsert_workspace_record(
    input: UpsertWorkspaceRecord,
    state: State<'_, AppState>,
) -> Result<WorkspaceRecord, String> {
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
