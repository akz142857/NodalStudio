//! Read-only & controlled write query execution, cancellation, risk classification, and history commands.

#[allow(clippy::wildcard_imports)]
use crate::*;

use query_engine::{
    sql_risk::{SqlClassificationReport, SqlDialectKind, SqlRiskLevel},
    write_sql::{
        WriteSqlBatchOutcome, WriteSqlError, WriteSqlStatementResult, execute_write_sql_mysql,
        execute_write_sql_postgres,
    },
};
use schema_model::ConnectionEnvironment;
use snapshot_store::{
    WriteAuditLogEntry, WriteAuditOperationKind, WriteAuditRiskLevel, WriteAuditStatus,
};

/// Maximum concurrent read-only / table-browse queries permitted per data source.
pub(crate) const MAX_CONCURRENT_READS_PER_SOURCE: usize = 4;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClassifySqlInput {
    pub source_id: Uuid,
    pub sql: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExecuteWriteSqlInput {
    pub query_id: Uuid,
    pub source_id: Uuid,
    pub database_type: DatabaseType,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: String,
    pub profile_updated_at: chrono::DateTime<Utc>,
    pub sql: String,
    pub acknowledged_risk: SqlRiskLevel,
    #[serde(default)]
    pub confirmation_input: Option<String>,
    #[serde(default = "default_rollback_on_error")]
    pub rollback_on_error: bool,
    #[serde(default = "default_write_row_limit")]
    pub row_limit: u32,
    #[serde(default = "default_write_timeout_ms")]
    pub timeout_ms: u64,
}

const fn default_rollback_on_error() -> bool {
    true
}

const fn default_write_row_limit() -> u32 {
    query_engine::DEFAULT_ROW_LIMIT
}

const fn default_write_timeout_ms() -> u64 {
    query_engine::DEFAULT_TIMEOUT_MS
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WriteSqlExecutionResult {
    pub query_id: Uuid,
    pub highest_risk: SqlRiskLevel,
    pub contains_ddl: bool,
    pub classification: SqlClassificationReport,
    pub statements: Vec<WriteSqlStatementResult>,
    pub total_rows_affected: u64,
    pub duration_ms: u64,
    pub rolled_back: bool,
    pub ddl_refreshed: bool,
    pub refreshed_capture: Option<Box<CaptureSnapshotResult>>,
    pub refresh_error: Option<String>,
}

/// The execution task owns the registration, even after its IPC caller leaves.
#[must_use = "keep the registration until the query worker finishes"]
pub(crate) struct ActiveQueryRegistration {
    registry: Arc<Mutex<HashMap<Uuid, ActiveQueryEntry>>>,
    runtime: tokio::runtime::Handle,
    id: Uuid,
    finished: bool,
}

impl ActiveQueryRegistration {
    fn new(state: &AppState, id: Uuid) -> Self {
        Self {
            registry: Arc::clone(&state.active_queries),
            runtime: tokio::runtime::Handle::current(),
            id,
            finished: false,
        }
    }

    pub(crate) async fn finish(mut self) {
        self.registry.lock().await.remove(&self.id);
        self.finished = true;
    }
}

impl Drop for ActiveQueryRegistration {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        // Panic or task abort. Never block the executor while unwinding.
        // Until removal, registration rejects reuse of this ID.
        if let Ok(mut active) = self.registry.try_lock() {
            active.remove(&self.id);
        } else {
            let registry = Arc::clone(&self.registry);
            let id = self.id;
            self.runtime.spawn(async move {
                registry.lock().await.remove(&id);
            });
        }
    }
}

pub(crate) async fn register_active_read_query(
    state: &AppState,
    source_id: Uuid,
    query_id: Uuid,
    cancellation: CancellationToken,
) -> Result<ActiveQueryRegistration, QueryError> {
    let mut active = state.active_queries.lock().await;
    if active.contains_key(&query_id) {
        return Err(QueryError::Validation(
            "A query with this identifier is already running.".into(),
        ));
    }
    let active_reads = active
        .values()
        .filter(|(sid, _, kind)| *sid == source_id && *kind == ActiveQueryKind::Read)
        .count();
    if active_reads >= MAX_CONCURRENT_READS_PER_SOURCE {
        return Err(QueryError::Validation(format!(
            "Up to {MAX_CONCURRENT_READS_PER_SOURCE} concurrent read queries are allowed for this data source."
        )));
    }
    let registration = ActiveQueryRegistration::new(state, query_id);
    active.insert(query_id, (source_id, cancellation, ActiveQueryKind::Read));
    Ok(registration)
}

async fn register_active_write_query(
    state: &AppState,
    source_id: Uuid,
    query_id: Uuid,
    cancellation: CancellationToken,
) -> Result<ActiveQueryRegistration, String> {
    let mut active = state.active_queries.lock().await;
    if active.contains_key(&query_id) {
        return Err("A query with this identifier is already running.".to_owned());
    }
    let registration = ActiveQueryRegistration::new(state, query_id);
    active.insert(query_id, (source_id, cancellation, ActiveQueryKind::Write));
    Ok(registration)
}

#[tauri::command]
pub(crate) async fn execute_readonly_query(
    input: ExecuteReadonlyQueryInput,
    state: State<'_, AppState>,
    project_handoff: Option<crate::code_view::QueryHandoff>,
    adaptation_snapshot_id: Option<Uuid>,
    on_registered: Option<tauri::ipc::JavaScriptChannelId>,
    webview: tauri::Webview,
) -> Result<QueryExecutionResult, QueryCommandError> {
    let app = webview.app_handle().clone();
    let adaptation = app.state::<local_adaptation::LocalAdaptation>();
    let observation = adaptation_snapshot_id
        .filter(|_| !input.table_browse)
        .zip(adaptation.generation())
        .map(|(snapshot_id, generation)| {
            (input.source_id, snapshot_id, input.sql.clone(), generation)
        });
    let on_registered = on_registered.map(|channel| channel.channel_on(webview));
    let result =
        run_readonly_query_with_handoff(input, &state, on_registered, project_handoff).await;
    if result.is_ok()
        && let Some((source_id, snapshot_id, sql, generation)) = observation
    {
        local_adaptation::sql_usage::capture(&app, source_id, snapshot_id, sql, generation);
    }
    result
}

#[tauri::command]
pub(crate) async fn execute_table_preview_query(
    input: ExecuteReadonlyQueryInput,
    state: State<'_, AppState>,
    on_registered: tauri::ipc::Channel<()>,
) -> Result<QueryExecutionResult, QueryCommandError> {
    run_readonly_query(input, &state, Some(on_registered)).await
}

pub(crate) async fn run_readonly_query(
    input: ExecuteReadonlyQueryInput,
    state: &AppState,
    on_registered: Option<tauri::ipc::Channel<()>>,
) -> Result<QueryExecutionResult, QueryCommandError> {
    run_readonly_query_with_handoff(input, state, on_registered, None).await
}

async fn run_readonly_query_with_handoff(
    input: ExecuteReadonlyQueryInput,
    state: &AppState,
    on_registered: Option<tauri::ipc::Channel<()>>,
    project_handoff: Option<crate::code_view::QueryHandoff>,
) -> Result<QueryExecutionResult, QueryCommandError> {
    let query_id = input.query_id;
    let request = ExecuteQueryRequest {
        query_id,
        sql: input.sql.clone(),
        row_limit: input.row_limit,
        timeout_ms: input.timeout_ms,
        max_cell_bytes: query_engine::DEFAULT_CELL_BYTES,
        max_result_bytes: query_engine::DEFAULT_RESULT_BYTES,
    };
    let profile = state
        .store
        .get_data_source(input.source_id)
        .await
        .map_err(|_| query_command_error(query_id, QueryError::Connection))?
        .ok_or_else(|| query_command_error(query_id, QueryError::Connection))?;
    if let Some(handoff) = &project_handoff {
        crate::code_view::validate_query_handoff(state, &profile, handoff, &request.sql)
            .await
            .map_err(|message| query_command_error(query_id, QueryError::Validation(message)))?;
    }
    if profile.database_type == DatabaseType::Sqlite {
        return sqlite_source::query(state, profile, input, request, on_registered).await;
    }
    connection_credentials::require_binding(&profile)
        .map_err(|message| query_command_error(query_id, QueryError::Validation(message)))?;
    match profile.database_type {
        DatabaseType::Sqlite => request.validate_sqlite(),
        DatabaseType::PostgreSql => request.validate(),
        DatabaseType::MySql => request.validate_mysql(),
    }
    .map_err(|error| query_command_error(query_id, error))?;
    // Keep the mode fixed after acknowledging the query, even during a slow connection.
    let batch_postgres_setup = !input.table_browse
        && profile.database_type == DatabaseType::PostgreSql
        && state
            .store
            .get_app_settings()
            .await
            .is_ok_and(|settings| settings.advanced.postgres_batch_read_setup_enabled());
    let cancellation = CancellationToken::new();
    let registration =
        register_active_read_query(state, input.source_id, query_id, cancellation.clone())
            .await
            .map_err(|error| query_command_error(query_id, error))?;
    let _cancel_on_drop = cancellation.clone().drop_guard();
    if let Some(channel) = on_registered {
        let _ = channel.send(());
    }
    let state = state.clone();
    tokio::spawn(async move {
        let result = run_network_query(
            &state,
            profile,
            input,
            request,
            cancellation,
            project_handoff,
            batch_postgres_setup,
        )
        .await;
        registration.finish().await;
        result
    })
    .await
    .map_err(|_| query_command_error(query_id, QueryError::Internal))?
}

#[tauri::command]
pub(crate) async fn classify_sql_statement(
    input: ClassifySqlInput,
    state: State<'_, AppState>,
) -> Result<SqlClassificationReport, String> {
    classify_sql_for_state(&state, input).await
}

async fn classify_sql_for_state(
    state: &AppState,
    input: ClassifySqlInput,
) -> Result<SqlClassificationReport, String> {
    let profile = state
        .store
        .get_data_source(input.source_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "The selected data source no longer exists.".to_owned())?;
    let dialect = match profile.database_type {
        DatabaseType::PostgreSql => SqlDialectKind::PostgreSql,
        DatabaseType::MySql => SqlDialectKind::MySql,
        DatabaseType::Sqlite => {
            return Err(
                "Controlled write SQL mode is only available for PostgreSQL and MySQL connections."
                    .to_owned(),
            );
        }
    };
    crate::write_guard::ensure_database_scoped_profile(&profile)?;
    let effective = crate::write_guard::resolve_effective_safety(&state.store, &profile).await?;
    let is_production = effective.environment == Some(ConnectionEnvironment::Production);
    query_engine::sql_risk::classify_sql(dialect, &profile.database, is_production, &input.sql)
        .map_err(|error| error.public_message())
}

#[tauri::command]
pub(crate) async fn execute_write_sql(
    input: ExecuteWriteSqlInput,
    state: State<'_, AppState>,
    on_registered: Option<tauri::ipc::JavaScriptChannelId>,
    webview: tauri::Webview,
) -> Result<WriteSqlExecutionResult, String> {
    let on_registered = on_registered.map(|channel| channel.channel_on(webview));
    run_write_sql(&state, input, on_registered).await
}

const fn map_audit_risk(risk: SqlRiskLevel) -> WriteAuditRiskLevel {
    match risk {
        SqlRiskLevel::Safe => WriteAuditRiskLevel::Safe,
        SqlRiskLevel::Medium => WriteAuditRiskLevel::Medium,
        SqlRiskLevel::High => WriteAuditRiskLevel::High,
    }
}

async fn run_write_sql(
    state: &AppState,
    input: ExecuteWriteSqlInput,
    on_registered: Option<tauri::ipc::Channel<()>>,
) -> Result<WriteSqlExecutionResult, String> {
    if input.database_type == DatabaseType::Sqlite {
        return Err(
            "Controlled write SQL mode is only available for PostgreSQL and MySQL connections. Use the local SQLite tools instead."
                .to_owned(),
        );
    }
    if input.row_limit == 0 || input.row_limit > query_engine::MAX_ROW_LIMIT {
        return Err(format!(
            "Row limit must be between 1 and {}.",
            query_engine::MAX_ROW_LIMIT
        ));
    }
    if input.timeout_ms == 0 || input.timeout_ms > query_engine::MAX_TIMEOUT_MS {
        return Err(format!(
            "Timeout must be between 1 and {} milliseconds.",
            query_engine::MAX_TIMEOUT_MS
        ));
    }

    let write_gate = crate::source_write_gate(state, input.source_id).await;
    let write_permit = write_gate.try_acquire_owned().map_err(|_| {
        "Another write operation is already running for this data source. Wait for it to finish before retrying."
            .to_owned()
    })?;

    let target = crate::write_guard::WriteTargetFingerprint {
        source_id: input.source_id,
        database_type: input.database_type,
        host: input.host.clone(),
        port: input.port,
        database: input.database.clone(),
        username: input.username.clone(),
        profile_updated_at: input.profile_updated_at,
    };
    let profile = crate::write_guard::verify_network_write_allowed(state, &target).await?;

    let dialect = match profile.database_type {
        DatabaseType::PostgreSql => SqlDialectKind::PostgreSql,
        DatabaseType::MySql => SqlDialectKind::MySql,
        DatabaseType::Sqlite => {
            return Err(
                "Controlled write SQL mode is only available for PostgreSQL and MySQL connections."
                    .to_owned(),
            );
        }
    };
    crate::write_guard::ensure_database_scoped_profile(&profile)?;
    let admission = crate::write_guard::WriteAdmission::capture(state, &profile).await?;
    let effective = admission.safety;
    let is_production = effective.environment == Some(ConnectionEnvironment::Production);
    let report =
        query_engine::sql_risk::classify_sql(dialect, &profile.database, is_production, &input.sql)
            .map_err(|error| error.public_message())?;

    // Fail closed before connecting if the script disables autocommit or leaves an explicit tx open.
    query_engine::write_sql::validate_explicit_tx_batch(dialect, &report)
        .map_err(|error| error.to_string())?;

    if input.acknowledged_risk < report.highest_risk {
        return Err(format!(
            "Explicit confirmation for {:?} risk SQL is required before execution.",
            report.highest_risk
        ));
    }
    if report.requires_target_confirmation {
        let expected = profile.database.trim();
        if expected.is_empty() {
            return Err(crate::write_guard::SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE.to_owned());
        }
        let provided = input.confirmation_input.as_deref().map(str::trim);
        if provided != Some(expected) {
            return Err(format!(
                "High-risk SQL on a production database requires typing the target database name ({expected}) to confirm."
            ));
        }
    }

    connection_credentials::require_binding(&profile)?;

    let query_id = input.query_id;
    let cancellation = CancellationToken::new();
    let registration =
        register_active_write_query(state, profile.id, query_id, cancellation.clone()).await?;
    let _cancel_on_drop = cancellation.clone().drop_guard();
    if let Some(channel) = on_registered {
        let _ = channel.send(());
    }

    let state_owned = state.clone();
    tokio::spawn(async move {
        let _write_permit = write_permit;
        let result = execute_write_sql_owned(
            &state_owned,
            profile,
            target,
            input,
            report,
            cancellation,
            admission,
        )
        .await;
        registration.finish().await;
        result
    })
    .await
    .map_err(|_| "Unable to complete the write SQL operation.".to_owned())?
}

async fn execute_write_sql_batch(
    pool: &DatabasePool,
    database: &str,
    report: &SqlClassificationReport,
    input: &ExecuteWriteSqlInput,
    cancellation: &CancellationToken,
) -> Result<WriteSqlBatchOutcome, WriteSqlError> {
    match pool {
        DatabasePool::MySql(pool) => {
            execute_write_sql_mysql(
                pool,
                database,
                report,
                input.row_limit,
                input.timeout_ms,
                input.rollback_on_error,
                cancellation,
            )
            .await
        }
        DatabasePool::Postgres(pool) => {
            execute_write_sql_postgres(
                pool,
                database,
                report,
                input.row_limit,
                input.timeout_ms,
                input.rollback_on_error,
                cancellation,
            )
            .await
        }
    }
}

struct WriteSqlAuditTemplate {
    source_id: Uuid,
    executed_at: String,
    risk_level: WriteAuditRiskLevel,
    summary: String,
    statement_preview: Option<String>,
}

impl WriteSqlAuditTemplate {
    fn new(
        profile: &DataSourceProfile,
        report: &SqlClassificationReport,
        sql: &str,
        query_id: Uuid,
    ) -> Self {
        Self {
            source_id: profile.id,
            executed_at: Utc::now().to_rfc3339(),
            risk_level: map_audit_risk(report.highest_risk),
            summary: format!(
                "Write SQL on {} ({} statement{}) · {query_id}",
                profile.database,
                report.statement_count,
                if report.statement_count == 1 { "" } else { "s" }
            ),
            statement_preview: Some(crate::write_guard::truncate_statement_preview(
                sql,
                crate::write_guard::DEFAULT_STATEMENT_PREVIEW_MAX_CHARS,
            )),
        }
    }

    fn failure(&self, error: &WriteSqlError, elapsed: u64) -> WriteAuditLogEntry {
        let status = if error.is_cancelled() {
            WriteAuditStatus::Cancelled
        } else if error.rolled_back() {
            WriteAuditStatus::RolledBack
        } else {
            WriteAuditStatus::Failed
        };
        self.entry(
            status,
            None,
            elapsed,
            Some(error.audit_message().to_owned()),
        )
    }

    fn entry(
        &self,
        status: WriteAuditStatus,
        rows_affected: Option<u64>,
        duration_ms: u64,
        error_message: Option<String>,
    ) -> WriteAuditLogEntry {
        WriteAuditLogEntry {
            id: Uuid::new_v4(),
            source_id: self.source_id,
            executed_at: self.executed_at.clone(),
            operation_kind: WriteAuditOperationKind::WriteSql,
            risk_level: self.risk_level,
            summary: self.summary.clone(),
            statement_preview: self.statement_preview.clone(),
            rows_affected,
            duration_ms,
            status,
            error_message,
        }
    }
}

#[allow(clippy::too_many_lines)]
async fn execute_write_sql_owned(
    state: &AppState,
    profile: DataSourceProfile,
    target: crate::write_guard::WriteTargetFingerprint,
    input: ExecuteWriteSqlInput,
    report: SqlClassificationReport,
    cancellation: CancellationToken,
    admission: crate::write_guard::WriteAdmission,
) -> Result<WriteSqlExecutionResult, String> {
    let started = std::time::Instant::now();
    let audit = WriteSqlAuditTemplate::new(&profile, &report, &input.sql, input.query_id);

    let session = tokio::select! {
        biased;
        () = cancellation.cancelled() => {
            let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            crate::write_guard::record_operation_audit(
                state, input.query_id,
                audit.entry(WriteAuditStatus::Cancelled, None, elapsed, Some("Cancelled".to_owned())),
            ).await;
            return Err("Execution was cancelled.".to_owned());
        }
        prepared = prepare_read_session(state, &profile, None) => match prepared {
            Ok(session) => session,
            Err(error) => {
                let message = error.public_message();
                let audit_msg = match &error {
                    QueryError::Timeout => "Timed out",
                    QueryError::Cancelled => "Cancelled",
                    QueryError::Validation(_) => "Validation error",
                    _ => "Connection error",
                };
                let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                crate::write_guard::record_operation_audit(
                    state, input.query_id,
                    audit.entry(WriteAuditStatus::Failed, None, elapsed, Some(audit_msg.to_owned())),
                ).await;
                return Err(message);
            }
        },
    };

    if let Err(message) = admission.recheck(state, &profile).await {
        let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        crate::write_guard::record_operation_audit(
            state,
            input.query_id,
            audit.entry(
                WriteAuditStatus::Failed,
                None,
                elapsed,
                Some("Dispatch authorization failed".into()),
            ),
        )
        .await;
        return Err(message);
    }
    let outcome = execute_write_sql_batch(
        &session.pool,
        &profile.database,
        &report,
        &input,
        &cancellation,
    )
    .await;

    mark_write_finalizing(state, input.query_id).await;
    match outcome {
        Ok(batch) => {
            let audit_status = if batch.rolled_back {
                WriteAuditStatus::RolledBack
            } else {
                WriteAuditStatus::Succeeded
            };
            crate::write_guard::record_operation_audit(
                state,
                input.query_id,
                audit.entry(
                    audit_status,
                    Some(batch.total_rows_affected),
                    batch.duration_ms,
                    None,
                ),
            )
            .await;
            let (ddl_refreshed, refreshed_capture, refresh_error) =
                if report.contains_ddl && !batch.rolled_back {
                    match refresh_snapshot_after_write_ddl(state, &profile, &target, &session.pool)
                        .await
                    {
                        Ok(capture) => (true, Some(Box::new(capture)), None),
                        Err(message) => (false, None, Some(message)),
                    }
                } else {
                    (false, None, None)
                };
            Ok(WriteSqlExecutionResult {
                query_id: input.query_id,
                highest_risk: report.highest_risk,
                contains_ddl: report.contains_ddl,
                classification: report,
                statements: batch.statements,
                total_rows_affected: batch.total_rows_affected,
                duration_ms: batch.duration_ms,
                rolled_back: batch.rolled_back,
                ddl_refreshed,
                refreshed_capture,
                refresh_error,
            })
        }
        Err(error) => {
            let message = error.to_string();
            let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            crate::write_guard::record_operation_audit(
                state,
                input.query_id,
                audit.failure(&error, elapsed),
            )
            .await;
            Err(message)
        }
    }
}

async fn refresh_snapshot_after_write_ddl(
    state: &AppState,
    profile: &DataSourceProfile,
    target: &crate::write_guard::WriteTargetFingerprint,
    pool: &DatabasePool,
) -> Result<CaptureSnapshotResult, String> {
    let gate = crate::snapshot_capture_gate(state, profile.id).await;
    let _permit = tokio::time::timeout(Duration::from_secs(15), gate.acquire_owned())
        .await
        .map_err(|_| "A database snapshot is still being captured. Refresh manually.".to_owned())?
        .map_err(|_| "Unable to lock the schema workspace for refresh.".to_owned())?;
    let settings = state
        .store
        .get_data_source_settings(profile.id)
        .await
        .map_err(safe_store_error)?;
    let timeout = Duration::from_secs(u64::from(settings.refresh.introspection_timeout_seconds));
    let snapshot = match pool {
        DatabasePool::MySql(pool) => {
            tokio::time::timeout(timeout, mysql_adapter::inspect_schema(pool, profile.id))
                .await
                .map_err(|_| "MySQL introspection timed out after DDL.".to_owned())?
                .map_err(crate::safe_mysql_error)?
        }
        DatabasePool::Postgres(pool) => {
            tokio::time::timeout(timeout, postgres_adapter::inspect_schema(pool, profile.id))
                .await
                .map_err(|_| "PostgreSQL introspection timed out after DDL.".to_owned())?
                .map_err(crate::safe_connection_error)?
        }
    };
    let latest_profile = state
        .store
        .get_data_source(target.source_id)
        .await
        .map_err(safe_store_error)?
        .filter(|candidate| target.matches_profile(candidate))
        .ok_or("The selected database connection changed after the statement completed.")?;
    state
        .store
        .save_captured_snapshot_for(&latest_profile, &snapshot)
        .await
        .map_err(safe_store_error)
}

async fn run_network_query(
    state: &AppState,
    profile: DataSourceProfile,
    input: ExecuteReadonlyQueryInput,
    request: ExecuteQueryRequest,
    cancellation: CancellationToken,
    handoff: Option<crate::code_view::QueryHandoff>,
    batch_postgres_setup: bool,
) -> Result<QueryExecutionResult, QueryCommandError> {
    let query_id = input.query_id;
    let started = std::time::Instant::now();
    let executed_at = Utc::now().to_rfc3339();
    let session = tokio::select! {
        biased;
        () = cancellation.cancelled() => return Err(query_command_error(query_id, QueryError::Cancelled)),
        prepared = prepare_read_session(state, &profile, None) => prepared.map_err(|error| query_command_error(query_id, error))?,
    };
    let result = if let Some(handoff) = handoff {
        crate::code_view::validate_query_handoff(state, &profile, &handoff, &request.sql)
            .await
            .map_err(|message| query_command_error(query_id, QueryError::Validation(message)))?;
        let DatabasePool::MySql(pool) = &session.pool else {
            return Err(query_command_error(query_id, QueryError::Connection));
        };
        query_engine::execute_mysql_query_for_database(
            pool,
            &request,
            &cancellation,
            handoff.database(),
        )
        .await
    } else if batch_postgres_setup && let DatabasePool::Postgres(pool) = &session.pool {
        query_engine::execute_postgres_query_with_batched_setup(pool, &request, &cancellation).await
    } else {
        execute_prepared_network_query(&session, &request, &cancellation).await
    };

    // Generated page SQL includes boundary values read from the table.
    if input.table_browse {
        return result.map_err(|error| query_command_error(query_id, error));
    }
    let history = match &result {
        Ok(value) => QueryHistoryEntry {
            id: Uuid::new_v4(),
            source_id: input.source_id,
            executed_at,
            sql_text: input.sql,
            duration_ms: value.duration_ms,
            row_count: value.row_count,
            status: "succeeded".into(),
            error_kind: None,
        },
        Err(error) => QueryHistoryEntry {
            id: Uuid::new_v4(),
            source_id: input.source_id,
            executed_at,
            sql_text: input.sql,
            duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            row_count: 0,
            status: if matches!(error, QueryError::Cancelled) {
                "cancelled".into()
            } else {
                "failed".into()
            },
            error_kind: Some(error.kind().into()),
        },
    };
    let _ = state.store.save_query_history(&history).await;
    result.map_err(|error| query_command_error(query_id, error))
}

pub(crate) async fn execute_prepared_network_query(
    session: &connection_sessions::Session,
    request: &ExecuteQueryRequest,
    cancellation: &CancellationToken,
) -> Result<QueryExecutionResult, QueryError> {
    match &session.pool {
        DatabasePool::Postgres(pool) => execute_postgres_query(pool, request, cancellation).await,
        DatabasePool::MySql(pool) => {
            query_engine::execute_mysql_query(pool, request, cancellation).await
        }
    }
}

pub(crate) async fn prepare_query_connection(
    state: &AppState,
    profile: &DataSourceProfile,
) -> Result<(String, connection_security::Tunnel, Duration), QueryError> {
    let (password, ssh_password, timeout) = query_credentials(state, profile).await?;
    connection_security::validate(&profile.security, profile.ssl_mode)
        .map_err(QueryError::Validation)?;
    let tunnel = connection_security::Tunnel::open(
        &profile.security,
        &profile.host,
        profile.port,
        profile.database_type,
        ssh_password.as_deref(),
    )
    .await
    .map_err(QueryError::Validation)?;
    Ok((password, tunnel, timeout))
}

pub(crate) async fn query_credentials(
    state: &AppState,
    profile: &DataSourceProfile,
) -> Result<(String, Option<String>, Duration), QueryError> {
    let profile_id = profile.id;
    let security = profile.security.clone();
    let (password, ssh_password) = tokio::task::spawn_blocking(move || {
        let password = credential_entry(profile_id)
            .and_then(|entry| entry.get_password().map_err(|_| String::new()))
            .map_err(|_| QueryError::Connection)?;
        let ssh_password = connection_credentials::resolve_ssh(Some(profile_id), &security, None)
            .map_err(QueryError::Validation)?;
        Ok::<_, QueryError>((password, ssh_password))
    })
    .await
    .map_err(|_| QueryError::Internal)??;
    let source_settings = state
        .store
        .get_data_source_settings(profile.id)
        .await
        .map_err(|_| QueryError::Connection)?;
    let timeout = Duration::from_secs(u64::from(
        source_settings.refresh.connection_timeout_seconds,
    ));
    Ok((password, ssh_password, timeout))
}

pub(crate) async fn prepare_read_session(
    state: &AppState,
    profile: &DataSourceProfile,
    limit: Option<Duration>,
) -> Result<connection_sessions::Session, QueryError> {
    let (password, ssh_password, timeout) = query_credentials(state, profile).await?;
    let connect = state
        .sessions
        .open(profile, &password, ssh_password.as_deref(), timeout, || {});
    let session = if let Some(limit) = limit {
        tokio::time::timeout(limit, connect)
            .await
            .map_err(|_| QueryError::Timeout)?
    } else {
        connect.await
    };
    session.map_err(|error| match error.stage {
        "configuration" | "ssh" => QueryError::Validation(error.message),
        _ => QueryError::Connection,
    })
}

#[tauri::command]
pub(crate) async fn cancel_query(
    input: QueryIdInput,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    cancel_query_for_state(&state, input.query_id).await
}

// Keep the ID reserved through audit and schema refresh. Only the owning
// task removes it, so its cleanup cannot deregister a later query.
async fn mark_write_finalizing(state: &AppState, query_id: Uuid) {
    if let Some((_, _, kind)) = state.active_queries.lock().await.get_mut(&query_id) {
        *kind = ActiveQueryKind::FinalizingWrite;
    }
}

async fn cancel_query_for_state(state: &AppState, query_id: Uuid) -> Result<bool, String> {
    let active = state.active_queries.lock().await;
    let Some((_, cancellation, ActiveQueryKind::Read | ActiveQueryKind::Write)) =
        active.get(&query_id)
    else {
        return Ok(false);
    };
    cancellation.cancel();
    Ok(true)
}

#[tauri::command]
pub(crate) async fn list_query_history(
    input: QueryHistoryInput,
    state: State<'_, AppState>,
) -> Result<Vec<QueryHistoryEntry>, String> {
    state
        .store
        .list_query_history(input.source_id, input.limit.unwrap_or(100))
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn delete_query_history(
    input: DeleteQueryHistoryInput,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    state
        .store
        .delete_query_history(input.source_id, input.history_id)
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub(crate) async fn clear_query_history(
    input: SourceInput,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    state
        .store
        .clear_query_history(input.source_id)
        .await
        .map_err(safe_store_error)
}

#[allow(clippy::needless_pass_by_value)]
pub(crate) fn query_command_error(query_id: Uuid, error: QueryError) -> QueryCommandError {
    QueryCommandError {
        query_id,
        kind: error.kind().into(),
        message: error.public_message(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::write_guard::READ_ONLY_LOCK_MESSAGE;
    use schema_model::{ConnectionSecurity, SslMode};
    use snapshot_store::LocalSnapshotStore;

    fn sample_profile(
        database_type: DatabaseType,
        environment: Option<ConnectionEnvironment>,
        read_only_lock: bool,
    ) -> DataSourceProfile {
        let now = Utc::now();
        DataSourceProfile {
            sqlite: None,
            connection_sync: None,
            server_source_id: None,
            environment,
            read_only_lock,
            id: Uuid::new_v4(),
            display_name: "Orders DB".into(),
            host: "db.internal".into(),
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

    async fn test_state(profiles: &[&DataSourceProfile]) -> AppState {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        for profile in profiles {
            store.save_data_source(profile).await.unwrap();
        }
        AppState {
            sessions: ConnectionSessions::default(),
            store,
            ai_limiter: Arc::new(Semaphore::new(1)),
            snapshot_captures: Arc::default(),
            cloud_operations: Arc::default(),
            active_queries: Arc::default(),
            write_gates: Arc::default(),
            global_read_only: crate::write_guard::GlobalReadOnlyState::new(false),
        }
    }

    fn write_input(
        profile: &DataSourceProfile,
        sql: &str,
        acknowledged_risk: SqlRiskLevel,
        confirmation_input: Option<&str>,
    ) -> ExecuteWriteSqlInput {
        ExecuteWriteSqlInput {
            query_id: Uuid::new_v4(),
            source_id: profile.id,
            database_type: profile.database_type,
            host: profile.host.clone(),
            port: profile.port,
            database: profile.database.clone(),
            username: profile.username.clone(),
            profile_updated_at: profile.updated_at,
            sql: sql.to_owned(),
            acknowledged_risk,
            confirmation_input: confirmation_input.map(str::to_owned),
            rollback_on_error: true,
            row_limit: query_engine::DEFAULT_ROW_LIMIT,
            timeout_ms: query_engine::DEFAULT_TIMEOUT_MS,
        }
    }

    #[tokio::test]
    async fn panicking_owners_release_read_and_finalizing_write_registrations() {
        let state = test_state(&[]).await;
        let source = Uuid::new_v4();
        let id = Uuid::new_v4();
        for write in [false, true] {
            let registration = if write {
                let slot =
                    register_active_write_query(&state, source, id, CancellationToken::new())
                        .await
                        .unwrap();
                mark_write_finalizing(&state, id).await;
                assert!(!cancel_query_for_state(&state, id).await.unwrap());
                slot
            } else {
                register_active_read_query(&state, source, id, CancellationToken::new())
                    .await
                    .unwrap()
            };
            let worker = tokio::spawn(async move {
                let _registration = registration;
                panic!("simulated query worker failure");
            });
            assert!(worker.await.unwrap_err().is_panic());
            assert!(state.active_queries.lock().await.is_empty());
        }
    }

    #[tokio::test]
    async fn dropping_an_unpolled_worker_with_a_busy_registry_defers_cleanup_once() {
        let state = test_state(&[]).await;
        let source = Uuid::new_v4();
        let id = Uuid::new_v4();
        let registration = register_active_read_query(&state, source, id, CancellationToken::new())
            .await
            .unwrap();
        let worker = registration.finish();
        {
            let active = state.active_queries.lock().await;
            drop(worker);
            assert!(active.contains_key(&id));
        }
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while state.active_queries.lock().await.contains_key(&id) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();

        let replacement = register_active_read_query(&state, source, id, CancellationToken::new())
            .await
            .unwrap();
        tokio::task::yield_now().await;
        assert!(state.active_queries.lock().await.contains_key(&id));
        replacement.finish().await;
        assert!(state.active_queries.lock().await.is_empty());
    }

    #[tokio::test]
    async fn concurrent_read_slots_allow_up_to_four_per_source_and_cancel_individually() {
        let state = test_state(&[]).await;
        let source_a = Uuid::new_v4();
        let source_b = Uuid::new_v4();

        let mut tokens = Vec::new();
        for _ in 0..MAX_CONCURRENT_READS_PER_SOURCE {
            let query_id = Uuid::new_v4();
            let token = CancellationToken::new();
            let registration =
                register_active_read_query(&state, source_a, query_id, token.clone())
                    .await
                    .expect("read slot within cap must succeed");
            tokens.push((query_id, token, registration));
        }

        // 5th concurrent read on source A is rejected cleanly.
        let fifth =
            register_active_read_query(&state, source_a, Uuid::new_v4(), CancellationToken::new())
                .await;
        assert!(matches!(fifth, Err(QueryError::Validation(_))));

        // A read on source B is unaffected by source A's cap.
        let source_b_query = Uuid::new_v4();
        let _other_read =
            register_active_read_query(&state, source_b, source_b_query, CancellationToken::new())
                .await
                .expect("separate source has independent read slots");

        // An active write on source A also does not steal from read slots or fail on read cap.
        let write_id = Uuid::new_v4();
        let write_token = CancellationToken::new();
        let _write = register_active_write_query(&state, source_a, write_id, write_token.clone())
            .await
            .expect("write registration must not be blocked by read slots");

        // Cancelling query #1 cancels only query #1 (leaving #0, #2, #3 untouched).
        assert!(cancel_query_for_state(&state, tokens[1].0).await.unwrap());
        assert!(tokens[1].1.is_cancelled());
        assert!(!tokens[0].1.is_cancelled());
        assert!(!tokens[2].1.is_cancelled());
        assert!(!tokens[3].1.is_cancelled());
        assert!(!write_token.is_cancelled());

        // Cancelling the write query cancels only the write token.
        assert!(cancel_query_for_state(&state, write_id).await.unwrap());
        assert!(write_token.is_cancelled());

        mark_write_finalizing(&state, write_id).await;
        assert!(!cancel_query_for_state(&state, write_id).await.unwrap());
        assert!(
            register_active_write_query(&state, source_b, write_id, CancellationToken::new())
                .await
                .is_err()
        );

        // Removing finished read #1 frees a slot for a new read on source A.
        tokens.swap_remove(1).2.finish().await;
        let _replacement =
            register_active_read_query(&state, source_a, Uuid::new_v4(), CancellationToken::new())
                .await
                .expect("slot freed after removal");
    }

    #[tokio::test]
    async fn classify_sql_statement_flags_production_high_risk_and_rejects_sqlite() {
        let prod_mysql = sample_profile(
            DatabaseType::MySql,
            Some(ConnectionEnvironment::Production),
            false,
        );
        let dev_pg = sample_profile(
            DatabaseType::PostgreSql,
            Some(ConnectionEnvironment::Development),
            false,
        );
        let sqlite = sample_profile(DatabaseType::Sqlite, None, false);
        let state = test_state(&[&prod_mysql, &dev_pg, &sqlite]).await;

        let prod_report = classify_sql_for_state(
            &state,
            ClassifySqlInput {
                source_id: prod_mysql.id,
                sql: "DELETE FROM orders".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(prod_report.highest_risk, SqlRiskLevel::High);
        assert!(prod_report.requires_target_confirmation);
        assert_eq!(prod_report.confirmation_target.as_deref(), Some("orders"));

        let dev_report = classify_sql_for_state(
            &state,
            ClassifySqlInput {
                source_id: dev_pg.id,
                sql: "DROP TABLE temp_logs".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(dev_report.highest_risk, SqlRiskLevel::High);
        assert!(!dev_report.requires_target_confirmation);
        assert_eq!(dev_report.confirmation_target, None);

        let sqlite_err = classify_sql_for_state(
            &state,
            ClassifySqlInput {
                source_id: sqlite.id,
                sql: "DELETE FROM items".into(),
            },
        )
        .await
        .unwrap_err();
        assert!(sqlite_err.contains("PostgreSQL and MySQL"));
    }

    #[tokio::test]
    async fn execute_write_sql_blocks_read_only_lock_and_mismatched_fingerprint() {
        let locked = sample_profile(
            DatabaseType::MySql,
            Some(ConnectionEnvironment::Production),
            true,
        );
        let unlocked = sample_profile(
            DatabaseType::PostgreSql,
            Some(ConnectionEnvironment::Staging),
            false,
        );
        let state = test_state(&[&locked, &unlocked]).await;

        let locked_err = run_write_sql(
            &state,
            write_input(
                &locked,
                "UPDATE users SET active = 0 WHERE id = 1",
                SqlRiskLevel::Medium,
                None,
            ),
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(locked_err, READ_ONLY_LOCK_MESSAGE);

        let mut mismatched = write_input(
            &unlocked,
            "UPDATE users SET active = 0 WHERE id = 1",
            SqlRiskLevel::Medium,
            None,
        );
        mismatched.host = "other.db.internal".into();
        let mismatch_err = run_write_sql(&state, mismatched, None).await.unwrap_err();
        assert!(mismatch_err.contains("connection changed"));
    }

    #[tokio::test]
    async fn execute_write_sql_rejects_insufficient_acknowledged_risk() {
        let profile = sample_profile(
            DatabaseType::PostgreSql,
            Some(ConnectionEnvironment::Development),
            false,
        );
        let state = test_state(&[&profile]).await;

        let medium_skipped = run_write_sql(
            &state,
            write_input(
                &profile,
                "UPDATE users SET active = false WHERE id = 1",
                SqlRiskLevel::Safe,
                None,
            ),
            None,
        )
        .await
        .unwrap_err();
        assert!(medium_skipped.contains("Explicit confirmation"));

        let high_skipped = run_write_sql(
            &state,
            write_input(&profile, "DELETE FROM users", SqlRiskLevel::Medium, None),
            None,
        )
        .await
        .unwrap_err();
        assert!(high_skipped.contains("Explicit confirmation"));
    }

    #[tokio::test]
    async fn execute_write_sql_rejects_missing_or_wrong_prod_confirmation_input() {
        let prod = sample_profile(
            DatabaseType::MySql,
            Some(ConnectionEnvironment::Production),
            false,
        );
        let state = test_state(&[&prod]).await;

        let missing = run_write_sql(
            &state,
            write_input(&prod, "DROP TABLE users", SqlRiskLevel::High, None),
            None,
        )
        .await
        .unwrap_err();
        assert!(missing.contains("orders"));

        let wrong = run_write_sql(
            &state,
            write_input(
                &prod,
                "DROP TABLE users",
                SqlRiskLevel::High,
                Some("wrong_db"),
            ),
            None,
        )
        .await
        .unwrap_err();
        assert!(wrong.contains("orders"));
    }

    #[tokio::test]
    async fn execute_write_sql_rejects_sqlite_and_concurrent_write_on_same_source() {
        let prod = sample_profile(
            DatabaseType::MySql,
            Some(ConnectionEnvironment::Production),
            false,
        );
        let sqlite = sample_profile(DatabaseType::Sqlite, None, false);
        let state = test_state(&[&prod, &sqlite]).await;

        let sqlite_err = run_write_sql(
            &state,
            write_input(
                &sqlite,
                "DELETE FROM t WHERE id = 1",
                SqlRiskLevel::Medium,
                None,
            ),
            None,
        )
        .await
        .unwrap_err();
        assert!(sqlite_err.contains("SQLite"));

        // Hold the exclusive write gate to simulate an in-flight write on `prod`.
        let gate = crate::source_write_gate(&state, prod.id).await;
        let _held = gate.acquire_owned().await.unwrap();
        let busy_err = run_write_sql(
            &state,
            write_input(
                &prod,
                "UPDATE users SET active = 1 WHERE id = 1",
                SqlRiskLevel::Medium,
                None,
            ),
            None,
        )
        .await
        .unwrap_err();
        assert!(busy_err.contains("Another write operation is already running"));
    }

    #[tokio::test]
    async fn classify_and_execute_write_sql_reject_server_scoped_profiles() {
        for database_type in [DatabaseType::MySql, DatabaseType::PostgreSql] {
            let mut server = sample_profile(
                database_type,
                Some(ConnectionEnvironment::Production),
                false,
            );
            server.database.clear();
            let state = test_state(&[&server]).await;

            let classify_err = classify_sql_for_state(
                &state,
                ClassifySqlInput {
                    source_id: server.id,
                    sql: "DELETE FROM users".into(),
                },
            )
            .await
            .unwrap_err();
            assert_eq!(
                classify_err,
                crate::write_guard::SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE
            );

            let exec_err = run_write_sql(
                &state,
                write_input(&server, "DELETE FROM users", SqlRiskLevel::High, Some("")),
                None,
            )
            .await
            .unwrap_err();
            assert_eq!(
                exec_err,
                crate::write_guard::SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE
            );
        }
    }

    #[tokio::test]
    async fn write_sql_audit_entry_uses_sanitized_error_category() {
        let prod = sample_profile(
            DatabaseType::PostgreSql,
            Some(ConnectionEnvironment::Production),
            false,
        );
        let state = test_state(&[&prod]).await;
        let report = query_engine::sql_risk::classify_sql(
            SqlDialectKind::PostgreSql,
            &prod.database,
            true,
            "INSERT INTO users (ssn) VALUES ('999-88-7777')",
        )
        .unwrap();
        let query_id = Uuid::new_v4();
        let audit = WriteSqlAuditTemplate::new(
            &prod,
            &report,
            "INSERT INTO users (ssn) VALUES ('999-88-7777')",
            query_id,
        );
        let raw_secret = "SSN_999_88_7777";
        let err = WriteSqlError::Database {
            message: format!("duplicate key value ({raw_secret})"),
            statement_index: Some(0),
            rolled_back: true,
        };
        let unknown = audit.failure(&WriteSqlError::OutcomeUnknown, 15);
        assert_eq!(unknown.status, WriteAuditStatus::Failed);
        assert_eq!(unknown.error_message.as_deref(), Some("Outcome unknown"));
        assert_eq!(unknown.rows_affected, None);
        crate::write_guard::record_write_audit(&state, audit.failure(&err, 15)).await;
        let persisted = state.store.list_write_audit_log(prod.id, 10).await.unwrap();
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted[0].status, WriteAuditStatus::RolledBack);
        assert!(persisted[0].summary.contains(&query_id.to_string()));
        assert_eq!(
            persisted[0].error_message.as_deref(),
            Some("Database error")
        );
        assert!(
            !persisted[0]
                .error_message
                .as_deref()
                .unwrap_or_default()
                .contains(raw_secret)
        );
    }

    #[tokio::test]
    async fn classify_and_execute_write_sql_inherit_parent_server_prod_and_lock() {
        let mut prod_server = sample_profile(
            DatabaseType::MySql,
            Some(ConnectionEnvironment::Production),
            false,
        );
        prod_server.database.clear();

        let mut child_db = sample_profile(
            DatabaseType::MySql,
            Some(ConnectionEnvironment::Development),
            false,
        );
        child_db.server_source_id = Some(prod_server.id);

        let mut locked_server = sample_profile(
            DatabaseType::PostgreSql,
            Some(ConnectionEnvironment::Staging),
            true,
        );
        locked_server.database.clear();
        let mut unlocked_child = sample_profile(
            DatabaseType::PostgreSql,
            Some(ConnectionEnvironment::Development),
            false,
        );
        unlocked_child.server_source_id = Some(locked_server.id);

        let state = test_state(&[&prod_server, &child_db, &locked_server, &unlocked_child]).await;

        // Parent is Production -> child requires production target confirmation on High risk SQL.
        let report = classify_sql_for_state(
            &state,
            ClassifySqlInput {
                source_id: child_db.id,
                sql: "DELETE FROM orders".into(),
            },
        )
        .await
        .unwrap();
        assert!(report.requires_target_confirmation);
        assert_eq!(report.confirmation_target.as_deref(), Some("orders"));

        let missing_confirm = run_write_sql(
            &state,
            write_input(&child_db, "DELETE FROM orders", SqlRiskLevel::High, None),
            None,
        )
        .await
        .unwrap_err();
        assert!(missing_confirm.contains("orders"));

        // Parent is read-only locked -> unlocked child is blocked before executing.
        let locked_err = run_write_sql(
            &state,
            write_input(
                &unlocked_child,
                "UPDATE users SET active = false WHERE id = 1",
                SqlRiskLevel::Medium,
                None,
            ),
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(locked_err, READ_ONLY_LOCK_MESSAGE);
    }

    #[tokio::test]
    async fn execute_write_sql_rejects_unclosed_explicit_tx_and_autocommit_zero_before_connecting()
    {
        let dev_mysql = sample_profile(
            DatabaseType::MySql,
            Some(ConnectionEnvironment::Development),
            false,
        );
        let state = test_state(&[&dev_mysql]).await;

        let unclosed_err = run_write_sql(
            &state,
            write_input(
                &dev_mysql,
                "BEGIN; UPDATE users SET active = 1 WHERE id = 1;",
                SqlRiskLevel::High,
                None,
            ),
            None,
        )
        .await
        .unwrap_err();
        assert!(unclosed_err.contains("Unclosed explicit transaction"));

        let autocommit_err = run_write_sql(
            &state,
            write_input(
                &dev_mysql,
                "SET autocommit = 0; UPDATE users SET active = 1 WHERE id = 1;",
                SqlRiskLevel::High,
                None,
            ),
            None,
        )
        .await
        .unwrap_err();
        assert!(autocommit_err.contains("autocommit"));
    }
}
