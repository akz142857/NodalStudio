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
    sql_risk::{SqlClassificationReport, SqlDialectKind, SqlRiskLevel, SqlStatementCategory},
    value::cells_from_row as pg_cells_from_row,
};

const CONTROL_TIMEOUT: Duration = Duration::from_secs(2);
const ROLLBACK_TIMEOUT: Duration = Duration::from_secs(3);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_MYSQL_WARNINGS: usize = 20;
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
            Self::Validation(_) | Self::Connection(_) | Self::Internal(_) => false,
        }
    }

    #[must_use]
    pub const fn is_cancelled(&self) -> bool {
        matches!(self, Self::Cancelled { .. })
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
    validate_write_limits(report, row_limit, timeout_ms)?;
    let started = Instant::now();
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);

    // Immediately detach so session state, lock timeouts, and uncommitted transactions never leak.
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
            "SET SESSION max_execution_time = {timeout_ms}, lock_wait_timeout = {lock_secs}, innodb_lock_wait_timeout = {lock_secs}"
        ));
        sqlx::raw_sql(setup)
            .execute(&mut connection)
            .await
            .map_err(|error| map_mysql_error(&error, None, false))?;

        if use_tx {
            sqlx::raw_sql("START TRANSACTION")
                .execute(&mut connection)
                .await
                .map_err(|error| map_mysql_error(&error, None, false))?;
            tx_open = true;
        }

        let mut results = Vec::with_capacity(report.statements.len());
        let mut total_rows_affected = 0u64;

        for stmt in &report.statements {
            if cancellation.is_cancelled() {
                let rolled_back = rollback_mysql_if_open(&mut connection, &mut tx_open).await;
                return Err(WriteSqlError::Cancelled {
                    statement_index: Some(stmt.index),
                    rolled_back,
                });
            }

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
                                break;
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
                let rolled_back = rollback_mysql_if_open(&mut connection, &mut tx_open).await;
                return Err(attach_rolled_back(err, rolled_back));
            }

            let notices = if truncated {
                Vec::new()
            } else {
                fetch_mysql_warnings(&mut connection).await
            };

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
                duration_ms: u64::try_from(stmt_started.elapsed().as_millis()).unwrap_or(u64::MAX),
                notices,
            });
        }

        if tx_open {
            sqlx::raw_sql("COMMIT")
                .execute(&mut connection)
                .await
                .map_err(|error| map_mysql_error(&error, None, false))?;
            tx_open = false;
        }

        Ok(WriteSqlBatchOutcome {
            statements: results,
            total_rows_affected,
            duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            rolled_back: false,
        })
    };

    let result = tokio::select! {
        biased;
        () = cancellation.cancelled() => Err(WriteSqlError::Cancelled {
            statement_index: None,
            rolled_back: use_tx,
        }),
        res = tokio::time::timeout_at(deadline, operation) => res.unwrap_or(Err(WriteSqlError::Timeout {
            statement_index: None,
            rolled_back: use_tx,
        })),
    };

    if result.is_err()
        && let Some(id) = connection_id
    {
        let _ = tokio::time::timeout(CONTROL_TIMEOUT, async {
            let mut control = pool.acquire().await?;
            control.close_on_drop();
            sqlx::raw_sql(AssertSqlSafe(format!("KILL QUERY {id}")))
                .execute(&mut *control)
                .await
        })
        .await;
    }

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
/// Returns validation, connection, database, size, timeout, or cancellation errors.
#[allow(clippy::too_many_lines)]
pub async fn execute_write_sql_postgres(
    pool: &PgPool,
    report: &SqlClassificationReport,
    row_limit: u32,
    timeout_ms: u64,
    rollback_on_error: bool,
    cancellation: &CancellationToken,
) -> Result<WriteSqlBatchOutcome, WriteSqlError> {
    validate_write_limits(report, row_limit, timeout_ms)?;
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
    let mut tx_open = false;

    let operation = async {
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
                let rolled_back = rollback_postgres_if_open(&mut connection, &mut tx_open).await;
                return Err(WriteSqlError::Cancelled {
                    statement_index: Some(stmt.index),
                    rolled_back,
                });
            }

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
                        item.map_err(|error| map_postgres_error(&error, Some(stmt.index), false))?;
                    match item {
                        Either::Left(done) => {
                            rows_affected = rows_affected.saturating_add(done.rows_affected());
                        }
                        Either::Right(row) => {
                            if rows.len() >= row_limit as usize {
                                truncated = true;
                                break;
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

            if let Err(err) = exec_res {
                let rolled_back = rollback_postgres_if_open(&mut connection, &mut tx_open).await;
                return Err(attach_rolled_back(err, rolled_back));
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
                duration_ms: u64::try_from(stmt_started.elapsed().as_millis()).unwrap_or(u64::MAX),
                notices: Vec::new(),
            });
        }

        if tx_open {
            sqlx::raw_sql("COMMIT")
                .execute(&mut connection)
                .await
                .map_err(|error| map_postgres_error(&error, None, false))?;
            tx_open = false;
        }

        Ok(WriteSqlBatchOutcome {
            statements: results,
            total_rows_affected,
            duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            rolled_back: false,
        })
    };

    let result = tokio::select! {
        biased;
        () = cancellation.cancelled() => Err(WriteSqlError::Cancelled {
            statement_index: None,
            rolled_back: use_tx,
        }),
        res = tokio::time::timeout_at(deadline, operation) => res.unwrap_or(Err(WriteSqlError::Timeout {
            statement_index: None,
            rolled_back: use_tx,
        })),
    };

    if result.is_err()
        && let Some(pid) = backend_pid
    {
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

    if result.is_ok() {
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, connection.close()).await;
    } else {
        drop(connection);
    }

    result
}

async fn rollback_mysql_if_open(
    connection: &mut sqlx::MySqlConnection,
    tx_open: &mut bool,
) -> bool {
    if !*tx_open {
        return false;
    }
    *tx_open = false;
    let _ = tokio::time::timeout(
        ROLLBACK_TIMEOUT,
        sqlx::raw_sql("ROLLBACK").execute(connection),
    )
    .await;
    // Detached connection is dropped on error, guaranteeing rollback of non-DDL transactions.
    true
}

async fn rollback_postgres_if_open(
    connection: &mut sqlx::PgConnection,
    tx_open: &mut bool,
) -> bool {
    if !*tx_open {
        return false;
    }
    *tx_open = false;
    let _ = tokio::time::timeout(
        ROLLBACK_TIMEOUT,
        sqlx::raw_sql("ROLLBACK").execute(connection),
    )
    .await;
    true
}

async fn fetch_mysql_warnings(connection: &mut sqlx::MySqlConnection) -> Vec<String> {
    let Ok(Ok(rows)) = tokio::time::timeout(
        CONTROL_TIMEOUT,
        sqlx::raw_sql("SHOW WARNINGS").fetch_all(connection),
    )
    .await
    else {
        return Vec::new();
    };
    rows.into_iter()
        .take(MAX_MYSQL_WARNINGS)
        .filter_map(|row| {
            let level = row.try_get::<String, _>(0).ok()?;
            let code = row
                .try_get::<u64, _>(1)
                .map(|c| c.to_string())
                .or_else(|_| row.try_get::<String, _>(1))
                .unwrap_or_default();
            let message = row.try_get::<String, _>(2).ok()?;
            Some(format!("[{level} {code}] {message}"))
        })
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
}
