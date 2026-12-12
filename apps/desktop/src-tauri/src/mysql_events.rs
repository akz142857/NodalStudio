//! Tauri commands for structured `MySQL` scheduled event management and scheduler status.

use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use query_engine::{
    mysql_event_ddl::{
        BuiltMySqlEventDdl, MySqlEventAction, MySqlEventRiskLevel, build_mysql_event_ddl,
        execute_mysql_event_ddl as run_mysql_event_ddl, read_mysql_event_scheduler_status,
    },
    schema_ddl::DdlError,
};
use schema_model::{DataSourceProfile, DatabaseSnapshot, DatabaseType};
use serde::{Deserialize, Serialize};
use snapshot_store::{
    WriteAuditLogEntry, WriteAuditOperationKind, WriteAuditRiskLevel, WriteAuditStatus,
};
use tauri::State;
use uuid::Uuid;

use crate::{
    AppState, CaptureSnapshotResult, DatabasePool, SourceInput, connection_credentials,
    prepare_read_session, safe_store_error,
    schema_ddl::DdlReceipt,
    write_guard::{
        DEFAULT_STATEMENT_PREVIEW_MAX_CHARS, WRITE_IN_PROGRESS_MESSAGE, WriteTargetFingerprint,
        ensure_database_scoped_profile, record_write_audit, truncate_statement_preview,
        verify_network_write_allowed,
    },
};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteMySqlEventDdlInput {
    pub source_id: Uuid,
    pub database_type: DatabaseType,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: String,
    pub profile_updated_at: DateTime<Utc>,
    pub action: MySqlEventAction,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MySqlEventSchedulerStatus {
    pub status: String,
}

fn target_fingerprint(input: &ExecuteMySqlEventDdlInput) -> WriteTargetFingerprint {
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

const fn map_audit_risk(risk: MySqlEventRiskLevel) -> WriteAuditRiskLevel {
    match risk {
        MySqlEventRiskLevel::Medium => WriteAuditRiskLevel::Medium,
        MySqlEventRiskLevel::High => WriteAuditRiskLevel::High,
    }
}

#[tauri::command]
pub async fn execute_mysql_event_ddl(
    input: ExecuteMySqlEventDdlInput,
    state: State<'_, AppState>,
) -> Result<DdlReceipt, String> {
    let state = state.inner().clone();
    tokio::spawn(async move { execute(&state, input).await })
        .await
        .map_err(|_| "Unable to complete the MySQL event operation.".to_owned())?
}

#[tauri::command]
pub async fn get_mysql_event_scheduler_status(
    input: SourceInput,
    state: State<'_, AppState>,
) -> Result<MySqlEventSchedulerStatus, String> {
    read_scheduler_status(&state, input.source_id).await
}

async fn read_scheduler_status(
    state: &AppState,
    source_id: Uuid,
) -> Result<MySqlEventSchedulerStatus, String> {
    let profile = state
        .store
        .get_data_source(source_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "The selected data source no longer exists.".to_owned())?;
    if profile.database_type != DatabaseType::MySql {
        return Err("MySQL event scheduler status is only available for MySQL connections.".into());
    }
    ensure_database_scoped_profile(&profile)?;
    connection_credentials::require_binding(&profile)?;
    let session = prepare_read_session(state, &profile, Some(Duration::from_secs(9)))
        .await
        .map_err(|error| error.public_message())?;
    let DatabasePool::MySql(pool) = session.pool else {
        return Err("MySQL event scheduler status is only available for MySQL connections.".into());
    };
    let status = read_mysql_event_scheduler_status(&pool)
        .await
        .map_err(|error| error.to_string())?;
    Ok(MySqlEventSchedulerStatus { status })
}

async fn execute(state: &AppState, input: ExecuteMySqlEventDdlInput) -> Result<DdlReceipt, String> {
    if input.database_type != DatabaseType::MySql {
        return Err("MySQL event management is only available for MySQL connections.".into());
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
    // Validate and render DDL before touching keychain or opening a network connection.
    let built =
        build_mysql_event_ddl(&profile.database, &input.action).map_err(|err| err.to_string())?;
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
    let capture = match run_event_ddl_and_inspect(
        state,
        admission,
        &profile,
        &input.action,
        &built,
        &password,
        &tunnel,
        connect_timeout,
        timeout,
    )
    .await?
    {
        EventDdlRunOutcome::OutcomeUnknown => return Ok(DdlReceipt::OutcomeUnknown),
        EventDdlRunOutcome::Captured(capture) => capture,
    };
    Ok(match persist_capture(state, &target, capture).await {
        Ok(capture) => DdlReceipt::Refreshed {
            capture: Box::new(capture),
        },
        Err(message) => DdlReceipt::RefreshFailed { message },
    })
}

enum EventDdlRunOutcome {
    OutcomeUnknown,
    Captured(Result<DatabaseSnapshot, String>),
}

#[allow(clippy::too_many_arguments)]
async fn run_event_ddl_and_inspect(
    state: &AppState,
    admission: crate::write_guard::WriteAdmission,
    profile: &DataSourceProfile,
    action: &MySqlEventAction,
    built: &BuiltMySqlEventDdl,
    password: &str,
    tunnel: &crate::connection_security::Tunnel,
    connect_timeout: Duration,
    timeout: Duration,
) -> Result<EventDdlRunOutcome, String> {
    let started = Instant::now();
    let executed_at = Utc::now().to_rfc3339();
    let preview = Some(truncate_statement_preview(
        &built.combined_preview(),
        DEFAULT_STATEMENT_PREVIEW_MAX_CHARS,
    ));
    let audit_risk = map_audit_risk(built.risk_level);
    let record = |status: WriteAuditStatus, error_message: Option<String>| WriteAuditLogEntry {
        id: Uuid::new_v4(),
        source_id: profile.id,
        executed_at: executed_at.clone(),
        operation_kind: WriteAuditOperationKind::MysqlEventDdl,
        risk_level: audit_risk,
        summary: built.summary.clone(),
        statement_preview: preview.clone(),
        rows_affected: None,
        duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        status,
        error_message,
    };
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
    if let Err(error) = run_mysql_event_ddl(&pool, &profile.database, action).await {
        pool.close().await;
        record_write_audit(
            state,
            record(
                WriteAuditStatus::Failed,
                Some(error.audit_message().to_owned()),
            ),
        )
        .await;
        return match error {
            DdlError::OutcomeUnknown => Ok(EventDdlRunOutcome::OutcomeUnknown),
            _ => Err(error.to_string()),
        };
    }
    record_write_audit(state, record(WriteAuditStatus::Succeeded, None)).await;
    let capture = tokio::time::timeout(timeout, mysql_adapter::inspect_schema(&pool, profile.id))
        .await
        .map_err(|_| "MySQL introspection timed out.".to_owned())
        .and_then(|snapshot| snapshot.map_err(crate::safe_mysql_error));
    pool.close().await;
    Ok(EventDdlRunOutcome::Captured(capture))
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
    use query_engine::mysql_event_ddl::{
        MySqlEventScheduleSpec, MySqlEventSpec, MySqlEventTargetStatus,
    };
    use schema_model::{ConnectionEnvironment, ConnectionSecurity, SslMode};
    use snapshot_store::LocalSnapshotStore;
    use std::sync::Arc;
    use tokio::sync::Semaphore;

    fn sample_mysql_profile(read_only_lock: bool) -> DataSourceProfile {
        let now = Utc::now();
        DataSourceProfile {
            sqlite: None,
            connection_sync: None,
            server_source_id: None,
            environment: Some(ConnectionEnvironment::Production),
            read_only_lock,
            id: Uuid::new_v4(),
            display_name: "RDS Flow Prod".into(),
            host: "prod.mysql.internal".into(),
            port: 3306,
            database: "orders".into(),
            username: "admin".into(),
            database_type: DatabaseType::MySql,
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

    fn sample_action(schema: &str) -> MySqlEventAction {
        MySqlEventAction::SetStatus {
            schema: schema.into(),
            name: "nightly_cleanup".into(),
            status: MySqlEventTargetStatus::Disable,
        }
    }

    fn input_for(
        profile: &DataSourceProfile,
        action: MySqlEventAction,
    ) -> ExecuteMySqlEventDdlInput {
        ExecuteMySqlEventDdlInput {
            source_id: profile.id,
            database_type: profile.database_type,
            host: profile.host.clone(),
            port: profile.port,
            database: profile.database.clone(),
            username: profile.username.clone(),
            profile_updated_at: profile.updated_at,
            action,
        }
    }

    #[tokio::test]
    async fn execute_mysql_event_ddl_blocks_read_only_locked_and_mismatched_targets() {
        let locked = sample_mysql_profile(true);
        let state = test_state(Some(&locked)).await;

        let locked_input = input_for(&locked, sample_action("orders"));
        assert_eq!(
            execute(&state, locked_input).await.err().as_deref(),
            Some(READ_ONLY_LOCK_MESSAGE)
        );

        let mut wrong_host = input_for(&locked, sample_action("orders"));
        wrong_host.host = "other.mysql.internal".into();
        let host_err = execute(&state, wrong_host).await.err().unwrap();
        assert!(host_err.contains("connection changed"));

        let mut stale_timestamp = input_for(&locked, sample_action("orders"));
        stale_timestamp.profile_updated_at = locked.updated_at - chrono::Duration::seconds(5);
        let stale_err = execute(&state, stale_timestamp).await.err().unwrap();
        assert!(stale_err.contains("connection changed"));

        let mut wrong_db = input_for(&locked, sample_action("orders"));
        wrong_db.database = "analytics".into();
        assert!(execute(&state, wrong_db).await.is_err());
    }

    #[tokio::test]
    async fn execute_mysql_event_ddl_rejects_non_mysql_and_invalid_spec_before_connecting() {
        let unlocked = sample_mysql_profile(false);
        let state = test_state(Some(&unlocked)).await;

        let mut non_mysql = input_for(&unlocked, sample_action("orders"));
        non_mysql.database_type = DatabaseType::PostgreSql;
        let pg_err = execute(&state, non_mysql).await.err().unwrap();
        assert!(pg_err.contains("only available for MySQL"));

        let schema_mismatch = input_for(&unlocked, sample_action("other_db"));
        let mismatch_err = execute(&state, schema_mismatch).await.err().unwrap();
        assert!(mismatch_err.contains("does not match"));

        let empty_body = input_for(
            &unlocked,
            MySqlEventAction::Create {
                spec: MySqlEventSpec {
                    schema: "orders".into(),
                    name: "empty_ev".into(),
                    definer: None,
                    schedule: MySqlEventScheduleSpec::At {
                        at: "CURRENT_TIMESTAMP".into(),
                        interval_value: None,
                        interval_field: None,
                    },
                    on_completion: "PRESERVE".into(),
                    status: MySqlEventTargetStatus::Enable,
                    comment: None,
                    time_zone: Some("+08:00".into()),
                    body: "   ".into(),
                },
            },
        );
        let body_err = execute(&state, empty_body).await.err().unwrap();
        assert!(body_err.contains("body cannot be empty"));
    }

    #[tokio::test]
    async fn read_scheduler_status_rejects_missing_and_non_mysql_sources() {
        let mut pg_profile = sample_mysql_profile(false);
        pg_profile.database_type = DatabaseType::PostgreSql;
        let state = test_state(Some(&pg_profile)).await;

        assert!(read_scheduler_status(&state, Uuid::new_v4()).await.is_err());
        let err = read_scheduler_status(&state, pg_profile.id)
            .await
            .unwrap_err();
        assert!(err.contains("only available for MySQL"));
    }

    #[test]
    fn maps_event_risk_levels_to_audit_risk_levels() {
        assert_eq!(
            map_audit_risk(MySqlEventRiskLevel::Medium),
            WriteAuditRiskLevel::Medium
        );
        assert_eq!(
            map_audit_risk(MySqlEventRiskLevel::High),
            WriteAuditRiskLevel::High
        );
    }

    #[tokio::test]
    async fn server_scoped_profile_and_concurrent_write_are_rejected() {
        let mut server = sample_mysql_profile(false);
        server.database.clear();
        let state = test_state(Some(&server)).await;

        let sched_err = read_scheduler_status(&state, server.id).await.unwrap_err();
        assert_eq!(
            sched_err,
            crate::write_guard::SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE
        );

        let exec_err = execute(&state, input_for(&server, sample_action("orders")))
            .await
            .err()
            .unwrap();
        assert_eq!(
            exec_err,
            crate::write_guard::SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE
        );

        let unlocked = sample_mysql_profile(false);
        state.store.save_data_source(&unlocked).await.unwrap();
        let write_gate = crate::source_write_gate(&state, unlocked.id).await;
        let _held = write_gate.acquire_owned().await.unwrap();
        let busy_err = execute(&state, input_for(&unlocked, sample_action("orders")))
            .await
            .err()
            .unwrap();
        assert_eq!(busy_err, WRITE_IN_PROGRESS_MESSAGE);
    }
}
