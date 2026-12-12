//! Tauri commands for structured View (`PostgreSQL`, `MySQL`, `SQLite`) and Routine
//! (`PostgreSQL`, `MySQL`) DDL execution with backend write guards and sanitized audit logs.

use std::{
    path::Path,
    time::{Duration, Instant},
};

use chrono::{DateTime, Utc};
use query_engine::{
    object_ddl::{
        BuiltObjectDdl, ObjectDdlRiskLevel, RoutineDdlAction, ViewDdlAction,
        build_mysql_routine_ddl, build_mysql_view_ddl, build_postgres_routine_ddl,
        build_postgres_view_ddl, build_sqlite_view_ddl, execute_mysql_routine_ddl,
        execute_mysql_view_ddl, execute_postgres_routine_ddl, execute_postgres_view_ddl,
    },
    schema_ddl::DdlError,
};
use schema_model::{DataSourceProfile, DatabaseSnapshot, DatabaseType};
use serde::Deserialize;
use snapshot_store::{
    WriteAuditLogEntry, WriteAuditOperationKind, WriteAuditRiskLevel, WriteAuditStatus,
};
use sqlite_adapter::schema_edit;
use tauri::State;
use uuid::Uuid;

use crate::{
    AppState, CaptureSnapshotResult, connection_credentials, safe_store_error,
    schema_ddl::DdlReceipt,
    sqlite_source,
    write_guard::{
        DEFAULT_STATEMENT_PREVIEW_MAX_CHARS, WRITE_IN_PROGRESS_MESSAGE, WriteTargetFingerprint,
        record_write_audit, truncate_statement_preview, verify_network_write_allowed,
        verify_source_write_allowed,
    },
};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteViewDdlInput {
    pub source_id: Uuid,
    pub database_type: DatabaseType,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub database: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub profile_updated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub sqlite_file_path: Option<String>,
    pub action: ViewDdlAction,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteRoutineDdlInput {
    pub source_id: Uuid,
    pub database_type: DatabaseType,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: String,
    pub profile_updated_at: DateTime<Utc>,
    pub action: RoutineDdlAction,
}

const fn map_audit_risk(risk: ObjectDdlRiskLevel) -> WriteAuditRiskLevel {
    match risk {
        ObjectDdlRiskLevel::Medium => WriteAuditRiskLevel::Medium,
        ObjectDdlRiskLevel::High => WriteAuditRiskLevel::High,
    }
}

fn view_target_fingerprint(input: &ExecuteViewDdlInput) -> Result<WriteTargetFingerprint, String> {
    let profile_updated_at = input
        .profile_updated_at
        .ok_or_else(|| "The selected database connection target is incomplete.".to_owned())?;
    Ok(WriteTargetFingerprint {
        source_id: input.source_id,
        database_type: input.database_type,
        host: input.host.clone(),
        port: input.port,
        database: input.database.clone(),
        username: input.username.clone(),
        profile_updated_at,
    })
}

fn routine_target_fingerprint(input: &ExecuteRoutineDdlInput) -> WriteTargetFingerprint {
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
pub async fn execute_view_ddl(
    input: ExecuteViewDdlInput,
    state: State<'_, AppState>,
) -> Result<DdlReceipt, String> {
    let state = state.inner().clone();
    tokio::spawn(async move { execute_view(&state, input).await })
        .await
        .map_err(|_| "Unable to complete the view operation.".to_owned())?
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RoutineDdlReceipt {
    Refreshed {
        capture: Box<CaptureSnapshotResult>,
        warnings: Vec<String>,
    },
    RefreshFailed {
        message: String,
        warnings: Vec<String>,
    },
    OutcomeUnknown,
}

#[tauri::command]
pub async fn execute_routine_ddl(
    input: ExecuteRoutineDdlInput,
    state: State<'_, AppState>,
) -> Result<RoutineDdlReceipt, String> {
    let state = state.inner().clone();
    tokio::spawn(async move { execute_routine(&state, input).await })
        .await
        .map_err(|_| "Unable to complete the routine operation.".to_owned())?
}

enum ObjectDdlRunOutcome {
    OutcomeUnknown,
    Captured {
        capture: Result<DatabaseSnapshot, String>,
        warnings: Vec<String>,
    },
}

async fn execute_view(state: &AppState, input: ExecuteViewDdlInput) -> Result<DdlReceipt, String> {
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

    if input.database_type == DatabaseType::Sqlite {
        return execute_sqlite_view_locked(state, input).await;
    }

    let target = view_target_fingerprint(&input)?;
    let profile = verify_network_write_allowed(state, &target).await?;
    let admission = crate::write_guard::WriteAdmission::capture(state, &profile).await?;
    let built = match profile.database_type {
        DatabaseType::PostgreSql => {
            build_postgres_view_ddl(&input.action).map_err(|error| error.to_string())?
        }
        DatabaseType::MySql => build_mysql_view_ddl(&profile.database, &input.action)
            .map_err(|error| error.to_string())?,
        DatabaseType::Sqlite => {
            return Err(
                "The selected database connection changed. Review the statement again.".into(),
            );
        }
    };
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

    let capture = match run_network_view_ddl_and_inspect(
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
        ObjectDdlRunOutcome::OutcomeUnknown => return Ok(DdlReceipt::OutcomeUnknown),
        ObjectDdlRunOutcome::Captured { capture, .. } => capture,
    };

    Ok(match persist_capture(state, &target, capture).await {
        Ok(capture) => DdlReceipt::Refreshed {
            capture: Box::new(capture),
        },
        Err(message) => DdlReceipt::RefreshFailed { message },
    })
}

async fn execute_sqlite_view_locked(
    state: &AppState,
    input: ExecuteViewDdlInput,
) -> Result<DdlReceipt, String> {
    let profile = verify_source_write_allowed(state, input.source_id).await?;
    if profile.database_type != DatabaseType::Sqlite || profile.sqlite.is_none() {
        return Err("Select a live local SQLite connection to manage SQLite views.".into());
    }
    if let Some(updated_at) = input.profile_updated_at
        && updated_at != profile.updated_at
    {
        return Err("The selected SQLite connection changed. Review the statement again.".into());
    }
    let expected_path = input.sqlite_file_path.as_deref().ok_or_else(|| {
        "The selected SQLite file changed. Review the statement again.".to_owned()
    })?;
    let file = profile
        .sqlite
        .as_ref()
        .filter(|file| file.path == expected_path)
        .ok_or_else(|| {
            "The selected SQLite file changed. Review the statement again.".to_owned()
        })?;
    let built = build_sqlite_view_ddl(&input.action).map_err(|error| error.to_string())?;
    let started = Instant::now();
    let executed_at = Utc::now().to_rfc3339();
    let preview = Some(truncate_statement_preview(
        &built.combined_preview(),
        DEFAULT_STATEMENT_PREVIEW_MAX_CHARS,
    ));
    let ddl_result = {
        let admission = crate::write_guard::WriteAdmission::capture(state, &profile).await?;
        let _access = sqlite_source::access(file)?;
        admission.recheck(state, &profile).await?;
        schema_edit::execute_view_statements(Path::new(&file.path), &built.statements).await
    };
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let audit_entry = WriteAuditLogEntry {
        id: Uuid::new_v4(),
        source_id: profile.id,
        executed_at,
        operation_kind: WriteAuditOperationKind::ViewDdl,
        risk_level: map_audit_risk(built.risk_level),
        summary: built.summary,
        statement_preview: preview,
        rows_affected: None,
        duration_ms,
        status: if ddl_result.is_ok() {
            WriteAuditStatus::Succeeded
        } else {
            WriteAuditStatus::Failed
        },
        error_message: ddl_result
            .as_ref()
            .err()
            .map(|error| error.audit_message().to_owned()),
    };
    record_write_audit(state, audit_entry).await;
    ddl_result.map_err(|error| error.to_string())?;

    let expected_path_owned = expected_path.to_owned();
    Ok(
        match sqlite_source::capture_after_ddl(state, profile, &expected_path_owned).await {
            Ok(capture) => DdlReceipt::Refreshed {
                capture: Box::new(capture),
            },
            Err(message) => DdlReceipt::RefreshFailed { message },
        },
    )
}

async fn execute_routine(
    state: &AppState,
    input: ExecuteRoutineDdlInput,
) -> Result<RoutineDdlReceipt, String> {
    if input.database_type == DatabaseType::Sqlite {
        return Err("Stored functions and procedures are not supported by SQLite.".into());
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

    let target = routine_target_fingerprint(&input);
    let profile = verify_network_write_allowed(state, &target).await?;
    let admission = crate::write_guard::WriteAdmission::capture(state, &profile).await?;
    let built = match profile.database_type {
        DatabaseType::PostgreSql => {
            build_postgres_routine_ddl(&input.action).map_err(|error| error.to_string())?
        }
        DatabaseType::MySql => build_mysql_routine_ddl(&profile.database, &input.action)
            .map_err(|error| error.to_string())?,
        DatabaseType::Sqlite => {
            return Err("Stored functions and procedures are not supported by SQLite.".into());
        }
    };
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

    let (capture, warnings) = match run_network_routine_ddl_and_inspect(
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
        ObjectDdlRunOutcome::OutcomeUnknown => return Ok(RoutineDdlReceipt::OutcomeUnknown),
        ObjectDdlRunOutcome::Captured { capture, warnings } => (capture, warnings),
    };

    Ok(match persist_capture(state, &target, capture).await {
        Ok(capture) => RoutineDdlReceipt::Refreshed {
            capture: Box::new(capture),
            warnings,
        },
        Err(message) => RoutineDdlReceipt::RefreshFailed { message, warnings },
    })
}

#[allow(clippy::too_many_arguments)]
async fn run_network_view_ddl_and_inspect(
    state: &AppState,
    admission: crate::write_guard::WriteAdmission,
    profile: &DataSourceProfile,
    action: &ViewDdlAction,
    built: &BuiltObjectDdl,
    password: &str,
    tunnel: &crate::connection_security::Tunnel,
    connect_timeout: Duration,
    timeout: Duration,
) -> Result<ObjectDdlRunOutcome, String> {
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
        operation_kind: WriteAuditOperationKind::ViewDdl,
        risk_level: audit_risk,
        summary: built.summary.clone(),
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
            if let Err(error) = execute_postgres_view_ddl(&pool, &profile.database, action).await {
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
            Ok(ObjectDdlRunOutcome::Captured {
                capture,
                warnings: Vec::new(),
            })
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
            if let Err(error) = execute_mysql_view_ddl(&pool, &profile.database, action).await {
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
            Ok(ObjectDdlRunOutcome::Captured {
                capture,
                warnings: Vec::new(),
            })
        }
        DatabaseType::Sqlite => unreachable!("SQLite view DDL runs through its local file path"),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_network_routine_ddl_and_inspect(
    state: &AppState,
    admission: crate::write_guard::WriteAdmission,
    profile: &DataSourceProfile,
    action: &RoutineDdlAction,
    built: &BuiltObjectDdl,
    password: &str,
    tunnel: &crate::connection_security::Tunnel,
    connect_timeout: Duration,
    timeout: Duration,
) -> Result<ObjectDdlRunOutcome, String> {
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
        operation_kind: WriteAuditOperationKind::RoutineDdl,
        risk_level: audit_risk,
        summary: built.summary.clone(),
        statement_preview: preview.clone(),
        rows_affected: None,
        duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        status,
        error_message,
    };

    let failed = |error: &DdlError| {
        record(
            WriteAuditStatus::Failed,
            Some(error.audit_message().to_owned()),
        )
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
            let executed =
                match execute_postgres_routine_ddl(&pool, &profile.database, action).await {
                    Ok(executed) => executed,
                    Err(error) => {
                        pool.close().await;
                        record_write_audit(state, failed(&error)).await;
                        return ddl_run_failure(&error);
                    }
                };
            record_write_audit(state, record(WriteAuditStatus::Succeeded, None)).await;
            let capture =
                tokio::time::timeout(timeout, postgres_adapter::inspect_schema(&pool, profile.id))
                    .await
                    .map_err(|_| "PostgreSQL introspection timed out.".to_owned())
                    .and_then(|snapshot| snapshot.map_err(crate::safe_connection_error));
            pool.close().await;
            Ok(ObjectDdlRunOutcome::Captured {
                capture,
                warnings: executed.warnings,
            })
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
            let executed = match execute_mysql_routine_ddl(&pool, &profile.database, action).await {
                Ok(executed) => executed,
                Err(error) => {
                    pool.close().await;
                    record_write_audit(state, failed(&error)).await;
                    return ddl_run_failure(&error);
                }
            };
            record_write_audit(state, record(WriteAuditStatus::Succeeded, None)).await;
            let capture =
                tokio::time::timeout(timeout, mysql_adapter::inspect_schema(&pool, profile.id))
                    .await
                    .map_err(|_| "MySQL introspection timed out.".to_owned())
                    .and_then(|snapshot| snapshot.map_err(crate::safe_mysql_error));
            pool.close().await;
            Ok(ObjectDdlRunOutcome::Captured {
                capture,
                warnings: executed.warnings,
            })
        }
        DatabaseType::Sqlite => unreachable!("SQLite does not support stored routines"),
    }
}

fn ddl_run_failure(error: &DdlError) -> Result<ObjectDdlRunOutcome, String> {
    match error {
        DdlError::OutcomeUnknown => Ok(ObjectDdlRunOutcome::OutcomeUnknown),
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
    use crate::write_guard::{READ_ONLY_LOCK_MESSAGE, SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE};
    use query_engine::object_ddl::{RoutineKind, ViewSpec};
    use schema_model::{ConnectionEnvironment, ConnectionSecurity, SslMode};
    use snapshot_store::LocalSnapshotStore;
    use std::sync::Arc;
    use tokio::sync::Semaphore;

    fn sample_network_profile(
        database_type: DatabaseType,
        read_only_lock: bool,
    ) -> DataSourceProfile {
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

    fn view_input(profile: &DataSourceProfile, action: ViewDdlAction) -> ExecuteViewDdlInput {
        ExecuteViewDdlInput {
            source_id: profile.id,
            database_type: profile.database_type,
            host: profile.host.clone(),
            port: profile.port,
            database: profile.database.clone(),
            username: profile.username.clone(),
            profile_updated_at: Some(profile.updated_at),
            sqlite_file_path: profile.sqlite.as_ref().map(|file| file.path.clone()),
            action,
        }
    }

    fn routine_input(
        profile: &DataSourceProfile,
        action: RoutineDdlAction,
    ) -> ExecuteRoutineDdlInput {
        ExecuteRoutineDdlInput {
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

    fn simple_view_spec(schema: &str, name: &str, select_sql: &str) -> ViewSpec {
        ViewSpec {
            schema: schema.into(),
            name: name.into(),
            select_sql: select_sql.into(),
            materialized: false,
            with_data: true,
            algorithm: None,
            definer: None,
            sql_security: None,
            check_option: None,
            security_invoker: None,
            security_barrier: None,
            comment: None,
        }
    }

    fn simple_view_create(schema: &str, name: &str, select_sql: &str) -> ViewDdlAction {
        ViewDdlAction::Create {
            spec: simple_view_spec(schema, name, select_sql),
        }
    }

    #[cfg(not(feature = "mac-app-store"))]
    fn simple_view_replace(schema: &str, name: &str, select_sql: &str) -> ViewDdlAction {
        ViewDdlAction::Replace {
            spec: simple_view_spec(schema, name, select_sql),
        }
    }

    #[tokio::test]
    async fn view_and_routine_ddl_block_read_only_lock_server_scope_and_fingerprint_mismatch() {
        let locked_pg = sample_network_profile(DatabaseType::PostgreSql, true);
        let state = test_state(Some(&locked_pg)).await;

        let view_action = simple_view_create("public", "v_orders", "SELECT 1");
        assert_eq!(
            execute_view(&state, view_input(&locked_pg, view_action.clone()))
                .await
                .err()
                .as_deref(),
            Some(READ_ONLY_LOCK_MESSAGE)
        );

        let routine_action = RoutineDdlAction::Drop {
            routine_kind: RoutineKind::Function,
            schema: "public".into(),
            name: "calc_total".into(),
            signature: Some("calc_total(integer)".into()),
            identity_arguments: None,
            cascade: false,
        };
        assert_eq!(
            execute_routine(&state, routine_input(&locked_pg, routine_action.clone()))
                .await
                .err()
                .as_deref(),
            Some(READ_ONLY_LOCK_MESSAGE)
        );

        // Fingerprint mismatch
        let mut wrong_host_view = view_input(&locked_pg, view_action.clone());
        wrong_host_view.host = "other.db.internal".into();
        assert!(
            execute_view(&state, wrong_host_view)
                .await
                .err()
                .unwrap()
                .contains("connection changed")
        );

        let mut wrong_host_routine = routine_input(&locked_pg, routine_action.clone());
        wrong_host_routine.host = "other.db.internal".into();
        assert!(
            execute_routine(&state, wrong_host_routine)
                .await
                .err()
                .unwrap()
                .contains("connection changed")
        );

        // Server-scoped profile rejected
        let mut server = sample_network_profile(DatabaseType::MySql, false);
        server.database.clear();
        state.store.save_data_source(&server).await.unwrap();
        assert_eq!(
            execute_view(&state, view_input(&server, view_action))
                .await
                .err()
                .as_deref(),
            Some(SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE)
        );
        assert_eq!(
            execute_routine(&state, routine_input(&server, routine_action))
                .await
                .err()
                .as_deref(),
            Some(SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE)
        );
    }

    #[tokio::test]
    async fn routine_ddl_rejects_sqlite_and_write_gate_serializes_concurrent_calls() {
        let unlocked = sample_network_profile(DatabaseType::PostgreSql, false);
        let state = test_state(Some(&unlocked)).await;

        let mut sqlite_routine = routine_input(
            &unlocked,
            RoutineDdlAction::Drop {
                routine_kind: RoutineKind::Procedure,
                schema: "main".into(),
                name: "p".into(),
                signature: None,
                identity_arguments: None,
                cascade: false,
            },
        );
        sqlite_routine.database_type = DatabaseType::Sqlite;
        let err = execute_routine(&state, sqlite_routine).await.err().unwrap();
        assert!(err.contains("not supported by SQLite"));

        // Hold source_write_gate and verify both view and routine DDL fail fast with WRITE_IN_PROGRESS_MESSAGE
        let write_gate = crate::source_write_gate(&state, unlocked.id).await;
        let _held = write_gate.acquire_owned().await.unwrap();
        assert_eq!(
            execute_view(
                &state,
                view_input(&unlocked, simple_view_create("public", "v1", "SELECT 1")),
            )
            .await
            .err()
            .as_deref(),
            Some(WRITE_IN_PROGRESS_MESSAGE)
        );
        assert_eq!(
            execute_routine(
                &state,
                routine_input(
                    &unlocked,
                    RoutineDdlAction::Drop {
                        routine_kind: RoutineKind::Function,
                        schema: "public".into(),
                        name: "fn1".into(),
                        signature: None,
                        identity_arguments: None,
                        cascade: false,
                    },
                ),
            )
            .await
            .err()
            .as_deref(),
            Some(WRITE_IN_PROGRESS_MESSAGE)
        );
    }

    #[cfg(not(feature = "mac-app-store"))]
    fn sample_sqlite_profile(path: &Path, read_only_lock: bool) -> DataSourceProfile {
        let now = Utc::now();
        DataSourceProfile {
            sqlite: Some(schema_model::SqliteFile {
                path: path.to_string_lossy().into_owned(),
                access_directory: None,
            }),
            connection_sync: None,
            server_source_id: None,
            environment: None,
            read_only_lock,
            id: Uuid::new_v4(),
            display_name: "Local SQLite".into(),
            host: String::new(),
            port: 0,
            database: "views_workbench.sqlite".into(),
            username: String::new(),
            database_type: DatabaseType::Sqlite,
            ssl_mode: SslMode::Disable,
            security: ConnectionSecurity::default(),
            created_at: now,
            updated_at: now,
        }
    }

    #[cfg(not(feature = "mac-app-store"))]
    #[tokio::test]
    async fn sqlite_view_ddl_creates_replaces_rolls_back_and_drops_with_audit_and_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("views_workbench.sqlite");
        std::fs::write(&path, []).unwrap();
        schema_edit::execute(
            &path,
            "CREATE TABLE items (id INTEGER PRIMARY KEY, active INTEGER, title TEXT)",
        )
        .await
        .unwrap();

        let profile = sample_sqlite_profile(&path, false);
        let state = test_state(Some(&profile)).await;

        // Wrong file path rejected
        let mut wrong_path = view_input(
            &profile,
            simple_view_create("main", "active_items", "SELECT id, title FROM items"),
        );
        wrong_path.sqlite_file_path = Some("/nonexistent.sqlite".into());
        assert!(execute_view(&state, wrong_path).await.is_err());

        // Create SQLite view and verify refreshed snapshot contains it
        let create_action = simple_view_create(
            "main",
            "active_items",
            "SELECT id, title FROM items WHERE active = 1",
        );
        let DdlReceipt::Refreshed { capture } =
            execute_view(&state, view_input(&profile, create_action))
                .await
                .unwrap()
        else {
            panic!("expected refreshed snapshot after SQLite view create");
        };
        assert_eq!(capture.snapshot.schemas[0].views.len(), 1);
        assert_eq!(
            capture.snapshot.schemas[0].views[0].key.name,
            "active_items"
        );

        // Replace with invalid SQL fails and preserves existing view
        let invalid_replace = simple_view_replace(
            "main",
            "active_items",
            "SELECT id FROM items; DROP TABLE items",
        );
        assert!(
            execute_view(&state, view_input(&profile, invalid_replace))
                .await
                .is_err()
        );

        // Replace with valid SQL updates snapshot
        let valid_replace = simple_view_replace(
            "main",
            "active_items",
            "SELECT id FROM items WHERE active = 1",
        );
        let DdlReceipt::Refreshed { capture } =
            execute_view(&state, view_input(&profile, valid_replace))
                .await
                .unwrap()
        else {
            panic!("expected refreshed snapshot after SQLite view replace");
        };
        assert!(
            capture.snapshot.schemas[0].views[0]
                .definition
                .contains("SELECT id FROM items")
        );

        // Drop view
        let drop_action = ViewDdlAction::Drop {
            schema: "main".into(),
            name: "active_items".into(),
            materialized: false,
            cascade: false,
        };
        let DdlReceipt::Refreshed { capture } =
            execute_view(&state, view_input(&profile, drop_action))
                .await
                .unwrap()
        else {
            panic!("expected refreshed snapshot after SQLite view drop");
        };
        assert!(capture.snapshot.schemas[0].views.is_empty());

        // Read-only lock blocks SQLite view mutations
        let mut locked_sqlite = profile.clone();
        locked_sqlite.read_only_lock = true;
        state.store.save_data_source(&locked_sqlite).await.unwrap();
        let locked_err = execute_view(
            &state,
            view_input(
                &locked_sqlite,
                simple_view_create("main", "v_locked", "SELECT 1"),
            ),
        )
        .await
        .err();
        assert_eq!(locked_err.as_deref(), Some(READ_ONLY_LOCK_MESSAGE));

        // Verify write audit entries were recorded with ViewDdl kind and proper risk levels
        let audits = state
            .store
            .list_write_audit_log(profile.id, 10)
            .await
            .unwrap();
        assert_eq!(audits.len(), 3);
        assert_eq!(audits[0].operation_kind, WriteAuditOperationKind::ViewDdl);
        assert_eq!(audits[0].risk_level, WriteAuditRiskLevel::High);
        assert_eq!(audits[1].operation_kind, WriteAuditOperationKind::ViewDdl);
        assert_eq!(audits[1].risk_level, WriteAuditRiskLevel::Medium);
        assert_eq!(audits[2].operation_kind, WriteAuditOperationKind::ViewDdl);
        assert_eq!(audits[2].risk_level, WriteAuditRiskLevel::Medium);
    }
}
