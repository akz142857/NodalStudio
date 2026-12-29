//! Controlled write SQL execution for `MySQL` and `PostgreSQL` over dedicated detached connections.

use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, Column, Connection, Either, MySqlPool, PgPool, Row, TypeInfo};
use thiserror::Error;
use tokio_util::sync::CancellationToken;

use crate::{
    DEFAULT_CELL_BYTES, DEFAULT_RESULT_BYTES, MAX_ROW_LIMIT, MAX_TIMEOUT_MS, QueryCell,
    QueryColumn, QueryError,
    mysql_value::cells_from_row as mysql_cells_from_row,
    sql_risk::{
        ExplicitTxBatchAnalysis, ExplicitTxEffect, MysqlBatchWriteTargets, MysqlWriteTargetTable,
        SqlClassificationReport, SqlDialectKind, SqlRiskLevel, SqlStatementCategory,
        analyze_explicit_transactions, classify_explicit_tx_effect, extract_mysql_write_targets,
    },
    value::cells_from_row as pg_cells_from_row,
};

const CONTROL_TIMEOUT: Duration = Duration::from_secs(2);
const ROLLBACK_TIMEOUT: Duration = Duration::from_secs(3);
const COMMIT_TIMEOUT: Duration = Duration::from_secs(5);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_MYSQL_WARNINGS: usize = 20;
const MYSQL_WARNING_NOT_COMPLETE_ROLLBACK: u64 = 1196;
const MAX_ERROR_CHARS: usize = 400;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteSqlStatementResult {
    pub index: usize,
    pub sql: String,
    pub category: SqlStatementCategory,
    pub risk_level: SqlRiskLevel,
    pub is_ddl: bool,
    pub rows_affected: u64,
    pub columns: Vec<QueryColumn>,
    pub rows: Vec<Vec<QueryCell>>,
    pub row_count: usize,
    pub truncated: bool,
    pub duration_ms: u64,
    pub notices: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteSqlBatchOutcome {
    pub statements: Vec<WriteSqlStatementResult>,
    pub total_rows_affected: u64,
    pub duration_ms: u64,
    pub rolled_back: bool,
}

#[derive(Debug, Error)]
pub enum WriteSqlError {
    #[error("{0}")]
    Validation(String),
    #[error("The database connection is unavailable: {0}")]
    Connection(String),
    #[error("{}", format_statement_error(*statement_index, *rolled_back, message))]
    Database {
        message: String,
        statement_index: Option<usize>,
        rolled_back: bool,
    },
    #[error("{}", format_statement_error(*statement_index, *rolled_back, "Execution timed out."))]
    Timeout {
        statement_index: Option<usize>,
        rolled_back: bool,
    },
    #[error("{}", format_statement_error(*statement_index, *rolled_back, "Execution was cancelled."))]
    Cancelled {
        statement_index: Option<usize>,
        rolled_back: bool,
    },
    #[error("{}", format_statement_error(*statement_index, *rolled_back, "Result exceeded the configured size limit."))]
    ResultLimit {
        statement_index: Option<usize>,
        rolled_back: bool,
    },
    #[error("{}", format_statement_error(*statement_index, *rolled_back, "An unsupported database value was returned."))]
    UnsupportedType {
        statement_index: Option<usize>,
        rolled_back: bool,
    },
    #[error("{}", format_partial_rollback_error(*statement_index, message, detail))]
    PartialRollback {
        message: String,
        statement_index: Option<usize>,
        detail: String,
    },
    #[error(
        "The server did not confirm the commit outcome; changes may have been committed. Verify or refresh before retrying."
    )]
    OutcomeUnknown,
    #[error("Internal write execution error: {0}")]
    Internal(String),
}

impl WriteSqlError {
    #[must_use]
    pub const fn rolled_back(&self) -> bool {
        match self {
            Self::Database { rolled_back, .. }
            | Self::Timeout { rolled_back, .. }
            | Self::Cancelled { rolled_back, .. }
            | Self::ResultLimit { rolled_back, .. }
            | Self::UnsupportedType { rolled_back, .. } => *rolled_back,
            Self::Validation(_)
            | Self::Connection(_)
            | Self::PartialRollback { .. }
            | Self::OutcomeUnknown
            | Self::Internal(_) => false,
        }
    }

    #[must_use]
    pub const fn is_cancelled(&self) -> bool {
        matches!(self, Self::Cancelled { .. })
    }

    /// Returns a strictly sanitized static error category suitable for local audit logs,
    /// guaranteed never to contain raw database error messages or row values.
    #[must_use]
    pub const fn audit_message(&self) -> &'static str {
        match self {
            Self::Validation(_) => "Validation error",
            Self::Connection(_) => "Connection error",
            Self::Database { .. } => "Database error",
            Self::Timeout { .. } => "Timed out",
            Self::Cancelled { .. } => "Cancelled",
            Self::ResultLimit { .. } => "Result size limit exceeded",
            Self::UnsupportedType { .. } => "Unsupported database value",
            Self::PartialRollback { .. } => "Rollback incomplete; partial commit possible",
            Self::OutcomeUnknown => "Outcome unknown",
            Self::Internal(_) => "Internal error",
        }
    }
}

fn format_statement_error(
    statement_index: Option<usize>,
    rolled_back: bool,
    detail: &str,
) -> String {
    let prefix = match statement_index {
        Some(idx) => format!("Statement #{} failed", idx + 1),
        None => "SQL execution failed".to_owned(),
    };
    if rolled_back {
        format!("{prefix} (transaction rolled back): {detail}")
    } else {
        format!("{prefix}: {detail}")
    }
}

fn format_partial_rollback_error(
    statement_index: Option<usize>,
    message: &str,
    detail: &str,
) -> String {
    let prefix = match statement_index {
        Some(idx) => format!("Statement #{} failed", idx + 1),
        None => "SQL execution failed".to_owned(),
    };
    format!(
        "{prefix} (rollback incomplete — partial changes may have persisted): {message}. {detail}"
    )
}

/// Validates explicit transaction control before connecting or executing a controlled write batch.
///
/// Controlled Write SQL runs each batch on an isolated session that closes immediately upon
/// completion, so leaving an explicit transaction open or disabling autocommit would silently
/// roll back uncommitted work on disconnect while appearing successful.
///
/// # Errors
/// Returns [`WriteSqlError::Validation`] if the batch disables autocommit or leaves an explicit
/// transaction open at the end of the script.
pub fn validate_explicit_tx_batch(
    dialect: SqlDialectKind,
    report: &SqlClassificationReport,
) -> Result<ExplicitTxBatchAnalysis, WriteSqlError> {
    let analysis = analyze_explicit_transactions(dialect, &report.statements);
    if analysis.disables_autocommit {
        return Err(WriteSqlError::Validation(
            "Disabling autocommit (SET autocommit = 0/OFF/FALSE) is not supported in Controlled Write SQL because each batch runs on an isolated session that closes immediately. Use an explicit BEGIN ... COMMIT block instead."
                .into(),
        ));
    }
    if analysis.leaves_transaction_open {
        return Err(WriteSqlError::Validation(
            "Unclosed explicit transaction detected: Controlled Write SQL runs on an isolated session that closes immediately, rolling back uncommitted work. End every BEGIN or START TRANSACTION with COMMIT or ROLLBACK in the same batch."
                .into(),
        ));
    }
    Ok(analysis)
}

/// Decides whether the executor should wrap a classified batch in an outer transaction.
#[must_use]
pub fn should_wrap_in_transaction(
    dialect: SqlDialectKind,
    report: &SqlClassificationReport,
    rollback_on_error: bool,
) -> bool {
    rollback_on_error
        && report.can_rollback_batch
        && report.statement_count > 0
        && !report.contains_explicit_transaction_control(dialect)
}

fn validate_write_limits(
    report: &SqlClassificationReport,
    row_limit: u32,
    timeout_ms: u64,
) -> Result<(), WriteSqlError> {
    if report.statements.is_empty() || report.statement_count != report.statements.len() {
        return Err(WriteSqlError::Validation(
            "No executable SQL statements were provided.".into(),
        ));
    }
    if row_limit == 0 || row_limit > MAX_ROW_LIMIT {
        return Err(WriteSqlError::Validation(format!(
            "Row limit must be between 1 and {MAX_ROW_LIMIT}."
        )));
    }
    if timeout_ms == 0 || timeout_ms > MAX_TIMEOUT_MS {
        return Err(WriteSqlError::Validation(format!(
            "Timeout must be between 1 and {MAX_TIMEOUT_MS} milliseconds."
        )));
    }
    Ok(())
}

/// Executes a classified `MySQL` write/diagnostic SQL batch on a dedicated detached connection
/// using the non-prepared text protocol (`sqlx::raw_sql`) so DDL, `CREATE EVENT`, `SHOW`,
/// `EXPLAIN`, and `CALL` all execute without Error 1295.
///
/// # Errors
/// Returns validation, connection, database, size, timeout, or cancellation errors.
#[allow(clippy::too_many_lines)]
pub async fn execute_write_sql_mysql(
    pool: &MySqlPool,
    database: &str,
    report: &SqlClassificationReport,
    row_limit: u32,
    timeout_ms: u64,
    rollback_on_error: bool,
    cancellation: &CancellationToken,
) -> Result<WriteSqlBatchOutcome, WriteSqlError> {
    if database.trim().is_empty() {
        return Err(WriteSqlError::Validation(
            "Target database name cannot be empty.".into(),
        ));
    }
    validate_write_limits(report, row_limit, timeout_ms)?;
    let tx_analysis = validate_explicit_tx_batch(SqlDialectKind::MySql, report)?;
    let started = Instant::now();
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);

    // Immediately detach so session state, sql_mode, lock timeouts, and uncommitted transactions never leak.
    let mut connection = tokio::select! {
        biased;
        () = cancellation.cancelled() => {
            return Err(WriteSqlError::Cancelled {
                statement_index: None,
                rolled_back: false,
            });
        }
        acquired = tokio::time::timeout_at(deadline, pool.acquire()) => {
            acquired
                .map_err(|_| WriteSqlError::Timeout {
                    statement_index: None,
                    rolled_back: false,
                })?
                .map_err(|error| WriteSqlError::Connection(extract_error_message(&error)))?
                .detach()
        }
    };

    let use_tx = should_wrap_in_transaction(SqlDialectKind::MySql, report, rollback_on_error);
    let mut connection_id: Option<u64> = None;
    let mut tx_open = false;
    let mut explicit_tx_active = false;
    let mut prior_committed_in_batch = false;

    let exec_result = {
        let operation = async {
            // Verify default database matches the expected target.
            let actual: Option<String> = sqlx::query_scalar("SELECT DATABASE()")
                .fetch_one(&mut connection)
                .await
                .map_err(|error| map_mysql_error(&error, None, false))?;
            if actual.as_deref() != Some(database) {
                return Err(WriteSqlError::Validation(
                    "The MySQL session is connected to a different database.".into(),
                ));
            }

            connection_id = sqlx::query_scalar::<_, u64>("SELECT CONNECTION_ID()")
                .fetch_one(&mut connection)
                .await
                .ok();

            let lock_secs = (timeout_ms / 1_000).clamp(5, 120);
            let setup = AssertSqlSafe(format!(
                "SET SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(REPLACE(CONCAT(',', @@SESSION.sql_mode, ','), ',ANSI_QUOTES,', ','), ',NO_BACKSLASH_ESCAPES,', ',')), max_execution_time = {timeout_ms}, lock_wait_timeout = {lock_secs}, innodb_lock_wait_timeout = {lock_secs}"
            ));
            sqlx::raw_sql(setup)
                .execute(&mut connection)
                .await
                .map_err(|error| map_mysql_error(&error, None, false))?;

            if use_tx {
                verify_mysql_write_targets_transactional(&mut connection, database, report).await?;
                sqlx::raw_sql("START TRANSACTION")
                    .execute(&mut connection)
                    .await
                    .map_err(|error| map_mysql_error(&error, None, false))?;
                tx_open = true;
            }

            let mut results = Vec::with_capacity(report.statements.len());
            let mut total_rows_affected = 0u64;
            let mut explicit_rollback_incomplete = false;

            for stmt in &report.statements {
                if cancellation.is_cancelled() {
                    let mut any_open = tx_open || explicit_tx_active;
                    let rb = rollback_mysql_if_open(&mut connection, &mut any_open).await;
                    tx_open = false;
                    explicit_tx_active = false;
                    return Err(apply_mysql_rollback_outcome(
                        WriteSqlError::Cancelled {
                            statement_index: Some(stmt.index),
                            rolled_back: false,
                        },
                        rb,
                        prior_committed_in_batch,
                    ));
                }

                let tx_effect = classify_explicit_tx_effect(SqlDialectKind::MySql, &stmt.sql);
                let stmt_started = Instant::now();
                let mut columns = Vec::new();
                let mut rows = Vec::new();
                let mut rows_affected = 0u64;
                let mut result_bytes = 0usize;
                let mut truncated = false;

                let exec_res: Result<(), WriteSqlError> = async {
                    let mut stream =
                        sqlx::raw_sql(AssertSqlSafe(stmt.sql.clone())).fetch_many(&mut connection);
                    while let Some(item) = stream.next().await {
                        let item =
                            item.map_err(|error| map_mysql_error(&error, Some(stmt.index), false))?;
                        match item {
                            Either::Left(done) => {
                                rows_affected = rows_affected.saturating_add(done.rows_affected());
                            }
                            Either::Right(row) => {
                                if rows.len() >= row_limit as usize {
                                    truncated = true;
                                    continue;
                                }
                                if rows.is_empty() {
                                    columns = mysql_columns(row.columns());
                                }
                                let (cells, bytes) = mysql_cells_from_row(&row, DEFAULT_CELL_BYTES)
                                    .map_err(|err| map_cell_error(err, stmt.index, false))?;
                                result_bytes = result_bytes.saturating_add(bytes);
                                if result_bytes > DEFAULT_RESULT_BYTES {
                                    return Err(WriteSqlError::ResultLimit {
                                        statement_index: Some(stmt.index),
                                        rolled_back: false,
                                    });
                                }
                                rows.push(cells);
                            }
                        }
                    }
                    Ok(())
                }
                .await;

                if let Err(err) = exec_res {
                    let mut any_open = tx_open || explicit_tx_active;
                    let rb = rollback_mysql_if_open(&mut connection, &mut any_open).await;
                    tx_open = false;
                    explicit_tx_active = false;
                    return Err(apply_mysql_rollback_outcome(
                        err,
                        rb,
                        prior_committed_in_batch,
                    ));
                }

                let warning_tuples = fetch_mysql_warning_tuples(&mut connection)
                    .await
                    .unwrap_or_default();
                if tx_effect == ExplicitTxEffect::Rollback
                    && detect_mysql_incomplete_rollback_warning(&warning_tuples).is_some()
                {
                    explicit_rollback_incomplete = true;
                }
                let notices = format_mysql_warnings(&warning_tuples);

                if !use_tx {
                    match tx_effect {
                        ExplicitTxEffect::Begin | ExplicitTxEffect::ContinueOpen => {
                            explicit_tx_active = true;
                        }
                        ExplicitTxEffect::CommitAndChain => {
                            prior_committed_in_batch = true;
                            explicit_tx_active = true;
                        }
                        ExplicitTxEffect::Commit => {
                            prior_committed_in_batch = true;
                            explicit_tx_active = false;
                        }
                        ExplicitTxEffect::Rollback => {
                            explicit_tx_active = false;
                        }
                        ExplicitTxEffect::DisableAutocommit
                        | ExplicitTxEffect::EnableAutocommit => {}
                        ExplicitTxEffect::None => {
                            if stmt.is_implicit_commit_ddl {
                                prior_committed_in_batch = true;
                                explicit_tx_active = false;
                            } else if !explicit_tx_active
                                && stmt.category != SqlStatementCategory::ReadOnly
                            {
                                prior_committed_in_batch = true;
                            }
                        }
                    }
                }

                total_rows_affected = total_rows_affected.saturating_add(rows_affected);
                results.push(WriteSqlStatementResult {
                    index: stmt.index,
                    sql: stmt.sql.clone(),
                    category: stmt.category,
                    risk_level: stmt.risk_level,
                    is_ddl: stmt.is_ddl,
                    rows_affected,
                    columns,
                    row_count: rows.len(),
                    rows,
                    truncated,
                    duration_ms: u64::try_from(stmt_started.elapsed().as_millis())
                        .unwrap_or(u64::MAX),
                    notices,
                });
            }

            if !use_tx {
                verify_mysql_no_dangling_transaction(&mut connection).await?;
            }

            let batch_rolled_back = !use_tx
                && tx_analysis.ended_with_explicit_rollback
                && !explicit_rollback_incomplete;

            Ok((results, total_rows_affected, batch_rolled_back))
        };

        tokio::select! {
            biased;
            () = cancellation.cancelled() => Err(WriteSqlError::Cancelled {
                statement_index: None,
                rolled_back: false,
            }),
            res = tokio::time::timeout_at(deadline, operation) => res.unwrap_or(Err(WriteSqlError::Timeout {
                statement_index: None,
                rolled_back: false,
            })),
        }
    };

    let result = match exec_result {
        Ok((results, total_rows_affected, batch_rolled_back)) => {
            if tx_open {
                if cancellation.is_cancelled() {
                    let rb = rollback_mysql_if_open(&mut connection, &mut tx_open).await;
                    Err(apply_mysql_rollback_outcome(
                        WriteSqlError::Cancelled {
                            statement_index: None,
                            rolled_back: false,
                        },
                        rb,
                        prior_committed_in_batch,
                    ))
                } else {
                    let commit_res = tokio::select! {
                        biased;
                        () = cancellation.cancelled() => Err(WriteSqlError::OutcomeUnknown),
                        res = tokio::time::timeout(
                            COMMIT_TIMEOUT,
                            sqlx::raw_sql("COMMIT").execute(&mut connection),
                        ) => match res {
                            Ok(Ok(_)) => Ok(()),
                            Ok(Err(error)) => {
                                if error.as_database_error().is_some() {
                                    Err(map_mysql_commit_error(&error))
                                } else {
                                    Err(WriteSqlError::OutcomeUnknown)
                                }
                            }
                            Err(_) => Err(WriteSqlError::OutcomeUnknown),
                        },
                    };
                    commit_res.map(|()| WriteSqlBatchOutcome {
                        statements: results,
                        total_rows_affected,
                        duration_ms: u64::try_from(started.elapsed().as_millis())
                            .unwrap_or(u64::MAX),
                        rolled_back: false,
                    })
                }
            } else {
                Ok(WriteSqlBatchOutcome {
                    statements: results,
                    total_rows_affected,
                    duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                    rolled_back: batch_rolled_back,
                })
            }
        }
        Err(err) => {
            if let Some(id) = connection_id {
                let _ = tokio::time::timeout(CONTROL_TIMEOUT, async {
                    let mut control = pool.acquire().await?;
                    control.close_on_drop();
                    sqlx::raw_sql(AssertSqlSafe(format!("KILL QUERY {id}")))
                        .execute(&mut *control)
                        .await
                })
                .await;
            }
            // Do NOT blindly mark MySQL preemptions as rolled back: without a verified ROLLBACK
            // + SHOW WARNINGS check, non-transactional side effects (e.g. triggers) may persist.
            Err(err)
        }
    };

    if result.is_ok() {
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, connection.close()).await;
    } else {
        // Dropping the detached socket rolls back any uncommitted non-DDL transaction on the server.
        drop(connection);
    }

    result
}

/// Executes a classified `PostgreSQL` write/diagnostic SQL batch on a dedicated detached
/// connection using `sqlx::raw_sql`.
///
/// # Errors
/// Returns validation, connection, database, size, timeout, cancellation, or unknown-outcome errors.
#[allow(clippy::too_many_lines)]
pub async fn execute_write_sql_postgres(
    pool: &PgPool,
    expected_database: &str,
    report: &SqlClassificationReport,
    row_limit: u32,
    timeout_ms: u64,
    rollback_on_error: bool,
    cancellation: &CancellationToken,
) -> Result<WriteSqlBatchOutcome, WriteSqlError> {
    if expected_database.trim().is_empty() {
        return Err(WriteSqlError::Validation(
            "Target database name cannot be empty.".into(),
        ));
    }
    validate_write_limits(report, row_limit, timeout_ms)?;
    let tx_analysis = validate_explicit_tx_batch(SqlDialectKind::PostgreSql, report)?;
    let started = Instant::now();
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);

    // Immediately detach so session-level timeout and any open transaction never leak to the pool.
    let mut connection = tokio::select! {
        biased;
        () = cancellation.cancelled() => {
            return Err(WriteSqlError::Cancelled {
                statement_index: None,
                rolled_back: false,
            });
        }
        acquired = tokio::time::timeout_at(deadline, pool.acquire()) => {
            acquired
                .map_err(|_| WriteSqlError::Timeout {
                    statement_index: None,
                    rolled_back: false,
                })?
                .map_err(|error| WriteSqlError::Connection(extract_error_message(&error)))?
                .detach()
        }
    };

    let use_tx = should_wrap_in_transaction(SqlDialectKind::PostgreSql, report, rollback_on_error);
    let mut backend_pid: Option<i32> = None;
    // The outer select can drop the statement future after PostgreSQL has committed
    // but before the client receives its reply. Keep this flag outside that future.
    let mut awaiting_explicit_commit = false;
    let mut tx_open = false;
    let mut explicit_tx_active = false;
    let mut prior_committed_in_batch = false;

    let exec_result = {
        let operation = async {
            let actual: Option<String> = sqlx::query_scalar("SELECT current_database()")
                .fetch_one(&mut connection)
                .await
                .map_err(|error| map_postgres_error(&error, None, false))?;
            if actual.as_deref() != Some(expected_database) {
                return Err(WriteSqlError::Validation(
                    "The PostgreSQL session is connected to a different database.".into(),
                ));
            }

            backend_pid = sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()")
                .fetch_one(&mut connection)
                .await
                .ok();

            sqlx::raw_sql(AssertSqlSafe(format!(
                "SET statement_timeout = {timeout_ms}"
            )))
            .execute(&mut connection)
            .await
            .map_err(|error| map_postgres_error(&error, None, false))?;

            if use_tx {
                sqlx::raw_sql("BEGIN")
                    .execute(&mut connection)
                    .await
                    .map_err(|error| map_postgres_error(&error, None, false))?;
                tx_open = true;
            }

            let mut results = Vec::with_capacity(report.statements.len());
            let mut total_rows_affected = 0u64;

            for stmt in &report.statements {
                if cancellation.is_cancelled() {
                    let mut any_open = tx_open || explicit_tx_active;
                    let rb_ok = rollback_postgres_if_open(&mut connection, &mut any_open).await;
                    tx_open = false;
                    explicit_tx_active = false;
                    return Err(WriteSqlError::Cancelled {
                        statement_index: Some(stmt.index),
                        rolled_back: rb_ok && !prior_committed_in_batch,
                    });
                }

                let tx_effect = classify_explicit_tx_effect(SqlDialectKind::PostgreSql, &stmt.sql);
                awaiting_explicit_commit = matches!(
                    tx_effect,
                    ExplicitTxEffect::Commit | ExplicitTxEffect::CommitAndChain
                );
                let stmt_started = Instant::now();
                let mut columns = Vec::new();
                let mut rows = Vec::new();
                let mut rows_affected = 0u64;
                let mut result_bytes = 0usize;
                let mut truncated = false;

                let exec_res: Result<(), WriteSqlError> = async {
                    let mut stream =
                        sqlx::raw_sql(AssertSqlSafe(stmt.sql.clone())).fetch_many(&mut connection);
                    while let Some(item) = stream.next().await {
                        let item = item.map_err(|error| {
                            if awaiting_explicit_commit {
                                map_postgres_commit_error(
                                    &error,
                                    Some(stmt.index),
                                    explicit_tx_active && !prior_committed_in_batch,
                                )
                            } else {
                                map_postgres_error(&error, Some(stmt.index), false)
                            }
                        })?;
                        match item {
                            Either::Left(done) => {
                                rows_affected = rows_affected.saturating_add(done.rows_affected());
                            }
                            Either::Right(row) => {
                                if rows.len() >= row_limit as usize {
                                    truncated = true;
                                    continue;
                                }
                                if rows.is_empty() {
                                    columns = pg_columns(row.columns());
                                }
                                let (cells, bytes) = pg_cells_from_row(&row, DEFAULT_CELL_BYTES)
                                    .map_err(|err| map_cell_error(err, stmt.index, false))?;
                                result_bytes = result_bytes.saturating_add(bytes);
                                if result_bytes > DEFAULT_RESULT_BYTES {
                                    return Err(WriteSqlError::ResultLimit {
                                        statement_index: Some(stmt.index),
                                        rolled_back: false,
                                    });
                                }
                                rows.push(cells);
                            }
                        }
                    }
                    Ok(())
                }
                .await;

                if awaiting_explicit_commit {
                    awaiting_explicit_commit = false;
                    // A subsequent ROLLBACK cannot tell us whether COMMIT succeeded.
                    // Preserve a definitive rejection or the unknown outcome as-is.
                    if let Err(err) = exec_res {
                        explicit_tx_active = false;
                        return Err(err);
                    }
                } else if let Err(err) = exec_res {
                    let mut any_open = tx_open || explicit_tx_active;
                    let rb_ok = rollback_postgres_if_open(&mut connection, &mut any_open).await;
                    tx_open = false;
                    explicit_tx_active = false;
                    return Err(attach_rolled_back(err, rb_ok && !prior_committed_in_batch));
                }

                if !use_tx {
                    match tx_effect {
                        ExplicitTxEffect::Begin | ExplicitTxEffect::ContinueOpen => {
                            explicit_tx_active = true;
                        }
                        ExplicitTxEffect::CommitAndChain => {
                            prior_committed_in_batch = true;
                            explicit_tx_active = true;
                        }
                        ExplicitTxEffect::Commit => {
                            prior_committed_in_batch = true;
                            explicit_tx_active = false;
                        }
                        ExplicitTxEffect::Rollback => {
                            explicit_tx_active = false;
                        }
                        ExplicitTxEffect::DisableAutocommit
                        | ExplicitTxEffect::EnableAutocommit => {}
                        ExplicitTxEffect::None => {
                            if !explicit_tx_active
                                && stmt.category != SqlStatementCategory::ReadOnly
                            {
                                prior_committed_in_batch = true;
                            }
                        }
                    }
                }

                total_rows_affected = total_rows_affected.saturating_add(rows_affected);
                results.push(WriteSqlStatementResult {
                    index: stmt.index,
                    sql: stmt.sql.clone(),
                    category: stmt.category,
                    risk_level: stmt.risk_level,
                    is_ddl: stmt.is_ddl,
                    rows_affected,
                    columns,
                    row_count: rows.len(),
                    rows,
                    truncated,
                    duration_ms: u64::try_from(stmt_started.elapsed().as_millis())
                        .unwrap_or(u64::MAX),
                    notices: Vec::new(),
                });
            }

            let batch_rolled_back = !use_tx && tx_analysis.ended_with_explicit_rollback;

            Ok((results, total_rows_affected, batch_rolled_back))
        };

        tokio::select! {
            biased;
            () = cancellation.cancelled() => Err(WriteSqlError::Cancelled {
                statement_index: None,
                rolled_back: false,
            }),
            res = tokio::time::timeout_at(deadline, operation) => res.unwrap_or(Err(WriteSqlError::Timeout {
                statement_index: None,
                rolled_back: false,
            })),
        }
    };

    let result = match exec_result {
        Ok((results, total_rows_affected, batch_rolled_back)) => {
            if tx_open {
                if cancellation.is_cancelled() {
                    let rolled_back =
                        rollback_postgres_if_open(&mut connection, &mut tx_open).await;
                    Err(WriteSqlError::Cancelled {
                        statement_index: None,
                        rolled_back,
                    })
                } else {
                    let commit_res = tokio::select! {
                        biased;
                        () = cancellation.cancelled() => Err(WriteSqlError::OutcomeUnknown),
                        res = tokio::time::timeout(
                            COMMIT_TIMEOUT,
                            sqlx::raw_sql("COMMIT").execute(&mut connection),
                        ) => match res {
                            Ok(Ok(_)) => Ok(()),
                            Ok(Err(error)) => Err(map_postgres_commit_error(&error, None, true)),
                            Err(_) => Err(WriteSqlError::OutcomeUnknown),
                        },
                    };
                    commit_res.map(|()| WriteSqlBatchOutcome {
                        statements: results,
                        total_rows_affected,
                        duration_ms: u64::try_from(started.elapsed().as_millis())
                            .unwrap_or(u64::MAX),
                        rolled_back: false,
                    })
                }
            } else {
                // All user statements have replied. This bounded session check
                // must not let a late Stop replace an acknowledged COMMIT.
                verify_postgres_no_dangling_transaction(&mut connection)
                    .await
                    .map(|()| WriteSqlBatchOutcome {
                        statements: results,
                        total_rows_affected,
                        duration_ms: u64::try_from(started.elapsed().as_millis())
                            .unwrap_or(u64::MAX),
                        rolled_back: batch_rolled_back,
                    })
            }
        }
        Err(WriteSqlError::OutcomeUnknown) => Err(WriteSqlError::OutcomeUnknown),
        Err(err) => {
            if let Some(pid) = backend_pid {
                let _ = tokio::time::timeout(CONTROL_TIMEOUT, async {
                    let mut control = pool.acquire().await?;
                    control.close_on_drop();
                    sqlx::query("SELECT pg_cancel_backend($1)")
                        .bind(pid)
                        .execute(&mut *control)
                        .await
                })
                .await;
            }
            // Still try to interrupt a blocked COMMIT. A successful cancel request
            // cannot distinguish that case from a commit whose reply is in flight.
            let err = if awaiting_explicit_commit {
                WriteSqlError::OutcomeUnknown
            } else if (tx_open || explicit_tx_active) && !prior_committed_in_batch {
                attach_rolled_back(err, true)
            } else {
                err
            };
            Err(err)
        }
    };

    if result.is_ok() {
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, connection.close()).await;
    } else {
        drop(connection);
    }

    result
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum MysqlRollbackOutcome {
    NotOpen,
    RolledBack,
    PartialRollbackWarning(String),
    RollbackFailed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PgTxProbeState {
    Idle,
    OpenTransaction,
    AbortedTransaction,
    UnknownError,
}

fn classify_pg_tx_probe_result(probe: Result<(), Option<&str>>) -> PgTxProbeState {
    match probe {
        Ok(()) => PgTxProbeState::OpenTransaction,
        Err(Some("25P01")) => PgTxProbeState::Idle,
        Err(Some("25P02")) => PgTxProbeState::AbortedTransaction,
        Err(_) => PgTxProbeState::UnknownError,
    }
}

fn validate_mysql_write_target_engine(
    target: &MysqlWriteTargetTable,
    metadata: Option<(Option<&str>, Option<&str>, Option<&str>)>,
) -> Result<(), String> {
    let Some((table_type, engine, transactions)) = metadata else {
        // Missing table will fail on execution without persisting non-transactional rows.
        return Ok(());
    };
    let Some(kind) = table_type else {
        return Err(format!(
            "{}.{} (unknown table type)",
            target.schema, target.table
        ));
    };
    if !kind.eq_ignore_ascii_case("BASE TABLE") {
        return Err(format!(
            "{}.{} ({kind} — underlying storage engines cannot be verified)",
            target.schema, target.table
        ));
    }
    if !transactions.is_some_and(|tx| tx.eq_ignore_ascii_case("YES")) {
        let engine_label = engine
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or("unknown engine");
        return Err(format!(
            "{}.{} ({engine_label})",
            target.schema, target.table
        ));
    }
    Ok(())
}

async fn verify_mysql_write_targets_transactional(
    connection: &mut sqlx::MySqlConnection,
    database: &str,
    report: &SqlClassificationReport,
) -> Result<(), WriteSqlError> {
    let targets = match extract_mysql_write_targets(database, report) {
        MysqlBatchWriteTargets::Resolved(targets) => targets,
        MysqlBatchWriteTargets::Unverifiable(reason) => {
            return Err(WriteSqlError::Validation(format!(
                "{reason} Disable \"Roll back all statements on error\" to run without an atomic rollback guarantee."
            )));
        }
    };

    let mut non_transactional = Vec::new();
    for target in &targets {
        let row = sqlx::query(
            "SELECT t.TABLE_TYPE, t.ENGINE, e.TRANSACTIONS \
             FROM information_schema.TABLES t \
             LEFT JOIN information_schema.ENGINES e ON UPPER(e.ENGINE) = UPPER(t.ENGINE) \
             WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ?",
        )
        .bind(&target.schema)
        .bind(&target.table)
        .fetch_optional(&mut *connection)
        .await
        .map_err(|error| map_mysql_error(&error, None, false))?;

        let meta = match row {
            Some(row) => {
                let table_type: Option<String> = row.try_get(0).ok().flatten();
                let engine: Option<String> = row.try_get(1).ok().flatten();
                let transactions: Option<String> = row.try_get(2).ok().flatten();
                Some((table_type, engine, transactions))
            }
            None => None,
        };
        let meta_ref = meta
            .as_ref()
            .map(|(tt, eng, tx)| (tt.as_deref(), eng.as_deref(), tx.as_deref()));
        if let Err(problem) = validate_mysql_write_target_engine(target, meta_ref) {
            non_transactional.push(problem);
        }
    }

    if !non_transactional.is_empty() {
        return Err(WriteSqlError::Validation(format!(
            "Atomic batch rollback is unavailable because one or more MySQL target tables do not support transactions: {}. Disable \"Roll back all statements on error\" to run with partial commit risk.",
            non_transactional.join(", ")
        )));
    }
    Ok(())
}

async fn verify_mysql_no_dangling_transaction(
    connection: &mut sqlx::MySqlConnection,
) -> Result<(), WriteSqlError> {
    let autocommit: Option<i64> = tokio::time::timeout(
        CONTROL_TIMEOUT,
        sqlx::query_scalar("SELECT CAST(@@SESSION.autocommit AS SIGNED)")
            .fetch_one(&mut *connection),
    )
    .await
    .map_err(|_| WriteSqlError::OutcomeUnknown)?
    .ok();

    if autocommit == Some(0) {
        let mut open = true;
        let rb = rollback_mysql_if_open(connection, &mut open).await;
        return Err(apply_mysql_rollback_outcome(
            WriteSqlError::Validation(
                "Session autocommit was left disabled (0) at the end of the batch; uncommitted changes were rolled back before closing the session."
                    .into(),
            ),
            rb,
            false,
        ));
    }

    // Best-effort check for an active InnoDB transaction on this session (ignore privilege errors).
    if let Ok(Ok(Some(_))) = tokio::time::timeout(
        CONTROL_TIMEOUT,
        sqlx::query_scalar::<_, i64>(
            "SELECT 1 FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = CONNECTION_ID() LIMIT 1",
        )
        .fetch_optional(&mut *connection),
    )
    .await
    {
        let mut open = true;
        let rb = rollback_mysql_if_open(connection, &mut open).await;
        return Err(apply_mysql_rollback_outcome(
            WriteSqlError::Validation(
                "An explicit MySQL transaction remained open after the final statement and was rolled back before closing the session. End every BEGIN or START TRANSACTION with COMMIT or ROLLBACK in the same batch."
                    .into(),
            ),
            rb,
            false,
        ));
    }

    Ok(())
}

async fn verify_postgres_no_dangling_transaction(
    connection: &mut sqlx::PgConnection,
) -> Result<(), WriteSqlError> {
    let probe = tokio::time::timeout(
        CONTROL_TIMEOUT,
        sqlx::raw_sql("SAVEPOINT __nodal_tx_probe").execute(&mut *connection),
    )
    .await;

    let state = match probe {
        Ok(Ok(_)) => classify_pg_tx_probe_result(Ok(())),
        Ok(Err(ref err)) => {
            let code = err
                .as_database_error()
                .and_then(sqlx::error::DatabaseError::code);
            classify_pg_tx_probe_result(Err(code.as_deref()))
        }
        Err(_) => PgTxProbeState::UnknownError,
    };

    match state {
        PgTxProbeState::Idle => Ok(()),
        PgTxProbeState::OpenTransaction => {
            let mut open = true;
            let _ = rollback_postgres_if_open(connection, &mut open).await;
            Err(WriteSqlError::Validation(
                "An explicit PostgreSQL transaction remained open after the final statement and was rolled back before closing the session. End every BEGIN or START TRANSACTION with COMMIT or ROLLBACK in the same batch."
                    .into(),
            ))
        }
        PgTxProbeState::AbortedTransaction => {
            let mut open = true;
            let _ = rollback_postgres_if_open(connection, &mut open).await;
            Err(WriteSqlError::Validation(
                "An explicit PostgreSQL transaction ended in an aborted state and was rolled back before closing the session."
                    .into(),
            ))
        }
        PgTxProbeState::UnknownError => {
            let mut open = true;
            let _ = rollback_postgres_if_open(connection, &mut open).await;
            Err(WriteSqlError::OutcomeUnknown)
        }
    }
}

fn detect_mysql_incomplete_rollback_warning(warnings: &[(String, u64, String)]) -> Option<String> {
    warnings
        .iter()
        .find(|(_, code, _)| *code == MYSQL_WARNING_NOT_COMPLETE_ROLLBACK)
        .map(|(_, code, message)| {
            let trimmed: String = message.trim().chars().take(MAX_ERROR_CHARS).collect();
            if trimmed.is_empty() {
                format!("MySQL warning {code} (ER_WARNING_NOT_COMPLETE_ROLLBACK)")
            } else {
                format!("MySQL warning {code}: {trimmed}")
            }
        })
}

async fn rollback_mysql_if_open(
    connection: &mut sqlx::MySqlConnection,
    tx_open: &mut bool,
) -> MysqlRollbackOutcome {
    if !*tx_open {
        return MysqlRollbackOutcome::NotOpen;
    }
    *tx_open = false;
    let rollback = tokio::time::timeout(
        ROLLBACK_TIMEOUT,
        sqlx::raw_sql("ROLLBACK").execute(&mut *connection),
    )
    .await;
    if !matches!(rollback, Ok(Ok(_))) {
        return MysqlRollbackOutcome::RollbackFailed;
    }
    let Ok(warnings) = fetch_mysql_warning_tuples(connection).await else {
        return MysqlRollbackOutcome::RollbackFailed;
    };
    if let Some(detail) = detect_mysql_incomplete_rollback_warning(&warnings) {
        MysqlRollbackOutcome::PartialRollbackWarning(detail)
    } else {
        MysqlRollbackOutcome::RolledBack
    }
}

fn apply_mysql_rollback_outcome(
    error: WriteSqlError,
    outcome: MysqlRollbackOutcome,
    prior_committed: bool,
) -> WriteSqlError {
    let extract_parts = |err: &WriteSqlError| -> (Option<usize>, String) {
        match err {
            WriteSqlError::Database {
                message,
                statement_index,
                ..
            } => (*statement_index, message.clone()),
            WriteSqlError::Timeout {
                statement_index, ..
            } => (*statement_index, "Execution timed out.".to_owned()),
            WriteSqlError::Cancelled {
                statement_index, ..
            } => (*statement_index, "Execution was cancelled.".to_owned()),
            WriteSqlError::ResultLimit {
                statement_index, ..
            } => (
                *statement_index,
                "Result exceeded the configured size limit.".to_owned(),
            ),
            WriteSqlError::UnsupportedType {
                statement_index, ..
            } => (
                *statement_index,
                "An unsupported database value was returned.".to_owned(),
            ),
            other => (None, other.to_string()),
        }
    };

    match outcome {
        MysqlRollbackOutcome::NotOpen => error,
        MysqlRollbackOutcome::RolledBack => {
            if prior_committed {
                let (statement_index, message) = extract_parts(&error);
                WriteSqlError::PartialRollback {
                    message,
                    statement_index,
                    detail: "Active transaction rolled back, but earlier committed statements in this batch remained applied."
                        .into(),
                }
            } else {
                attach_rolled_back(error, true)
            }
        }
        MysqlRollbackOutcome::PartialRollbackWarning(detail) => {
            let (statement_index, message) = extract_parts(&error);
            WriteSqlError::PartialRollback {
                message,
                statement_index,
                detail,
            }
        }
        MysqlRollbackOutcome::RollbackFailed => {
            let (statement_index, message) = extract_parts(&error);
            WriteSqlError::PartialRollback {
                message,
                statement_index,
                detail:
                    "Automatic ROLLBACK failed or timed out; partial changes may have persisted."
                        .into(),
            }
        }
    }
}

async fn rollback_postgres_if_open(
    connection: &mut sqlx::PgConnection,
    tx_open: &mut bool,
) -> bool {
    if !*tx_open {
        return false;
    }
    *tx_open = false;
    matches!(
        tokio::time::timeout(
            ROLLBACK_TIMEOUT,
            sqlx::raw_sql("ROLLBACK").execute(connection),
        )
        .await,
        Ok(Ok(_))
    )
}

async fn fetch_mysql_warning_tuples(
    connection: &mut sqlx::MySqlConnection,
) -> Result<Vec<(String, u64, String)>, ()> {
    let rows = tokio::time::timeout(
        CONTROL_TIMEOUT,
        sqlx::raw_sql("SHOW WARNINGS").fetch_all(connection),
    )
    .await
    .map_err(|_| ())?
    .map_err(|_| ())?;
    Ok(rows
        .into_iter()
        .take(MAX_MYSQL_WARNINGS)
        .filter_map(|row| {
            let level = row.try_get::<String, _>(0).ok()?;
            let code = row
                .try_get::<u64, _>(1)
                .or_else(|_| {
                    row.try_get::<i64, _>(1)
                        .map(|v| u64::try_from(v).unwrap_or(0))
                })
                .or_else(|_| {
                    row.try_get::<String, _>(1)
                        .map(|s| s.trim().parse::<u64>().unwrap_or(0))
                })
                .ok()?;
            let message = row.try_get::<String, _>(2).ok()?;
            Some((level, code, message))
        })
        .collect())
}

fn format_mysql_warnings(warnings: &[(String, u64, String)]) -> Vec<String> {
    warnings
        .iter()
        .map(|(level, code, message)| format!("[{level} {code}] {message}"))
        .collect()
}

fn mysql_columns(columns: &[sqlx::mysql::MySqlColumn]) -> Vec<QueryColumn> {
    columns
        .iter()
        .map(|column| QueryColumn {
            name: column.name().to_owned(),
            database_type: column.type_info().name().to_owned(),
        })
        .collect()
}

fn pg_columns(columns: &[sqlx::postgres::PgColumn]) -> Vec<QueryColumn> {
    columns
        .iter()
        .map(|column| QueryColumn {
            name: column.name().to_owned(),
            database_type: column.type_info().name().to_owned(),
        })
        .collect()
}

fn extract_error_message(error: &sqlx::Error) -> String {
    error.as_database_error().map_or_else(
        || "The database connection did not complete the operation.".to_owned(),
        |database| database.message().chars().take(MAX_ERROR_CHARS).collect(),
    )
}

fn map_mysql_commit_error(error: &sqlx::Error) -> WriteSqlError {
    if let sqlx::Error::Database(database) = error
        && database
            .try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>()
            .is_some_and(|err| err.number() == 3024)
    {
        return WriteSqlError::OutcomeUnknown;
    }
    WriteSqlError::Database {
        message: extract_error_message(error),
        statement_index: None,
        rolled_back: true,
    }
}

fn map_postgres_commit_error(
    error: &sqlx::Error,
    statement_index: Option<usize>,
    rolled_back: bool,
) -> WriteSqlError {
    use sqlx::postgres::{PgDatabaseError, PgSeverity};

    // A dropped session, cancellation, or unknown completion is not positive
    // evidence of rollback. An ordinary ERROR (e.g. deferred FK failure) is.
    let Some(database) = error
        .as_database_error()
        .and_then(|db| db.try_downcast_ref::<PgDatabaseError>())
    else {
        return WriteSqlError::OutcomeUnknown;
    };
    if database.severity() != PgSeverity::Error
        || database.code().starts_with("08")
        || matches!(database.code(), "57014" | "40003")
    {
        return WriteSqlError::OutcomeUnknown;
    }
    WriteSqlError::Database {
        message: extract_error_message(error),
        statement_index,
        rolled_back,
    }
}

fn map_mysql_error(
    error: &sqlx::Error,
    statement_index: Option<usize>,
    rolled_back: bool,
) -> WriteSqlError {
    if let sqlx::Error::Database(database) = error
        && database
            .try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>()
            .is_some_and(|err| err.number() == 3024)
    {
        return WriteSqlError::Timeout {
            statement_index,
            rolled_back,
        };
    }
    WriteSqlError::Database {
        message: extract_error_message(error),
        statement_index,
        rolled_back,
    }
}

fn map_postgres_error(
    error: &sqlx::Error,
    statement_index: Option<usize>,
    rolled_back: bool,
) -> WriteSqlError {
    if let sqlx::Error::Database(database) = error
        && database.code().as_deref() == Some("57014")
    {
        return WriteSqlError::Timeout {
            statement_index,
            rolled_back,
        };
    }
    WriteSqlError::Database {
        message: extract_error_message(error),
        statement_index,
        rolled_back,
    }
}

fn map_cell_error(error: QueryError, statement_index: usize, rolled_back: bool) -> WriteSqlError {
    match error {
        QueryError::UnsupportedType => WriteSqlError::UnsupportedType {
            statement_index: Some(statement_index),
            rolled_back,
        },
        QueryError::ResultLimit => WriteSqlError::ResultLimit {
            statement_index: Some(statement_index),
            rolled_back,
        },
        other => WriteSqlError::Internal(other.public_message()),
    }
}

fn attach_rolled_back(error: WriteSqlError, rolled_back: bool) -> WriteSqlError {
    match error {
        WriteSqlError::Database {
            message,
            statement_index,
            ..
        } => WriteSqlError::Database {
            message,
            statement_index,
            rolled_back,
        },
        WriteSqlError::Timeout {
            statement_index, ..
        } => WriteSqlError::Timeout {
            statement_index,
            rolled_back,
        },
        WriteSqlError::Cancelled {
            statement_index, ..
        } => WriteSqlError::Cancelled {
            statement_index,
            rolled_back,
        },
        WriteSqlError::ResultLimit {
            statement_index, ..
        } => WriteSqlError::ResultLimit {
            statement_index,
            rolled_back,
        },
        WriteSqlError::UnsupportedType {
            statement_index, ..
        } => WriteSqlError::UnsupportedType {
            statement_index,
            rolled_back,
        },
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_risk::classify_sql;

    #[test]
    fn transaction_wrapping_respects_mysql_implicit_commit_and_explicit_tx() {
        let pure_dml = classify_sql(
            SqlDialectKind::MySql,
            "app",
            false,
            "INSERT INTO t VALUES (1); UPDATE t SET v = 2 WHERE id = 1",
        )
        .unwrap();
        assert!(should_wrap_in_transaction(
            SqlDialectKind::MySql,
            &pure_dml,
            true
        ));
        assert!(!should_wrap_in_transaction(
            SqlDialectKind::MySql,
            &pure_dml,
            false
        ));

        let mysql_ddl = classify_sql(
            SqlDialectKind::MySql,
            "app",
            false,
            "ALTER TABLE t ADD COLUMN x INT",
        )
        .unwrap();
        assert!(!should_wrap_in_transaction(
            SqlDialectKind::MySql,
            &mysql_ddl,
            true
        ));

        let pg_ddl = classify_sql(
            SqlDialectKind::PostgreSql,
            "app",
            false,
            "ALTER TABLE t ADD COLUMN x INT",
        )
        .unwrap();
        assert!(should_wrap_in_transaction(
            SqlDialectKind::PostgreSql,
            &pg_ddl,
            true
        ));

        let explicit_tx = classify_sql(
            SqlDialectKind::MySql,
            "app",
            false,
            "BEGIN; INSERT INTO t VALUES (1); COMMIT;",
        )
        .unwrap();
        assert!(!should_wrap_in_transaction(
            SqlDialectKind::MySql,
            &explicit_tx,
            true
        ));
    }

    #[test]
    fn validates_write_execution_limits() {
        let report = classify_sql(
            SqlDialectKind::PostgreSql,
            "app",
            false,
            "INSERT INTO t VALUES (1)",
        )
        .unwrap();
        assert!(validate_write_limits(&report, 100, 30_000).is_ok());
        assert!(validate_write_limits(&report, 0, 30_000).is_err());
        assert!(validate_write_limits(&report, MAX_ROW_LIMIT + 1, 30_000).is_err());
        assert!(validate_write_limits(&report, 100, 0).is_err());
        assert!(validate_write_limits(&report, 100, MAX_TIMEOUT_MS + 1).is_err());

        let mut empty = report;
        empty.statements.clear();
        empty.statement_count = 0;
        assert!(validate_write_limits(&empty, 100, 30_000).is_err());
    }

    #[test]
    fn error_messages_and_outcome_serialization_use_camel_case() {
        let err = WriteSqlError::Database {
            message: "duplicate key".into(),
            statement_index: Some(1),
            rolled_back: true,
        };
        assert!(err.rolled_back());
        assert!(!err.is_cancelled());
        assert_eq!(
            err.to_string(),
            "Statement #2 failed (transaction rolled back): duplicate key"
        );

        let outcome = WriteSqlBatchOutcome {
            statements: vec![WriteSqlStatementResult {
                index: 0,
                sql: "INSERT INTO t VALUES (1) RETURNING id".into(),
                category: SqlStatementCategory::InsertOrReplace,
                risk_level: SqlRiskLevel::Medium,
                is_ddl: false,
                rows_affected: 1,
                columns: vec![QueryColumn {
                    name: "id".into(),
                    database_type: "int4".into(),
                }],
                rows: vec![vec![QueryCell::Number { value: 1.0 }]],
                row_count: 1,
                truncated: false,
                duration_ms: 5,
                notices: vec![],
            }],
            total_rows_affected: 1,
            duration_ms: 6,
            rolled_back: false,
        };
        let json = serde_json::to_value(&outcome).unwrap();
        assert_eq!(json["totalRowsAffected"], 1);
        assert_eq!(json["rolledBack"], false);
        assert_eq!(json["statements"][0]["rowsAffected"], 1);
        assert_eq!(json["statements"][0]["riskLevel"], "medium");
        assert_eq!(json["statements"][0]["category"], "insertOrReplace");
    }

    #[test]
    fn lost_postgres_commit_reply_never_claims_a_rollback() {
        let error = sqlx::Error::Io(std::io::ErrorKind::UnexpectedEof.into());
        for index in [None, Some(2)] {
            let outcome = map_postgres_commit_error(&error, index, true);
            assert!(matches!(outcome, WriteSqlError::OutcomeUnknown));
            assert!(!outcome.rolled_back());
        }
    }

    #[test]
    fn outcome_unknown_and_audit_messages_are_honest_and_sanitized() {
        let secret = "SSN-999-88-7777";
        let db_err = WriteSqlError::Database {
            message: format!("duplicate key value violates unique constraint ({secret})"),
            statement_index: Some(0),
            rolled_back: true,
        };
        assert_eq!(db_err.audit_message(), "Database error");
        assert!(!db_err.audit_message().contains(secret));
        assert!(db_err.to_string().contains(secret));

        let unknown = WriteSqlError::OutcomeUnknown;
        assert!(!unknown.rolled_back());
        assert!(!unknown.is_cancelled());
        assert_eq!(unknown.audit_message(), "Outcome unknown");
        assert!(unknown.to_string().contains("may have been committed"));

        assert_eq!(
            WriteSqlError::Validation(format!("bad {secret}")).audit_message(),
            "Validation error"
        );
        assert_eq!(
            WriteSqlError::Timeout {
                statement_index: None,
                rolled_back: true
            }
            .audit_message(),
            "Timed out"
        );
        assert_eq!(
            WriteSqlError::Cancelled {
                statement_index: None,
                rolled_back: true
            }
            .audit_message(),
            "Cancelled"
        );
    }

    #[test]
    fn mysql_write_target_engine_validation_and_partial_rollback_outcomes_are_honest() {
        let target = MysqlWriteTargetTable {
            schema: "shop".into(),
            table: "legacy_logs".into(),
        };
        assert!(
            validate_mysql_write_target_engine(
                &target,
                Some((Some("BASE TABLE"), Some("InnoDB"), Some("YES")))
            )
            .is_ok()
        );
        assert!(validate_mysql_write_target_engine(&target, None).is_ok());

        let myisam_err = validate_mysql_write_target_engine(
            &target,
            Some((Some("BASE TABLE"), Some("MyISAM"), Some("NO"))),
        )
        .unwrap_err();
        assert!(myisam_err.contains("shop.legacy_logs"));
        assert!(myisam_err.contains("MyISAM"));

        let view_err =
            validate_mysql_write_target_engine(&target, Some((Some("VIEW"), None, None)))
                .unwrap_err();
        assert!(view_err.contains("VIEW"));

        // Warning 1196 NEVER reports rolled_back == true or "(transaction rolled back)"!
        let db_err = WriteSqlError::Database {
            message: "Duplicate entry '1'".into(),
            statement_index: Some(1),
            rolled_back: false,
        };
        let warning = detect_mysql_incomplete_rollback_warning(&[(
            "Warning".into(),
            1196,
            "Some non-transactional changed tables couldn't be rolled back".into(),
        )])
        .unwrap();
        let partial = apply_mysql_rollback_outcome(
            db_err,
            MysqlRollbackOutcome::PartialRollbackWarning(warning),
            false,
        );
        assert!(!partial.rolled_back());
        assert!(!partial.to_string().contains("(transaction rolled back)"));
        assert!(partial.to_string().contains("1196"));
        assert!(
            partial
                .to_string()
                .contains("partial changes may have persisted")
        );
        assert_eq!(
            partial.audit_message(),
            "Rollback incomplete; partial commit possible"
        );

        // Rollback failure ALSO never reports rolled_back == true.
        let failed = apply_mysql_rollback_outcome(
            WriteSqlError::Timeout {
                statement_index: Some(0),
                rolled_back: false,
            },
            MysqlRollbackOutcome::RollbackFailed,
            false,
        );
        assert!(!failed.rolled_back());
        assert!(!failed.to_string().contains("(transaction rolled back)"));

        // Clean rollback without prior commit DOES report rolled_back == true.
        let clean = apply_mysql_rollback_outcome(
            WriteSqlError::Database {
                message: "constraint failed".into(),
                statement_index: Some(1),
                rolled_back: false,
            },
            MysqlRollbackOutcome::RolledBack,
            false,
        );
        assert!(clean.rolled_back());
        assert!(clean.to_string().contains("(transaction rolled back)"));

        // Clean rollback WITH prior committed statement in the same batch MUST NOT report whole batch rolled back.
        let after_commit = apply_mysql_rollback_outcome(
            WriteSqlError::Database {
                message: "constraint failed".into(),
                statement_index: Some(3),
                rolled_back: false,
            },
            MysqlRollbackOutcome::RolledBack,
            true,
        );
        assert!(!after_commit.rolled_back());
        assert!(
            after_commit
                .to_string()
                .contains("earlier committed statements")
        );
    }

    #[test]
    fn validates_explicit_tx_batches_and_classifies_pg_tx_probe_states() {
        let unclosed_mysql = classify_sql(
            SqlDialectKind::MySql,
            "app",
            false,
            "BEGIN; UPDATE users SET active = 1 WHERE id = 1;",
        )
        .unwrap();
        let err = validate_explicit_tx_batch(SqlDialectKind::MySql, &unclosed_mysql).unwrap_err();
        assert!(matches!(err, WriteSqlError::Validation(_)));
        assert!(err.to_string().contains("Unclosed explicit transaction"));

        let autocommit_off = classify_sql(
            SqlDialectKind::MySql,
            "app",
            false,
            "SET autocommit = 0; UPDATE users SET active = 1 WHERE id = 1;",
        )
        .unwrap();
        let ac_err =
            validate_explicit_tx_batch(SqlDialectKind::MySql, &autocommit_off).unwrap_err();
        assert!(matches!(ac_err, WriteSqlError::Validation(_)));
        assert!(ac_err.to_string().contains("autocommit"));

        let closed_rollback = classify_sql(
            SqlDialectKind::PostgreSql,
            "app",
            false,
            "BEGIN; UPDATE users SET active = false WHERE id = 1; ROLLBACK;",
        )
        .unwrap();
        let analysis =
            validate_explicit_tx_batch(SqlDialectKind::PostgreSql, &closed_rollback).unwrap();
        assert!(analysis.ended_with_explicit_rollback);

        assert_eq!(
            classify_pg_tx_probe_result(Err(Some("25P01"))),
            PgTxProbeState::Idle
        );
        assert_eq!(
            classify_pg_tx_probe_result(Ok(())),
            PgTxProbeState::OpenTransaction
        );
        assert_eq!(
            classify_pg_tx_probe_result(Err(Some("25P02"))),
            PgTxProbeState::AbortedTransaction
        );
        assert_eq!(
            classify_pg_tx_probe_result(Err(Some("08006"))),
            PgTxProbeState::UnknownError
        );
    }
}
