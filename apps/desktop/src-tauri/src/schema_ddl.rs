//! Binds a confirmed manual DDL statement to the selected desktop connection.
use crate::write_guard::{
    DEFAULT_STATEMENT_PREVIEW_MAX_CHARS, WRITE_IN_PROGRESS_MESSAGE, WriteTargetFingerprint,
    record_write_audit, truncate_statement_preview, verify_network_write_allowed,
};
use crate::{AppState, CaptureSnapshotResult, connection_credentials, safe_store_error};
use chrono::Utc;
use query_engine::schema_ddl::{DdlError, execute_mysql_ddl, execute_postgres_ddl};
use schema_model::{DatabaseSnapshot, DatabaseType};
use snapshot_store::{
    WriteAuditLogEntry, WriteAuditOperationKind, WriteAuditRiskLevel, WriteAuditStatus,
};
use std::time::{Duration, Instant};
use uuid::Uuid;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkDdlInput {
    source_id: Uuid,
    database_type: DatabaseType,
    host: String,
    port: u16,
    database: String,
    username: String,
    profile_updated_at: chrono::DateTime<Utc>,
    sql: String,
}

#[derive(serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DdlReceipt {
    Refreshed { capture: Box<CaptureSnapshotResult> },
    RefreshFailed { message: String },
    OutcomeUnknown,
}

fn target_fingerprint(input: &NetworkDdlInput) -> WriteTargetFingerprint {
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

#[tauri::command]
pub async fn execute_network_ddl(
    input: NetworkDdlInput,
    state: tauri::State<'_, AppState>,
) -> Result<DdlReceipt, String> {
    let state = state.inner().clone();
    tokio::spawn(async move { execute(&state, input).await })
        .await
        .map_err(|_| "Unable to complete the schema operation.".to_owned())?
}

async fn execute(state: &AppState, input: NetworkDdlInput) -> Result<DdlReceipt, String> {
    if input.database_type == DatabaseType::Sqlite {
        return Err("Use the local SQLite DDL entry point.".into());
    }
    // Strict lock order: source_write_gate -> snapshot_capture_gate.
    let write_gate = crate::source_write_gate(state, input.source_id).await;
    let _write_permit = write_gate
        .try_acquire_owned()
        .map_err(|_| WRITE_IN_PROGRESS_MESSAGE.to_owned())?;
    let gate = crate::snapshot_capture_gate(state, input.source_id).await;
    let _permit = tokio::time::timeout(Duration::from_secs(15), gate.acquire_owned())
        .await
        .map_err(|_| "A database snapshot is still being captured. Try again shortly.".to_owned())?
        .map_err(|_| "Unable to lock the schema workspace.".to_owned())?;
    let target = target_fingerprint(&input);
    let profile = verify_network_write_allowed(state, &target).await?;
    let admission = crate::write_guard::WriteAdmission::capture(state, &profile).await?;
    connection_credentials::require_binding(&profile)?;
    let settings = state
        .store
        .get_data_source_settings(profile.id)
        .await
        .map_err(safe_store_error)?;
    let timeout = Duration::from_secs(u64::from(settings.refresh.introspection_timeout_seconds));
    let (password, tunnel, connect_timeout) = crate::prepare_query_connection(state, &profile)
        .await
        .map_err(|error| error.public_message())?;
    let capture = match run_ddl_and_inspect(
        state,
        admission,
        &profile,
        &input.sql,
        &password,
        &tunnel,
        connect_timeout,
        timeout,
    )
    .await?
    {
        DdlRunOutcome::OutcomeUnknown => return Ok(DdlReceipt::OutcomeUnknown),
        DdlRunOutcome::Captured(capture) => capture,
    };
    Ok(match persist_capture(state, &target, capture).await {
        Ok(capture) => DdlReceipt::Refreshed {
            capture: Box::new(capture),
        },
        Err(message) => DdlReceipt::RefreshFailed { message },
    })
}

enum DdlRunOutcome {
    OutcomeUnknown,
    Captured(Result<DatabaseSnapshot, String>),
}

#[allow(clippy::too_many_arguments)]
async fn run_ddl_and_inspect(
    state: &AppState,
    admission: crate::write_guard::WriteAdmission,
    profile: &schema_model::DataSourceProfile,
    sql: &str,
    password: &str,
    tunnel: &crate::connection_security::Tunnel,
    connect_timeout: Duration,
    timeout: Duration,
) -> Result<DdlRunOutcome, String> {
    let started = Instant::now();
    let executed_at = Utc::now().to_rfc3339();
    let preview = Some(truncate_statement_preview(
        sql,
        DEFAULT_STATEMENT_PREVIEW_MAX_CHARS,
    ));
    let summary = format!("Schema DDL on {}", profile.database);
    let record = |status: WriteAuditStatus, error_message: Option<String>| WriteAuditLogEntry {
        id: Uuid::new_v4(),
        source_id: profile.id,
        executed_at: executed_at.clone(),
        operation_kind: WriteAuditOperationKind::SchemaDdl,
        risk_level: WriteAuditRiskLevel::Medium,
        summary: summary.clone(),
        statement_preview: preview.clone(),
        rows_affected: None,
        duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        status,
        error_message,
    };
    match profile.database_type {
        DatabaseType::PostgreSql => {
            let options = crate::connection_options_from_profile(profile, password)
                .with_socket(tunnel.postgres_socket())
                .with_connect_timeout(connect_timeout);
            let pool = postgres_adapter::connect(&options)
                .await
                .map_err(crate::safe_connection_error)?;
            if let Err(reason) = admission.recheck(state, profile).await {
                pool.close().await;
                return Err(reason);
            }
            if let Err(error) = execute_postgres_ddl(&pool, sql).await {
                pool.close().await;
                record_write_audit(
                    state,
                    record(
                        WriteAuditStatus::Failed,
                        Some(error.audit_message().to_owned()),
                    ),
                )
                .await;
                return ddl_run_failure(&error);
            }
            record_write_audit(state, record(WriteAuditStatus::Succeeded, None)).await;
            let capture =
                tokio::time::timeout(timeout, postgres_adapter::inspect_schema(&pool, profile.id))
                    .await
                    .map_err(|_| "PostgreSQL introspection timed out.".to_owned())
                    .and_then(|snapshot| snapshot.map_err(crate::safe_connection_error));
            pool.close().await;
            Ok(DdlRunOutcome::Captured(capture))
        }
        DatabaseType::MySql => {
            let options = crate::mysql_connection_options_from_profile(profile, password)
                .with_socket(tunnel.mysql_socket())
                .with_connect_timeout(connect_timeout);
            let pool = mysql_adapter::connect(&options)
                .await
                .map_err(crate::safe_mysql_error)?;
            if let Err(reason) = admission.recheck(state, profile).await {
                pool.close().await;
                return Err(reason);
            }
            if let Err(error) = execute_mysql_ddl(&pool, &profile.database, sql).await {
                pool.close().await;
                record_write_audit(
                    state,
                    record(
                        WriteAuditStatus::Failed,
                        Some(error.audit_message().to_owned()),
                    ),
                )
                .await;
                return ddl_run_failure(&error);
            }
            record_write_audit(state, record(WriteAuditStatus::Succeeded, None)).await;
            let capture =
                tokio::time::timeout(timeout, mysql_adapter::inspect_schema(&pool, profile.id))
                    .await
                    .map_err(|_| "MySQL introspection timed out.".to_owned())
                    .and_then(|snapshot| snapshot.map_err(crate::safe_mysql_error));
            pool.close().await;
            Ok(DdlRunOutcome::Captured(capture))
        }
        DatabaseType::Sqlite => unreachable!("SQLite is dispatched through its local file command"),
    }
}

fn ddl_run_failure(error: &DdlError) -> Result<DdlRunOutcome, String> {
    match error {
        DdlError::OutcomeUnknown => Ok(DdlRunOutcome::OutcomeUnknown),
        _ => Err(error.to_string()),
    }
}

async fn persist_capture(
    state: &AppState,
    target: &WriteTargetFingerprint,
    capture: Result<DatabaseSnapshot, String>,
) -> Result<CaptureSnapshotResult, String> {
    let capture = capture?;
    let profile = state
        .store
        .get_data_source(target.source_id)
        .await
        .map_err(safe_store_error)?
        .filter(|profile| target.matches_profile(profile))
        .ok_or("The selected database connection changed after the statement completed.")?;
    state
        .store
        .save_captured_snapshot_for(&profile, &capture)
        .await
        .map_err(safe_store_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::write_guard::READ_ONLY_LOCK_MESSAGE;
    use schema_model::{ConnectionEnvironment, ConnectionSecurity, DataSourceProfile, SslMode};
    use snapshot_store::LocalSnapshotStore;
    use std::sync::Arc;
    use tokio::sync::Semaphore;

    #[tokio::test]
    async fn execute_network_ddl_blocks_read_only_locked_and_changed_targets() {
        let now = Utc::now();
        let locked = DataSourceProfile {
            sqlite: None,
            connection_sync: None,
            server_source_id: None,
            environment: Some(ConnectionEnvironment::Production),
            read_only_lock: true,
            id: Uuid::new_v4(),
            display_name: "Prod".into(),
            host: "prod.db.internal".into(),
            port: 5432,
            database: "app".into(),
            username: "admin".into(),
            database_type: DatabaseType::PostgreSql,
            ssl_mode: SslMode::Require,
            security: ConnectionSecurity::default(),
            created_at: now,
            updated_at: now,
        };
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        store.save_data_source(&locked).await.unwrap();
        let state = AppState {
            sessions: crate::connection_sessions::ConnectionSessions::default(),
            store,
            ai_limiter: Arc::new(Semaphore::new(1)),
            snapshot_captures: Arc::default(),
            cloud_operations: Arc::default(),
            active_queries: Arc::default(),
            write_gates: Arc::default(),
            global_read_only: crate::write_guard::GlobalReadOnlyState::new(false),
        };

        let locked_input = NetworkDdlInput {
            source_id: locked.id,
            database_type: locked.database_type,
            host: locked.host.clone(),
            port: locked.port,
            database: locked.database.clone(),
            username: locked.username.clone(),
            profile_updated_at: locked.updated_at,
            sql: "CREATE TABLE t (id INT)".into(),
        };
        assert_eq!(
            execute(&state, locked_input).await.err().as_deref(),
            Some(READ_ONLY_LOCK_MESSAGE)
        );

        let mismatched_input = NetworkDdlInput {
            source_id: locked.id,
            database_type: locked.database_type,
            host: "different.db.internal".into(),
            port: locked.port,
            database: locked.database.clone(),
            username: locked.username.clone(),
            profile_updated_at: locked.updated_at,
            sql: "CREATE TABLE t (id INT)".into(),
        };
        assert!(execute(&state, mismatched_input).await.is_err());

        // Holding the exclusive write gate must serialize concurrent DDL attempts.
        let write_gate = crate::source_write_gate(&state, locked.id).await;
        let _held = write_gate.acquire_owned().await.unwrap();
        let concurrent_input = NetworkDdlInput {
            source_id: locked.id,
            database_type: locked.database_type,
            host: locked.host.clone(),
            port: locked.port,
            database: locked.database.clone(),
            username: locked.username.clone(),
            profile_updated_at: locked.updated_at,
            sql: "CREATE TABLE t (id INT)".into(),
        };
        assert_eq!(
            execute(&state, concurrent_input).await.err().as_deref(),
            Some(WRITE_IN_PROGRESS_MESSAGE)
        );
    }
}
