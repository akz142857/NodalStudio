//! Tauri commands for `MySQL` and `PostgreSQL` table row-level editing, full single-row fetch,
//! deterministic SQL preview, and privacy-safe local write audit logging (R04, R09).

use std::time::Instant;

use chrono::{DateTime, Utc};
use query_engine::{
    SqlDialectKind,
    table_mutations::{
        NetworkColumnMeta, NetworkKeyPredicate, NetworkRowData, NetworkTableChangesPreview,
        NetworkTableRowChange, SaveNetworkTableChangesResult, TableMutationError,
        fetch_network_row_mysql, fetch_network_row_postgres,
        preview_network_table_changes as build_preview, save_network_table_changes_mysql,
        save_network_table_changes_postgres, validate_row_key_lookup, validate_table_changes,
    },
};
use schema_model::DatabaseType;
use serde::Deserialize;
use snapshot_store::{
    WriteAuditLogEntry, WriteAuditOperationKind, WriteAuditRiskLevel, WriteAuditStatus,
};
use tauri::State;
use uuid::Uuid;

use crate::{
    AppState, DatabasePool, connection_credentials, prepare_read_session, safe_store_error,
    source_write_gate,
    write_guard::{
        WriteTargetFingerprint, ensure_database_scoped_profile, format_table_save_summary,
        record_write_audit, verify_network_write_allowed,
    },
};

const NETWORK_EDIT_ONLY_MESSAGE: &str =
    "Network table row editing is only available for PostgreSQL and MySQL connections.";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchNetworkTableRowInput {
    pub source_id: Uuid,
    pub profile_updated_at: Option<DateTime<Utc>>,
    pub schema: String,
    pub table: String,
    pub key: Vec<NetworkKeyPredicate>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkTableChangesInput {
    pub source_id: Uuid,
    pub database_type: DatabaseType,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: String,
    pub profile_updated_at: DateTime<Utc>,
    pub schema: String,
    pub table: String,
    pub key_columns: Vec<String>,
    pub columns: Vec<NetworkColumnMeta>,
    pub changes: Vec<NetworkTableRowChange>,
}

fn target_fingerprint(input: &NetworkTableChangesInput) -> WriteTargetFingerprint {
    WriteTargetFingerprint {
        source_id: input.source_id,
        database_type: input.database_type,
        host: input.host.clone(),
        port: input.port,
        database: input.database.clone(),
        username: input.username.clone(),
        profile_updated_at: input.profile_updated_at,
    }
}

fn dialect_for_database_type(database_type: DatabaseType) -> Result<SqlDialectKind, String> {
    match database_type {
        DatabaseType::PostgreSql => Ok(SqlDialectKind::PostgreSql),
        DatabaseType::MySql => Ok(SqlDialectKind::MySql),
        DatabaseType::Sqlite => Err(NETWORK_EDIT_ONLY_MESSAGE.to_owned()),
    }
}

fn count_changes(changes: &[NetworkTableRowChange]) -> (usize, usize, usize) {
    let mut inserts = 0usize;
    let mut updates = 0usize;
    let mut deletes = 0usize;
    for change in changes {
        match change {
            NetworkTableRowChange::Insert { .. } => inserts += 1,
            NetworkTableRowChange::Update { .. } => updates += 1,
            NetworkTableRowChange::Delete { .. } => deletes += 1,
        }
    }
    (inserts, updates, deletes)
}

fn build_table_save_audit_entry(
    source_id: Uuid,
    executed_at: String,
    schema: &str,
    table: &str,
    changes: &[NetworkTableRowChange],
    duration_ms: u64,
    outcome: &Result<SaveNetworkTableChangesResult, TableMutationError>,
) -> WriteAuditLogEntry {
    let (inserts, updates, deletes) = count_changes(changes);
    let qualified_table = format!("{schema}.{table}");
    // Privacy invariant (R09): row-edit audit entries store ONLY sanitized table/count summaries,
    // never SQL statement previews and never plaintext application row values or raw DB details.
    let summary = format_table_save_summary(&qualified_table, inserts, updates, deletes);
    match outcome {
        Ok(result) => WriteAuditLogEntry {
            id: Uuid::new_v4(),
            source_id,
            executed_at,
            operation_kind: WriteAuditOperationKind::NetworkTableSave,
            risk_level: WriteAuditRiskLevel::Medium,
            summary,
            statement_preview: None,
            rows_affected: Some(u64::try_from(result.total_affected).unwrap_or(u64::MAX)),
            duration_ms,
            status: WriteAuditStatus::Succeeded,
            error_message: None,
        },
        Err(error) => WriteAuditLogEntry {
            id: Uuid::new_v4(),
            source_id,
            executed_at,
            operation_kind: WriteAuditOperationKind::NetworkTableSave,
            risk_level: WriteAuditRiskLevel::Medium,
            summary,
            statement_preview: None,
            rows_affected: None,
            duration_ms,
            status: WriteAuditStatus::Failed,
            error_message: Some(error.audit_message().to_owned()),
        },
    }
}

#[tauri::command]
pub async fn fetch_network_table_row(
    input: FetchNetworkTableRowInput,
    state: State<'_, AppState>,
) -> Result<NetworkRowData, String> {
    fetch_row(&state, input).await
}

#[tauri::command]
pub async fn preview_network_table_changes(
    input: NetworkTableChangesInput,
    state: State<'_, AppState>,
) -> Result<NetworkTableChangesPreview, String> {
    preview_changes(&state, input).await
}

// A failed request and an unconfirmed commit require different recovery actions.
// Keep the distinction over IPC without parsing database or driver messages.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
enum NetworkTableSaveErrorKind {
    Failed,
    RolledBack,
    OutcomeUnknown,
    PartialWritePossible,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkTableSaveError {
    kind: NetworkTableSaveErrorKind,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    operation_id: Option<Uuid>,
}

impl NetworkTableSaveError {
    fn with_operation_id(mut self, id: Uuid) -> Self {
        self.operation_id = Some(id);
        self
    }
}

impl From<String> for NetworkTableSaveError {
    fn from(message: String) -> Self {
        Self {
            kind: NetworkTableSaveErrorKind::Failed,
            message,
            operation_id: None,
        }
    }
}

impl From<TableMutationError> for NetworkTableSaveError {
    fn from(error: TableMutationError) -> Self {
        let kind = match error {
            TableMutationError::ConcurrencyConflict | TableMutationError::Timeout => {
                NetworkTableSaveErrorKind::RolledBack
            }
            TableMutationError::OutcomeUnknown => NetworkTableSaveErrorKind::OutcomeUnknown,
            TableMutationError::PartialWritePossible(_) => {
                NetworkTableSaveErrorKind::PartialWritePossible
            }
            _ => NetworkTableSaveErrorKind::Failed,
        };
        Self {
            kind,
            message: error.to_string(),
            operation_id: None,
        }
    }
}

#[tauri::command]
pub async fn save_network_table_changes(
    input: NetworkTableChangesInput,
    state: State<'_, AppState>,
) -> Result<SaveNetworkTableChangesResult, NetworkTableSaveError> {
    let state = state.inner().clone();
    tokio::spawn(async move { save_changes(&state, input).await })
        .await
        .map_err(|_| NetworkTableSaveError::from(TableMutationError::OutcomeUnknown))?
}

async fn fetch_row(
    state: &AppState,
    input: FetchNetworkTableRowInput,
) -> Result<NetworkRowData, String> {
    let profile = state
        .store
        .get_data_source(input.source_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "The selected data source no longer exists.".to_owned())?;
    if input
        .profile_updated_at
        .is_some_and(|revision| profile.updated_at != revision)
    {
        return Err(
            "The connection changed. Reopen the original connection to verify the rows.".into(),
        );
    }
    let dialect = dialect_for_database_type(profile.database_type)?;
    ensure_database_scoped_profile(&profile)?;
    let target_db = (dialect == SqlDialectKind::MySql).then_some(profile.database.as_str());
    validate_row_key_lookup(dialect, target_db, &input.schema, &input.table, &input.key)
        .map_err(|error| error.to_string())?;
    connection_credentials::require_binding(&profile)?;
    let session = prepare_read_session(state, &profile, None)
        .await
        .map_err(|error| error.public_message())?;
    match session.pool {
        DatabasePool::MySql(pool) => fetch_network_row_mysql(
            &pool,
            &profile.database,
            &input.schema,
            &input.table,
            &input.key,
        )
        .await
        .map_err(|error| error.to_string()),
        DatabasePool::Postgres(pool) => fetch_network_row_postgres(
            &pool,
            &profile.database,
            &input.schema,
            &input.table,
            &input.key,
        )
        .await
        .map_err(|error| error.to_string()),
    }
}

async fn preview_changes(
    state: &AppState,
    input: NetworkTableChangesInput,
) -> Result<NetworkTableChangesPreview, String> {
    let _ = dialect_for_database_type(input.database_type)?;
    let target = target_fingerprint(&input);
    let profile = verify_network_write_allowed(state, &target).await?;
    let dialect = dialect_for_database_type(profile.database_type)?;
    let target_db = (dialect == SqlDialectKind::MySql).then_some(profile.database.as_str());
    validate_table_changes(
        dialect,
        target_db,
        &input.schema,
        &input.table,
        &input.key_columns,
        &input.columns,
        &input.changes,
    )
    .map_err(|error| error.to_string())?;
    build_preview(
        dialect,
        &input.schema,
        &input.table,
        &input.key_columns,
        &input.columns,
        &input.changes,
    )
    .map_err(|error| error.to_string())
}

async fn save_changes(
    state: &AppState,
    input: NetworkTableChangesInput,
) -> Result<SaveNetworkTableChangesResult, NetworkTableSaveError> {
    let _ = dialect_for_database_type(input.database_type)?;
    let write_gate = source_write_gate(state, input.source_id).await;
    let _write_permit = write_gate.try_acquire_owned().map_err(|_| {
        "Another write operation is already running for this data source. Wait for it to finish before retrying."
            .to_owned()
    })?;

    let target = target_fingerprint(&input);
    let profile = verify_network_write_allowed(state, &target).await?;
    let dialect = dialect_for_database_type(profile.database_type)?;
    let target_db = (dialect == SqlDialectKind::MySql).then_some(profile.database.as_str());
    // Validate batch bounds, identifiers, key constraints, and payloads before keychain or network.
    validate_table_changes(
        dialect,
        target_db,
        &input.schema,
        &input.table,
        &input.key_columns,
        &input.columns,
        &input.changes,
    )
    .map_err(|error| error.to_string())?;
    connection_credentials::require_binding(&profile)?;

    let started = Instant::now();
    let executed_at = Utc::now().to_rfc3339();
    let admission = crate::write_guard::WriteAdmission::capture(state, &profile).await?;
    let session = match prepare_read_session(state, &profile, None).await {
        Ok(session) => session,
        Err(error) => {
            let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            let outcome: Result<SaveNetworkTableChangesResult, TableMutationError> =
                Err(TableMutationError::Connection);
            let entry = build_table_save_audit_entry(
                profile.id,
                executed_at,
                &input.schema,
                &input.table,
                &input.changes,
                duration_ms,
                &outcome,
            );
            let operation_id = entry.id;
            record_write_audit(state, entry).await;
            return Err(
                NetworkTableSaveError::from(error.public_message()).with_operation_id(operation_id)
            );
        }
    };

    admission.recheck(state, &profile).await?;
    let outcome = match session.pool {
        DatabasePool::MySql(pool) => {
            save_network_table_changes_mysql(
                &pool,
                &profile.database,
                &input.schema,
                &input.table,
                &input.key_columns,
                &input.columns,
                &input.changes,
            )
            .await
        }
        DatabasePool::Postgres(pool) => {
            save_network_table_changes_postgres(
                &pool,
                &profile.database,
                &input.schema,
                &input.table,
                &input.key_columns,
                &input.columns,
                &input.changes,
            )
            .await
        }
    };

    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let audit_entry = build_table_save_audit_entry(
        profile.id,
        executed_at,
        &input.schema,
        &input.table,
        &input.changes,
        duration_ms,
        &outcome,
    );
    let operation_id = audit_entry.id;
    record_write_audit(state, audit_entry).await;

    outcome.map_err(|error| NetworkTableSaveError::from(error).with_operation_id(operation_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::write_guard::READ_ONLY_LOCK_MESSAGE;
    use query_engine::table_mutations::{
        NETWORK_TABLE_CHANGE_LIMIT, NetworkCellValue, NetworkFieldUpdate, NetworkInsertField,
    };
    use schema_model::{ConnectionEnvironment, ConnectionSecurity, DataSourceProfile, SslMode};
    use snapshot_store::LocalSnapshotStore;
    use std::sync::Arc;
    use tokio::sync::Semaphore;

    fn sample_profile(database_type: DatabaseType, read_only_lock: bool) -> DataSourceProfile {
        let now = Utc::now();
        DataSourceProfile {
            sqlite: None,
            connection_sync: None,
            server_source_id: None,
            environment: Some(ConnectionEnvironment::Production),
            read_only_lock,
            id: Uuid::new_v4(),
            display_name: "Prod DB".into(),
            host: "prod.db.internal".into(),
            port: if database_type == DatabaseType::MySql {
                3306
            } else {
                5432
            },
            database: "orders".into(),
            username: "admin".into(),
            database_type,
            ssl_mode: SslMode::Require,
            security: ConnectionSecurity::default(),
            created_at: now,
            updated_at: now,
        }
    }

    async fn test_state(profile: Option<&DataSourceProfile>) -> AppState {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        if let Some(profile) = profile {
            store.save_data_source(profile).await.unwrap();
        }
        AppState {
            sessions: crate::connection_sessions::ConnectionSessions::default(),
            store,
            ai_limiter: Arc::new(Semaphore::new(1)),
            snapshot_captures: Arc::default(),
            cloud_operations: Arc::default(),
            active_queries: Arc::default(),
            write_gates: Arc::default(),
            global_read_only: crate::write_guard::GlobalReadOnlyState::new(false),
        }
    }

    fn sample_columns() -> Vec<NetworkColumnMeta> {
        vec![
            NetworkColumnMeta {
                name: "id".into(),
                database_type: "int8".into(),
                nullable: false,
                generated: false,
            },
            NetworkColumnMeta {
                name: "secret_email".into(),
                database_type: "text".into(),
                nullable: true,
                generated: false,
            },
        ]
    }

    fn sample_changes(secret_value: &str) -> Vec<NetworkTableRowChange> {
        vec![
            NetworkTableRowChange::Insert {
                fields: vec![
                    NetworkInsertField {
                        column: "id".into(),
                        database_type: "int8".into(),
                        value: NetworkCellValue::Default,
                    },
                    NetworkInsertField {
                        column: "secret_email".into(),
                        database_type: "text".into(),
                        value: NetworkCellValue::Text {
                            value: secret_value.into(),
                        },
                    },
                ],
            },
            NetworkTableRowChange::Update {
                key: vec![NetworkKeyPredicate {
                    column: "id".into(),
                    database_type: "int8".into(),
                    value: NetworkCellValue::Number { value: "42".into() },
                }],
                fields: vec![NetworkFieldUpdate {
                    column: "secret_email".into(),
                    database_type: "text".into(),
                    value: NetworkCellValue::Text {
                        value: secret_value.into(),
                    },
                    original_value: Some(NetworkCellValue::Null),
                    skip_optimistic_check: false,
                }],
            },
            NetworkTableRowChange::Delete {
                key: vec![NetworkKeyPredicate {
                    column: "id".into(),
                    database_type: "int8".into(),
                    value: NetworkCellValue::Number { value: "99".into() },
                }],
                expected_original_fields: vec![],
            },
        ]
    }

    fn input_for(
        profile: &DataSourceProfile,
        schema: &str,
        changes: Vec<NetworkTableRowChange>,
    ) -> NetworkTableChangesInput {
        NetworkTableChangesInput {
            source_id: profile.id,
            database_type: profile.database_type,
            host: profile.host.clone(),
            port: profile.port,
            database: profile.database.clone(),
            username: profile.username.clone(),
            profile_updated_at: profile.updated_at,
            schema: schema.into(),
            table: "customers".into(),
            key_columns: vec!["id".into()],
            columns: sample_columns(),
            changes,
        }
    }

    #[test]
    fn table_save_errors_preserve_recovery_kind_over_ipc() {
        for (error, kind) in [
            (TableMutationError::OutcomeUnknown, "outcomeUnknown"),
            (
                TableMutationError::PartialWritePossible("check rows".into()),
                "partialWritePossible",
            ),
            (TableMutationError::ConcurrencyConflict, "rolledBack"),
            (TableMutationError::Timeout, "rolledBack"),
            (
                TableMutationError::NonTransactionalTable {
                    engine: "test".into(),
                },
                "failed",
            ),
        ] {
            let message = error.to_string();
            let error = NetworkTableSaveError::from(error);
            assert!(
                serde_json::to_value(&error)
                    .unwrap()
                    .get("operationId")
                    .is_none()
            );
            let operation_id = Uuid::new_v4();
            let serialized = serde_json::to_value(error.with_operation_id(operation_id)).unwrap();
            assert_eq!(serialized["kind"], kind);
            assert_eq!(serialized["message"], message);
            assert_eq!(serialized["operationId"], operation_id.to_string());
        }
    }

    #[tokio::test]
    async fn row_verification_rejects_a_reconfigured_connection_before_reading() {
        let pg = sample_profile(DatabaseType::PostgreSql, false);
        let state = test_state(Some(&pg)).await;
        let error = fetch_row(
            &state,
            FetchNetworkTableRowInput {
                source_id: pg.id,
                profile_updated_at: Some(pg.updated_at - chrono::Duration::seconds(1)),
                schema: "public".into(),
                table: "customers".into(),
                key: vec![],
            },
        )
        .await
        .unwrap_err();
        assert!(error.contains("connection changed"));
    }

    #[tokio::test]
    async fn read_only_lock_blocks_preview_and_save() {
        let locked = sample_profile(DatabaseType::PostgreSql, true);
        let state = test_state(Some(&locked)).await;
        let input = input_for(&locked, "public", sample_changes("alice@secret.example"));

        assert_eq!(
            preview_changes(&state, input.clone()).await.unwrap_err(),
            READ_ONLY_LOCK_MESSAGE
        );
        assert_eq!(
            save_changes(&state, input).await.unwrap_err().message,
            READ_ONLY_LOCK_MESSAGE
        );
    }

    #[tokio::test]
    async fn fingerprint_mismatch_blocks_preview_and_save() {
        let unlocked = sample_profile(DatabaseType::MySql, false);
        let state = test_state(Some(&unlocked)).await;

        let mut wrong_host = input_for(&unlocked, "orders", sample_changes("x@y.com"));
        wrong_host.host = "other.db.internal".into();
        assert!(
            preview_changes(&state, wrong_host.clone())
                .await
                .unwrap_err()
                .contains("connection changed")
        );
        assert!(
            save_changes(&state, wrong_host)
                .await
                .unwrap_err()
                .message
                .contains("connection changed")
        );

        let mut stale_ts = input_for(&unlocked, "orders", sample_changes("x@y.com"));
        stale_ts.profile_updated_at = unlocked.updated_at - chrono::Duration::seconds(10);
        assert!(
            save_changes(&state, stale_ts)
                .await
                .unwrap_err()
                .message
                .contains("connection changed")
        );
    }

    #[tokio::test]
    async fn rejects_oversized_batch_and_sqlite_before_connecting() {
        let pg = sample_profile(DatabaseType::PostgreSql, false);
        let sqlite = sample_profile(DatabaseType::Sqlite, false);
        let state = test_state(Some(&pg)).await;
        state.store.save_data_source(&sqlite).await.unwrap();

        let oversized: Vec<NetworkTableRowChange> = (0..=NETWORK_TABLE_CHANGE_LIMIT)
            .map(|idx| NetworkTableRowChange::Delete {
                key: vec![NetworkKeyPredicate {
                    column: "id".into(),
                    database_type: "int8".into(),
                    value: NetworkCellValue::Number {
                        value: (idx + 1).to_string(),
                    },
                }],
                expected_original_fields: vec![],
            })
            .collect();
        let err = save_changes(&state, input_for(&pg, "public", oversized))
            .await
            .unwrap_err();
        assert!(err.message.contains("At most 100"));

        let sqlite_input = input_for(&sqlite, "main", sample_changes("secret@example.com"));
        assert_eq!(
            preview_changes(&state, sqlite_input.clone())
                .await
                .unwrap_err(),
            NETWORK_EDIT_ONLY_MESSAGE
        );
        assert_eq!(
            save_changes(&state, sqlite_input)
                .await
                .unwrap_err()
                .message,
            NETWORK_EDIT_ONLY_MESSAGE
        );

        let sqlite_fetch = fetch_row(
            &state,
            FetchNetworkTableRowInput {
                source_id: sqlite.id,
                profile_updated_at: None,
                schema: "main".into(),
                table: "customers".into(),
                key: vec![NetworkKeyPredicate {
                    column: "id".into(),
                    database_type: "integer".into(),
                    value: NetworkCellValue::Number { value: "1".into() },
                }],
            },
        )
        .await
        .unwrap_err();
        assert_eq!(sqlite_fetch, NETWORK_EDIT_ONLY_MESSAGE);
    }

    #[tokio::test]
    async fn preview_succeeds_for_unlocked_matching_profile() {
        let pg = sample_profile(DatabaseType::PostgreSql, false);
        let state = test_state(Some(&pg)).await;
        let preview = preview_changes(
            &state,
            input_for(&pg, "public", sample_changes("alice@example.com")),
        )
        .await
        .unwrap();
        assert_eq!(preview.insert_count, 1);
        assert_eq!(preview.update_count, 1);
        assert_eq!(preview.delete_count, 1);
        assert_eq!(preview.statements.len(), 3);
        assert!(preview.statements[1].contains("IS NOT DISTINCT FROM NULL"));
    }

    #[tokio::test]
    async fn audit_log_entry_contains_only_sanitized_counts_and_zero_row_values() {
        let pg = sample_profile(DatabaseType::PostgreSql, false);
        let state = test_state(Some(&pg)).await;
        let secret = "SUPER_SECRET_SSN_999_88_7777";
        let changes = sample_changes(secret);

        let ok_outcome = Ok(SaveNetworkTableChangesResult {
            inserted: 1,
            updated: 1,
            deleted: 1,
            total_affected: 3,
            duration_ms: 42,
        });
        let ok_entry = build_table_save_audit_entry(
            pg.id,
            Utc::now().to_rfc3339(),
            "public",
            "customers",
            &changes,
            42,
            &ok_outcome,
        );
        record_write_audit(&state, ok_entry.clone()).await;

        let err_outcome: Result<SaveNetworkTableChangesResult, TableMutationError> = Err(
            TableMutationError::Database(format!("Duplicate entry '{secret}' for key 'email'")),
        );
        let err_entry = build_table_save_audit_entry(
            pg.id,
            Utc::now().to_rfc3339(),
            "public",
            "customers",
            &changes,
            19,
            &err_outcome,
        );
        record_write_audit(&state, err_entry.clone()).await;

        let persisted = state.store.list_write_audit_log(pg.id, 10).await.unwrap();
        assert_eq!(persisted.len(), 2);
        for entry in &persisted {
            assert_eq!(
                entry.operation_kind,
                WriteAuditOperationKind::NetworkTableSave
            );
            assert_eq!(entry.risk_level, WriteAuditRiskLevel::Medium);
            assert_eq!(entry.summary, "Table public.customers: +1 / ~1 / -1");
            assert_eq!(entry.statement_preview, None);
            assert!(!entry.summary.contains(secret));
            if let Some(err_msg) = &entry.error_message {
                assert!(!err_msg.contains(secret));
                assert_eq!(
                    err_msg,
                    "Database operation failed; transaction rolled back."
                );
            }
        }
    }

    #[tokio::test]
    async fn server_scoped_profiles_are_rejected_for_fetch_preview_and_save() {
        for database_type in [DatabaseType::MySql, DatabaseType::PostgreSql] {
            let mut server = sample_profile(database_type, false);
            server.database.clear();
            let state = test_state(Some(&server)).await;

            let fetch_err = fetch_row(
                &state,
                FetchNetworkTableRowInput {
                    source_id: server.id,
                    profile_updated_at: None,
                    schema: "public".into(),
                    table: "customers".into(),
                    key: vec![NetworkKeyPredicate {
                        column: "id".into(),
                        database_type: "int8".into(),
                        value: NetworkCellValue::Number { value: "1".into() },
                    }],
                },
            )
            .await
            .unwrap_err();
            assert_eq!(
                fetch_err,
                crate::write_guard::SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE
            );

            let input = input_for(&server, "public", sample_changes("x@y.com"));
            assert_eq!(
                preview_changes(&state, input.clone()).await.unwrap_err(),
                crate::write_guard::SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE
            );
            assert_eq!(
                save_changes(&state, input).await.unwrap_err().message,
                crate::write_guard::SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE
            );
        }
    }
}
