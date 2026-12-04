//! Dialect-aware SQL statement splitting and fail-closed risk grading for controlled write mode.

use std::{collections::HashMap, ops::ControlFlow};

use serde::{Deserialize, Serialize};
use sqlparser::{
    ast::{
        AlterTableOperation, FromTable, MergeAction, ObjectName, ObjectType, Query,
        RenameTableNameKind, SchemaName, SetExpr, Statement, TableFactor, TableObject,
        TableWithJoins, Visit, Visitor,
    },
    dialect::{MySqlDialect, PostgreSqlDialect},
    parser::Parser,
    tokenizer::{Token, Tokenizer},
};

use crate::{
    QueryError,
    guard::{
        has_explain_analyze, is_safe_mysql_show, validate_mysql_statement_ast,
        validate_postgres_query_ast,
    },
};

/// Maximum accepted SQL payload size for controlled write execution (512 KiB).
pub const MAX_WRITE_SQL_BYTES: usize = 512 * 1_024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SqlDialectKind {
    PostgreSql,
    MySql,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SqlRiskLevel {
    Safe,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SqlStatementCategory {
    ReadOnly,
    DmlWithWhere,
    DmlWithoutWhere,
    InsertOrReplace,
    Ddl,
    DropOrTruncate,
    ProcedureCall,
    CrossDatabaseWrite,
    UnparsedHighRisk,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SqlRiskReasonCode {
    ReadOnly,
    DmlWithWhere,
    DmlWithoutWhere,
    InsertOrReplace,
    MergeWithDelete,
    Ddl,
    DropOrTruncate,
    ProcedureCall,
    CrossDatabaseWrite,
    ExplainAnalyze,
    MutatingCteOrQuery,
    ExecutableComment,
    UnparsedHighRisk,
    MultiStatementFragment,
    PrivilegedOrUnknownStatement,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifiedSqlStatement {
    pub index: usize,
    pub sql: String,
    pub category: SqlStatementCategory,
    pub risk_level: SqlRiskLevel,
    pub is_ddl: bool,
    pub is_implicit_commit_ddl: bool,
    pub reason_code: SqlRiskReasonCode,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub struct SqlClassificationReport {
    pub statement_count: usize,
    pub highest_risk: SqlRiskLevel,
    pub contains_ddl: bool,
    pub contains_mysql_implicit_commit_ddl: bool,
    pub can_rollback_batch: bool,
    pub requires_target_confirmation: bool,
    pub confirmation_target: Option<String>,
    pub statements: Vec<ClassifiedSqlStatement>,
}

impl SqlClassificationReport {
    /// Returns `true` if any statement in the batch contains explicit transaction control
    /// (`BEGIN`, `START TRANSACTION`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE SAVEPOINT`),
    /// meaning the executor must not wrap the batch in an outer transaction.
    #[must_use]
    pub fn contains_explicit_transaction_control(&self, dialect: SqlDialectKind) -> bool {
        self.statements
            .iter()
            .any(|statement| is_explicit_transaction_control(dialect, &statement.sql))
    }
}

/// Splits a SQL script into individual statements while respecting dialect-specific quoting,
/// comments, `PostgreSQL` dollar-quoted blocks, and `MySQL` compound `BEGIN ... END` blocks.
///
/// Empty or comment-only fragments are omitted.
#[must_use]
#[allow(clippy::too_many_lines)]
pub fn split_sql_statements(dialect: SqlDialectKind, sql: &str) -> Vec<String> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut results = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;

    // MySQL compound block tracking (`BEGIN ... END`).
    let mut compound_begin_depth: usize = 0;
    let mut compound_case_depth: usize = 0;
    let mut seen_code_token_in_stmt = false;
    let mut prev_mysql_token_allows_compound_begin = false;
    let mut mysql_stmt_starts_with_create = false;
    let mut mysql_stmt_is_routine = false;
    let mut mysql_routine_paren_depth: usize = 0;
    let mut mysql_seen_routine_params = false;

    while i < len {
        let ch = bytes[i];

        // Single-line `--` comment.
        // In MySQL `--` starts a comment when followed by whitespace, control char, `-`, or EOF.
        if ch == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            let is_comment = match dialect {
                SqlDialectKind::PostgreSql => true,
                SqlDialectKind::MySql => {
                    i + 2 >= len
                        || bytes[i + 2].is_ascii_whitespace()
                        || bytes[i + 2].is_ascii_control()
                        || bytes[i + 2] == b'-'
                }
            };
            if is_comment {
                i += 2;
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
        }

        // MySQL `#` line comment.
        if dialect == SqlDialectKind::MySql && ch == b'#' {
            i += 1;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        // Block comment `/* ... */` (nested in PostgreSQL).
        if ch == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            let mut depth = 1usize;
            while i < len && depth > 0 {
                if dialect == SqlDialectKind::PostgreSql
                    && bytes[i] == b'/'
                    && i + 1 < len
                    && bytes[i + 1] == b'*'
                {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }

        // PostgreSQL escape string literal `E'...'` / `e'...'`.
        if dialect == SqlDialectKind::PostgreSql
            && (ch == b'E' || ch == b'e')
            && i + 1 < len
            && bytes[i + 1] == b'\''
            && (i == 0 || !is_ident_continue(bytes[i - 1]))
        {
            seen_code_token_in_stmt = true;
            prev_mysql_token_allows_compound_begin = false;
            i = skip_quoted(bytes, i + 1, b'\'', true);
            continue;
        }

        // Single-quoted string literal `'...'`.
        if ch == b'\'' {
            seen_code_token_in_stmt = true;
            prev_mysql_token_allows_compound_begin = false;
            i = skip_quoted(bytes, i, b'\'', dialect == SqlDialectKind::MySql);
            continue;
        }

        // Double-quoted identifier / string literal `"..."`.
        if ch == b'"' {
            seen_code_token_in_stmt = true;
            prev_mysql_token_allows_compound_begin = false;
            i = skip_quoted(bytes, i, b'"', dialect == SqlDialectKind::MySql);
            continue;
        }

        // MySQL backtick identifier `` `...` ``.
        if dialect == SqlDialectKind::MySql && ch == b'`' {
            seen_code_token_in_stmt = true;
            prev_mysql_token_allows_compound_begin = false;
            i = skip_quoted(bytes, i, b'`', false);
            continue;
        }

        // PostgreSQL dollar-quoted string `$$...$$` or `$tag$...$tag$`.
        if dialect == SqlDialectKind::PostgreSql
            && ch == b'$'
            && let Some(tag_end) = match_dollar_quote_tag(bytes, i)
        {
            seen_code_token_in_stmt = true;
            prev_mysql_token_allows_compound_begin = false;
            let tag = &bytes[i..=tag_end];
            i = tag_end + 1;
            let mut closed = false;
            while i + tag.len() <= len {
                if &bytes[i..i + tag.len()] == tag {
                    i += tag.len();
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                i = len;
            }
            continue;
        }

        // Statement delimiter `;`.
        if ch == b';' {
            if compound_begin_depth == 0 {
                let fragment = &sql[start..i];
                if has_non_comment_sql(dialect, fragment) {
                    results.push(fragment.trim().to_owned());
                }
                i += 1;
                start = i;
                seen_code_token_in_stmt = false;
                compound_case_depth = 0;
                prev_mysql_token_allows_compound_begin = false;
                mysql_stmt_starts_with_create = false;
                mysql_stmt_is_routine = false;
                mysql_routine_paren_depth = 0;
                mysql_seen_routine_params = false;
                continue;
            }
            prev_mysql_token_allows_compound_begin = false;
            i += 1;
            continue;
        }

        // ASCII identifier / keyword (needed for MySQL compound BEGIN...END tracking).
        if is_ident_start(ch) {
            let word_start = i;
            i += 1;
            while i < len && is_ident_continue(bytes[i]) {
                i += 1;
            }
            if dialect == SqlDialectKind::MySql {
                let word = &sql[word_start..i];
                if !seen_code_token_in_stmt {
                    mysql_stmt_starts_with_create = word.eq_ignore_ascii_case("CREATE");
                }
                if mysql_stmt_starts_with_create
                    && !mysql_stmt_is_routine
                    && (word.eq_ignore_ascii_case("FUNCTION")
                        || word.eq_ignore_ascii_case("PROCEDURE"))
                {
                    mysql_stmt_is_routine = true;
                }
                if word.eq_ignore_ascii_case("BEGIN") {
                    let is_tx_start = !seen_code_token_in_stmt
                        && compound_begin_depth == 0
                        && next_mysql_token_is_tx_terminator(sql, i);
                    let routine_body_begin = mysql_stmt_is_routine
                        && mysql_seen_routine_params
                        && mysql_routine_paren_depth == 0;
                    let can_open_compound = compound_begin_depth > 0
                        || prev_mysql_token_allows_compound_begin
                        || routine_body_begin;
                    if !is_tx_start && can_open_compound {
                        compound_begin_depth += 1;
                    }
                    prev_mysql_token_allows_compound_begin = false;
                } else if compound_begin_depth > 0 {
                    if word.eq_ignore_ascii_case("CASE") {
                        compound_case_depth += 1;
                        prev_mysql_token_allows_compound_begin = false;
                    } else if word.eq_ignore_ascii_case("END") {
                        if let Some((next_word, next_end)) = peek_next_mysql_word(sql, i) {
                            if next_word.eq_ignore_ascii_case("IF")
                                || next_word.eq_ignore_ascii_case("WHILE")
                                || next_word.eq_ignore_ascii_case("LOOP")
                                || next_word.eq_ignore_ascii_case("REPEAT")
                            {
                                i = next_end;
                            } else if next_word.eq_ignore_ascii_case("CASE") {
                                compound_case_depth = compound_case_depth.saturating_sub(1);
                                i = next_end;
                            } else if compound_case_depth > 0 {
                                compound_case_depth -= 1;
                            } else {
                                compound_begin_depth -= 1;
                            }
                        } else if compound_case_depth > 0 {
                            compound_case_depth -= 1;
                        } else {
                            compound_begin_depth -= 1;
                        }
                        prev_mysql_token_allows_compound_begin = false;
                    } else {
                        prev_mysql_token_allows_compound_begin = word.eq_ignore_ascii_case("DO")
                            || word.eq_ignore_ascii_case("THEN")
                            || word.eq_ignore_ascii_case("ELSE");
                    }
                } else {
                    prev_mysql_token_allows_compound_begin = word.eq_ignore_ascii_case("DO")
                        || word.eq_ignore_ascii_case("THEN")
                        || word.eq_ignore_ascii_case("ELSE");
                }
            }
            seen_code_token_in_stmt = true;
            continue;
        }

        if !ch.is_ascii_whitespace() {
            seen_code_token_in_stmt = true;
            if dialect == SqlDialectKind::MySql
                && mysql_stmt_is_routine
                && !mysql_seen_routine_params
            {
                if ch == b'(' {
                    mysql_routine_paren_depth += 1;
                } else if ch == b')' && mysql_routine_paren_depth > 0 {
                    mysql_routine_paren_depth -= 1;
                    if mysql_routine_paren_depth == 0 {
                        mysql_seen_routine_params = true;
                    }
                }
            }
            prev_mysql_token_allows_compound_begin = ch == b':' || ch == b')';
        }
        i += 1;
    }

    if start < len {
        let fragment = &sql[start..];
        if has_non_comment_sql(dialect, fragment) {
            results.push(fragment.trim().to_owned());
        }
    }

    results
}

/// Splits and classifies every SQL statement under a strict **fail-closed** policy.
///
/// Any statement that `sqlparser` cannot parse unambiguously, produces multiple AST statements,
/// contains `MySQL` executable comments/optimizer hints, or uses an unrecognized AST variant is
/// classified as [`SqlStatementCategory::UnparsedHighRisk`] with [`SqlRiskLevel::High`].
///
/// # Errors
/// Returns [`QueryError::Validation`] if `sql` is empty, exceeds [`MAX_WRITE_SQL_BYTES`], or
/// contains NUL bytes.
pub fn classify_sql(
    dialect: SqlDialectKind,
    target_database: &str,
    is_production: bool,
    sql: &str,
) -> Result<SqlClassificationReport, QueryError> {
    if sql.len() > MAX_WRITE_SQL_BYTES {
        return Err(QueryError::Validation(
            "SQL exceeds the 512 KiB size limit.".into(),
        ));
    }
    if sql.contains('\0') {
        return Err(QueryError::Validation(
            "SQL cannot contain NUL bytes.".into(),
        ));
    }
    let split = split_sql_statements(dialect, sql);
    if split.is_empty() {
        return Err(QueryError::Validation("SQL cannot be empty.".into()));
    }

    let mut statements = Vec::with_capacity(split.len());
    let mut highest_risk = SqlRiskLevel::Safe;
    let mut contains_ddl = false;
    let mut contains_mysql_implicit_commit_ddl = false;
    let mut has_explicit_tx = false;
    let mut has_unparsed_high_risk = false;
    let mut has_pg_non_transactional = false;

    for (index, stmt_sql) in split.into_iter().enumerate() {
        let classified = classify_single_statement(dialect, target_database, index, stmt_sql);
        if classified.risk_level > highest_risk {
            highest_risk = classified.risk_level;
        }
        contains_ddl |= classified.is_ddl;
        contains_mysql_implicit_commit_ddl |= classified.is_implicit_commit_ddl;
        has_explicit_tx |= is_explicit_transaction_control(dialect, &classified.sql);
        has_unparsed_high_risk |= classified.category == SqlStatementCategory::UnparsedHighRisk;
        has_pg_non_transactional |= dialect == SqlDialectKind::PostgreSql
            && is_pg_non_transactional_statement(&classified.sql);
        statements.push(classified);
    }

    let mysql_unparsed_risk = dialect == SqlDialectKind::MySql && has_unparsed_high_risk;
    let can_rollback_batch = !(contains_mysql_implicit_commit_ddl
        || has_explicit_tx
        || mysql_unparsed_risk
        || has_pg_non_transactional);
    let requires_target_confirmation = highest_risk == SqlRiskLevel::High && is_production;
    let confirmation_target = requires_target_confirmation.then(|| target_database.to_owned());

    Ok(SqlClassificationReport {
        statement_count: statements.len(),
        highest_risk,
        contains_ddl,
        contains_mysql_implicit_commit_ddl,
        can_rollback_batch,
        requires_target_confirmation,
        confirmation_target,
        statements,
    })
}

fn classify_single_statement(
    dialect: SqlDialectKind,
    target_database: &str,
    index: usize,
    sql: String,
) -> ClassifiedSqlStatement {
    if dialect == SqlDialectKind::MySql && contains_mysql_executable_comment(&sql) {
        let is_ddl = looks_like_ddl(dialect, &sql);
        return ClassifiedSqlStatement {
            index,
            sql,
            category: SqlStatementCategory::UnparsedHighRisk,
            risk_level: SqlRiskLevel::High,
            is_ddl,
            is_implicit_commit_ddl: is_ddl,
            reason_code: SqlRiskReasonCode::ExecutableComment,
            reason: "MySQL executable comments or optimizer hints are classified as high risk (fail-closed)."
                .into(),
        };
    }

    let parsed = match dialect {
        SqlDialectKind::PostgreSql => Parser::parse_sql(&PostgreSqlDialect {}, &sql),
        SqlDialectKind::MySql => Parser::parse_sql(&MySqlDialect {}, &sql),
    };

    let Ok(ast_statements) = parsed else {
        let is_ddl = looks_like_ddl(dialect, &sql);
        return ClassifiedSqlStatement {
            index,
            sql,
            category: SqlStatementCategory::UnparsedHighRisk,
            risk_level: SqlRiskLevel::High,
            is_ddl,
            is_implicit_commit_ddl: dialect == SqlDialectKind::MySql && is_ddl,
            reason_code: SqlRiskReasonCode::UnparsedHighRisk,
            reason: "Statement could not be fully parsed by the SQL analyzer and is classified as high risk (fail-closed)."
                .into(),
        };
    };

    let [statement] = ast_statements.as_slice() else {
        let is_ddl = looks_like_ddl(dialect, &sql)
            || ast_statements.iter().any(|stmt| {
                let stmt_str = stmt.to_string();
                let (_, _, stmt_ddl, _, _) =
                    classify_ast_statement(dialect, target_database, stmt, &stmt_str);
                stmt_ddl
            });
        return ClassifiedSqlStatement {
            index,
            sql,
            category: SqlStatementCategory::UnparsedHighRisk,
            risk_level: SqlRiskLevel::High,
            is_ddl,
            is_implicit_commit_ddl: dialect == SqlDialectKind::MySql && is_ddl,
            reason_code: SqlRiskReasonCode::MultiStatementFragment,
            reason: "Statement did not parse into a single unambiguous AST node and is classified as high risk (fail-closed)."
                .into(),
        };
    };

    let (category, risk_level, is_ddl, reason_code, reason) =
        classify_ast_statement(dialect, target_database, statement, &sql);
    let is_implicit_commit_ddl = dialect == SqlDialectKind::MySql && is_ddl;

    ClassifiedSqlStatement {
        index,
        sql,
        category,
        risk_level,
        is_ddl,
        is_implicit_commit_ddl,
        reason_code,
        reason,
    }
}

#[allow(clippy::too_many_lines)]
fn classify_ast_statement(
    dialect: SqlDialectKind,
    target_database: &str,
    statement: &Statement,
    raw_sql: &str,
) -> (
    SqlStatementCategory,
    SqlRiskLevel,
    bool,
    SqlRiskReasonCode,
    String,
) {
    match statement {
        Statement::Query(query) => classify_query(dialect, target_database, query, statement),

        Statement::ExplainTable { .. } => (
            SqlStatementCategory::ReadOnly,
            SqlRiskLevel::Safe,
            false,
            SqlRiskReasonCode::ReadOnly,
            "Read-only DESCRIBE/EXPLAIN table metadata statement.".into(),
        ),

        Statement::Explain {
            analyze,
            statement: inner,
            options,
            ..
        } => {
            let is_analyze = has_explain_analyze(*analyze, options.as_deref());
            if !is_analyze
                && let Statement::Query(query) = inner.as_ref()
                && is_pure_read_only_query(dialect, query, inner)
            {
                return (
                    SqlStatementCategory::ReadOnly,
                    SqlRiskLevel::Safe,
                    false,
                    SqlRiskReasonCode::ReadOnly,
                    "Read-only EXPLAIN of a SELECT/WITH query.".into(),
                );
            }
            let (inner_cat, inner_risk, inner_ddl, _, _) =
                classify_ast_statement(dialect, target_database, inner, raw_sql);
            if is_analyze {
                let effective_risk = inner_risk.max(SqlRiskLevel::Medium);
                let reason = if inner_cat == SqlStatementCategory::ReadOnly {
                    "EXPLAIN ANALYZE executes the query and may invoke volatile functions or incur heavy server load."
                } else {
                    "EXPLAIN ANALYZE executes the inner non-read-only statement."
                };
                (
                    inner_cat,
                    effective_risk,
                    inner_ddl,
                    SqlRiskReasonCode::ExplainAnalyze,
                    reason.into(),
                )
            } else {
                (
                    inner_cat,
                    inner_risk.max(SqlRiskLevel::Medium),
                    false,
                    SqlRiskReasonCode::ExplainAnalyze,
                    "EXPLAIN wraps a non-read-only statement and requires confirmation.".into(),
                )
            }
        }

        stmt if is_safe_show_for_dialect(dialect, stmt) => {
            if dialect == SqlDialectKind::MySql && validate_mysql_statement_ast(stmt).is_err() {
                return (
                    SqlStatementCategory::UnparsedHighRisk,
                    SqlRiskLevel::High,
                    false,
                    SqlRiskReasonCode::PrivilegedOrUnknownStatement,
                    "SHOW statement contains disallowed locking or server-file expressions.".into(),
                );
            }
            (
                SqlStatementCategory::ReadOnly,
                SqlRiskLevel::Safe,
                false,
                SqlRiskReasonCode::ReadOnly,
                "Read-only SHOW diagnostic statement.".into(),
            )
        }

        // DROP / TRUNCATE -> High (DDL)
        Statement::Drop { .. }
        | Statement::DropFunction(_)
        | Statement::DropDomain(_)
        | Statement::DropProcedure { .. }
        | Statement::DropTrigger(_)
        | Statement::DropExtension(_)
        | Statement::DropPolicy(_)
        | Statement::DropOperator(_)
        | Statement::DropOperatorFamily(_)
        | Statement::DropOperatorClass(_)
        | Statement::DropSecret { .. }
        | Statement::DropConnector { .. }
        | Statement::Truncate(_) => {
            if has_cross_database_target(dialect, target_database, statement) {
                (
                    SqlStatementCategory::CrossDatabaseWrite,
                    SqlRiskLevel::High,
                    true,
                    SqlRiskReasonCode::CrossDatabaseWrite,
                    "Destructive DROP/TRUNCATE targets another database.".into(),
                )
            } else {
                (
                    SqlStatementCategory::DropOrTruncate,
                    SqlRiskLevel::High,
                    true,
                    SqlRiskReasonCode::DropOrTruncate,
                    "Destructive DROP or TRUNCATE statement permanently removes objects or rows."
                        .into(),
                )
            }
        }

        // UPDATE
        Statement::Update(update) => {
            if has_cross_database_target(dialect, target_database, statement) {
                (
                    SqlStatementCategory::CrossDatabaseWrite,
                    SqlRiskLevel::High,
                    false,
                    SqlRiskReasonCode::CrossDatabaseWrite,
                    "UPDATE references a database outside the active connection target.".into(),
                )
            } else if update.selection.is_none() {
                (
                    SqlStatementCategory::DmlWithoutWhere,
                    SqlRiskLevel::High,
                    false,
                    SqlRiskReasonCode::DmlWithoutWhere,
                    "UPDATE statement has no WHERE clause and may modify every row.".into(),
                )
            } else {
                (
                    SqlStatementCategory::DmlWithWhere,
                    SqlRiskLevel::Medium,
                    false,
                    SqlRiskReasonCode::DmlWithWhere,
                    "UPDATE statement scoped with a WHERE clause.".into(),
                )
            }
        }

        // DELETE
        Statement::Delete(delete) => {
            if has_cross_database_target(dialect, target_database, statement) {
                (
                    SqlStatementCategory::CrossDatabaseWrite,
                    SqlRiskLevel::High,
                    false,
                    SqlRiskReasonCode::CrossDatabaseWrite,
                    "DELETE references a database outside the active connection target.".into(),
                )
            } else if delete.selection.is_none() {
                (
                    SqlStatementCategory::DmlWithoutWhere,
                    SqlRiskLevel::High,
                    false,
                    SqlRiskReasonCode::DmlWithoutWhere,
                    "DELETE statement has no WHERE clause and will delete every row.".into(),
                )
            } else {
                (
                    SqlStatementCategory::DmlWithWhere,
                    SqlRiskLevel::Medium,
                    false,
                    SqlRiskReasonCode::DmlWithWhere,
                    "DELETE statement scoped with a WHERE clause.".into(),
                )
            }
        }

        // INSERT / REPLACE / MERGE
        Statement::Insert(insert) => {
            if has_cross_database_target(dialect, target_database, statement) {
                (
                    SqlStatementCategory::CrossDatabaseWrite,
                    SqlRiskLevel::High,
                    false,
                    SqlRiskReasonCode::CrossDatabaseWrite,
                    "INSERT/REPLACE references a database outside the active connection target."
                        .into(),
                )
            } else if let Some(source) = &insert.source
                && let Some((src_category, src_risk, src_reason)) =
                    classify_mutating_query(dialect, target_database, source)
                && src_risk > SqlRiskLevel::Medium
            {
                (
                    src_category,
                    src_risk,
                    false,
                    SqlRiskReasonCode::MutatingCteOrQuery,
                    format!("INSERT source query contains high-risk mutation: {src_reason}"),
                )
            } else {
                (
                    SqlStatementCategory::InsertOrReplace,
                    SqlRiskLevel::Medium,
                    false,
                    SqlRiskReasonCode::InsertOrReplace,
                    "INSERT or REPLACE data modification statement.".into(),
                )
            }
        }
        Statement::Merge(merge) => {
            if has_cross_database_target(dialect, target_database, statement) {
                (
                    SqlStatementCategory::CrossDatabaseWrite,
                    SqlRiskLevel::High,
                    false,
                    SqlRiskReasonCode::CrossDatabaseWrite,
                    "MERGE references a database outside the active connection target.".into(),
                )
            } else if merge
                .clauses
                .iter()
                .any(|clause| matches!(clause.action, MergeAction::Delete { .. }))
            {
                (
                    SqlStatementCategory::DmlWithoutWhere,
                    SqlRiskLevel::High,
                    false,
                    SqlRiskReasonCode::MergeWithDelete,
                    "MERGE statement contains a DELETE action and requires high-risk confirmation."
                        .into(),
                )
            } else {
                (
                    SqlStatementCategory::InsertOrReplace,
                    SqlRiskLevel::Medium,
                    false,
                    SqlRiskReasonCode::InsertOrReplace,
                    "MERGE data modification statement.".into(),
                )
            }
        }

        // CREATE / ALTER / RENAME DDL
        Statement::CreateTable(table) => {
            if has_cross_database_target(dialect, target_database, statement) {
                (
                    SqlStatementCategory::CrossDatabaseWrite,
                    SqlRiskLevel::High,
                    true,
                    SqlRiskReasonCode::CrossDatabaseWrite,
                    "DDL statement targets a database outside the active connection target.".into(),
                )
            } else if let Some(source) = &table.query
                && let Some((src_category, src_risk, src_reason)) =
                    classify_mutating_query(dialect, target_database, source)
                && src_risk > SqlRiskLevel::Medium
            {
                (
                    src_category,
                    src_risk,
                    true,
                    SqlRiskReasonCode::MutatingCteOrQuery,
                    format!("CREATE TABLE AS query contains high-risk mutation: {src_reason}"),
                )
            } else {
                (
                    SqlStatementCategory::Ddl,
                    SqlRiskLevel::Medium,
                    true,
                    SqlRiskReasonCode::Ddl,
                    "Schema DDL statement (CREATE/ALTER/RENAME).".into(),
                )
            }
        }
        Statement::CreateIndex(_)
        | Statement::CreateView(_)
        | Statement::CreateFunction(_)
        | Statement::CreateProcedure { .. }
        | Statement::CreateTrigger(_)
        | Statement::CreateType { .. }
        | Statement::CreateSequence { .. }
        | Statement::CreateDomain(_)
        | Statement::CreateSchema { .. }
        | Statement::CreateExtension(_)
        | Statement::CreateCollation(_)
        | Statement::CreatePolicy(_)
        | Statement::AlterTable(_)
        | Statement::AlterIndex { .. }
        | Statement::AlterView { .. }
        | Statement::AlterFunction(_)
        | Statement::AlterType(_)
        | Statement::AlterSchema(_)
        | Statement::AlterPolicy(_)
        | Statement::AlterCollation(_)
        | Statement::RenameTable(_) => {
            if has_cross_database_target(dialect, target_database, statement) {
                (
                    SqlStatementCategory::CrossDatabaseWrite,
                    SqlRiskLevel::High,
                    true,
                    SqlRiskReasonCode::CrossDatabaseWrite,
                    "DDL statement targets a database outside the active connection target.".into(),
                )
            } else {
                (
                    SqlStatementCategory::Ddl,
                    SqlRiskLevel::Medium,
                    true,
                    SqlRiskReasonCode::Ddl,
                    "Schema DDL statement (CREATE/ALTER/RENAME).".into(),
                )
            }
        }

        Statement::CreateDatabase { .. } => (
            SqlStatementCategory::CrossDatabaseWrite,
            SqlRiskLevel::High,
            true,
            SqlRiskReasonCode::CrossDatabaseWrite,
            "CREATE DATABASE operates at the server level outside the active database.".into(),
        ),

        // CALL stored procedure
        Statement::Call(_) => {
            if has_cross_database_target(dialect, target_database, statement) {
                (
                    SqlStatementCategory::CrossDatabaseWrite,
                    SqlRiskLevel::High,
                    false,
                    SqlRiskReasonCode::CrossDatabaseWrite,
                    "Procedure CALL targets a database outside the active connection target."
                        .into(),
                )
            } else {
                (
                    SqlStatementCategory::ProcedureCall,
                    SqlRiskLevel::Medium,
                    false,
                    SqlRiskReasonCode::ProcedureCall,
                    "Stored procedure CALL may perform server-side writes.".into(),
                )
            }
        }

        // Everything else: Fail-Closed High!
        _ => {
            let is_ddl = looks_like_ddl(dialect, raw_sql);
            (
                SqlStatementCategory::UnparsedHighRisk,
                SqlRiskLevel::High,
                is_ddl,
                SqlRiskReasonCode::PrivilegedOrUnknownStatement,
                "Administrative, session, transaction, or unrecognized SQL statement requires high-risk confirmation (fail-closed)."
                    .into(),
            )
        }
    }
}

fn classify_query(
    dialect: SqlDialectKind,
    target_database: &str,
    query: &Query,
    statement: &Statement,
) -> (
    SqlStatementCategory,
    SqlRiskLevel,
    bool,
    SqlRiskReasonCode,
    String,
) {
    if is_pure_read_only_query(dialect, query, statement) {
        return (
            SqlStatementCategory::ReadOnly,
            SqlRiskLevel::Safe,
            false,
            SqlRiskReasonCode::ReadOnly,
            "Read-only SELECT/WITH query.".into(),
        );
    }

    // Any non-read-only query referencing another database escalates fail-closed to CrossDatabaseWrite.
    if has_cross_database_target(dialect, target_database, statement) {
        return (
            SqlStatementCategory::CrossDatabaseWrite,
            SqlRiskLevel::High,
            query_has_select_into(query) && dialect == SqlDialectKind::PostgreSql,
            SqlRiskReasonCode::CrossDatabaseWrite,
            "Mutating query references a database outside the active connection target.".into(),
        );
    }

    // Evaluate all CTEs (recursively) AND `query.body`, taking the maximum risk.
    if let Some((category, risk, reason)) = classify_mutating_query(dialect, target_database, query)
    {
        return (
            category,
            risk,
            false,
            SqlRiskReasonCode::MutatingCteOrQuery,
            reason,
        );
    }

    // SELECT ... INTO creates a table or writes to a file/variable.
    if query_has_select_into(query) {
        return (
            SqlStatementCategory::UnparsedHighRisk,
            SqlRiskLevel::High,
            dialect == SqlDialectKind::PostgreSql,
            SqlRiskReasonCode::MutatingCteOrQuery,
            "SELECT INTO writes a new table or file and requires high-risk confirmation.".into(),
        );
    }

    // Locking SELECT (`FOR UPDATE`), variable assignments (`:=`), or `GET_LOCK`/`LOAD_FILE`.
    (
        SqlStatementCategory::UnparsedHighRisk,
        SqlRiskLevel::High,
        false,
        SqlRiskReasonCode::MutatingCteOrQuery,
        "Query uses locking clauses, variable assignments, or server functions and requires high-risk confirmation."
            .into(),
    )
}

fn merge_mutating_finding(
    current: &mut Option<(SqlStatementCategory, SqlRiskLevel, String)>,
    candidate: (SqlStatementCategory, SqlRiskLevel, String),
) {
    let should_replace = match current {
        None => true,
        Some((cur_cat, cur_risk, _)) => {
            candidate.1 > *cur_risk
                || (candidate.1 == *cur_risk
                    && candidate.0 == SqlStatementCategory::CrossDatabaseWrite
                    && *cur_cat != SqlStatementCategory::CrossDatabaseWrite)
        }
    };
    if should_replace {
        *current = Some(candidate);
    }
}

fn classify_mutating_query(
    dialect: SqlDialectKind,
    target_database: &str,
    query: &Query,
) -> Option<(SqlStatementCategory, SqlRiskLevel, String)> {
    let mut worst: Option<(SqlStatementCategory, SqlRiskLevel, String)> = None;
    if let Some(with) = &query.with {
        for cte in &with.cte_tables {
            if let Some(finding) = classify_mutating_query(dialect, target_database, &cte.query) {
                merge_mutating_finding(&mut worst, finding);
            }
        }
    }
    if let Some(body_finding) = classify_mutating_set_expr(dialect, target_database, &query.body) {
        merge_mutating_finding(&mut worst, body_finding);
    }
    worst
}

fn classify_mutating_set_expr(
    dialect: SqlDialectKind,
    target_database: &str,
    expr: &SetExpr,
) -> Option<(SqlStatementCategory, SqlRiskLevel, String)> {
    match expr {
        SetExpr::Update(stmt)
        | SetExpr::Delete(stmt)
        | SetExpr::Insert(stmt)
        | SetExpr::Merge(stmt) => {
            let (category, risk, _, _, reason) =
                classify_ast_statement(dialect, target_database, stmt, "");
            Some((category, risk, format!("Mutating CTE/body: {reason}")))
        }
        SetExpr::Query(inner) => classify_mutating_query(dialect, target_database, inner),
        SetExpr::SetOperation { left, right, .. } => {
            let mut worst = classify_mutating_set_expr(dialect, target_database, left);
            if let Some(right_finding) = classify_mutating_set_expr(dialect, target_database, right)
            {
                merge_mutating_finding(&mut worst, right_finding);
            }
            worst
        }
        _ => None,
    }
}

fn query_has_select_into(query: &Query) -> bool {
    match query.body.as_ref() {
        SetExpr::Select(select) => select.into.is_some(),
        SetExpr::Query(inner) => query_has_select_into(inner),
        SetExpr::SetOperation { left, right, .. } => {
            set_expr_has_select_into(left) || set_expr_has_select_into(right)
        }
        _ => false,
    }
}

fn set_expr_has_select_into(expr: &SetExpr) -> bool {
    match expr {
        SetExpr::Select(select) => select.into.is_some(),
        SetExpr::Query(inner) => query_has_select_into(inner),
        SetExpr::SetOperation { left, right, .. } => {
            set_expr_has_select_into(left) || set_expr_has_select_into(right)
        }
        _ => false,
    }
}

fn is_pure_read_only_query(dialect: SqlDialectKind, query: &Query, statement: &Statement) -> bool {
    match dialect {
        SqlDialectKind::PostgreSql => validate_postgres_query_ast(query).is_ok(),
        SqlDialectKind::MySql => {
            if validate_mysql_statement_ast(statement).is_err() {
                return false;
            }
            // Also reject `:=` variable assignment inside MySQL SELECT.
            let raw = statement.to_string();
            !mysql_has_assignment_token(&raw)
        }
    }
}

const fn is_safe_show_for_dialect(dialect: SqlDialectKind, statement: &Statement) -> bool {
    match dialect {
        SqlDialectKind::PostgreSql => matches!(statement, Statement::ShowVariable { .. }),
        SqlDialectKind::MySql => is_safe_mysql_show(statement),
    }
}

fn mysql_has_assignment_token(sql: &str) -> bool {
    Tokenizer::new(&MySqlDialect {}, sql)
        .tokenize()
        .is_ok_and(|tokens| {
            tokens
                .iter()
                .any(|token| matches!(token, Token::Assignment))
        })
}

/// Scans raw `MySQL` SQL outside quoted literals and line comments for server-executed
/// comments (`/*!`, `/*M!`, `/*m!`), optimizer hints (`/*+`), or nested `/*` inside block
/// comments. Unlike `sqlparser`'s tokenizer (which expands `/*!...*/` inline), this check
/// inspects the raw comment openers directly.
pub(crate) fn contains_mysql_executable_comment(sql: &str) -> bool {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    while i < len {
        let ch = bytes[i];
        // Line comment `--` (with MySQL whitespace/control/`-`/EOF rule)
        if ch == b'-'
            && i + 1 < len
            && bytes[i + 1] == b'-'
            && (i + 2 >= len
                || bytes[i + 2].is_ascii_whitespace()
                || bytes[i + 2].is_ascii_control()
                || bytes[i + 2] == b'-')
        {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Line comment `#`
        if ch == b'#' {
            i += 1;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Quoted strings / identifiers
        if ch == b'\'' {
            i = skip_quoted(bytes, i, b'\'', true);
            continue;
        }
        if ch == b'"' {
            i = skip_quoted(bytes, i, b'"', true);
            continue;
        }
        if ch == b'`' {
            i = skip_quoted(bytes, i, b'`', false);
            continue;
        }
        // Block comment `/* ... */`
        if ch == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            let content_start = i + 2;
            if content_start < len {
                let first = bytes[content_start];
                if first == b'!' || first == b'+' {
                    return true;
                }
                if (first == b'M' || first == b'm')
                    && content_start + 1 < len
                    && bytes[content_start + 1] == b'!'
                {
                    return true;
                }
            }
            i = content_start;
            while i + 1 < len {
                if bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    return true;
                }
                if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    i += 2;
                    break;
                }
                i += 1;
            }
            continue;
        }
        i += 1;
    }
    false
}

fn is_cross_database_object(
    dialect: SqlDialectKind,
    target_database: &str,
    name: &ObjectName,
) -> bool {
    if name.0.iter().any(|part| part.as_ident().is_none()) {
        return true;
    }
    match (dialect, name.0.as_slice()) {
        (_, [_]) | (SqlDialectKind::PostgreSql, [_, _]) => false,
        (SqlDialectKind::MySql, [db, _]) | (SqlDialectKind::PostgreSql, [db, _, _]) => db
            .as_ident()
            .is_none_or(|ident| ident.value != target_database),
        (SqlDialectKind::MySql | SqlDialectKind::PostgreSql, _) => true,
    }
}

struct CrossDatabaseVisitor<'a> {
    dialect: SqlDialectKind,
    target_database: &'a str,
}

impl Visitor for CrossDatabaseVisitor<'_> {
    type Break = ();
    fn pre_visit_relation(&mut self, relation: &ObjectName) -> ControlFlow<()> {
        if is_cross_database_object(self.dialect, self.target_database, relation) {
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    }
}

#[allow(clippy::too_many_lines)]
fn has_cross_database_target(
    dialect: SqlDialectKind,
    target_database: &str,
    statement: &Statement,
) -> bool {
    // 1. Visitor checks all relations inside the statement (tables, CTE sources, subqueries).
    let mut visitor = CrossDatabaseVisitor {
        dialect,
        target_database,
    };
    if statement.visit(&mut visitor).is_break() {
        return true;
    }

    // 2. Explicit object-name checks for DDL/DML fields not visited by `visit_relation`.
    let check = |name: &ObjectName| is_cross_database_object(dialect, target_database, name);

    match statement {
        Statement::Update(update) => table_with_joins_cross_db(&update.table, &check),
        Statement::Delete(delete) => {
            delete.tables.iter().any(check)
                || match &delete.from {
                    FromTable::WithFromKeyword(tables) | FromTable::WithoutKeyword(tables) => {
                        tables
                            .iter()
                            .any(|table| table_with_joins_cross_db(table, &check))
                    }
                }
        }
        Statement::Insert(insert) => match &insert.table {
            TableObject::TableName(name) => check(name),
            TableObject::TableFunction(_) | TableObject::TableQuery(_) => false,
        },
        Statement::Merge(merge) => table_factor_cross_db(&merge.table, &check),
        Statement::CreateTable(table) => check(&table.name),
        Statement::CreateIndex(index) => {
            check(&index.table_name) || index.name.as_ref().is_some_and(check)
        }
        Statement::CreateView(view) => check(&view.name),
        Statement::CreateFunction(func) => check(&func.name),
        Statement::CreateProcedure { name, .. }
        | Statement::CreateType { name, .. }
        | Statement::CreateSequence { name, .. }
        | Statement::AlterIndex { name, .. }
        | Statement::AlterView { name, .. } => check(name),
        Statement::CreateTrigger(trigger) => check(&trigger.name) || check(&trigger.table_name),
        Statement::CreateDomain(domain) => check(&domain.name),
        Statement::CreateSchema { schema_name, .. } if dialect == SqlDialectKind::MySql => {
            // In MySQL, CREATE SCHEMA is a synonym for CREATE DATABASE.
            match schema_name {
                SchemaName::Simple(name) | SchemaName::NamedAuthorization(name, _) => name
                    .0
                    .first()
                    .and_then(|p| p.as_ident())
                    .is_none_or(|id| id.value != target_database || name.0.len() > 1),
                SchemaName::UnnamedAuthorization(_) => true,
            }
        }
        Statement::AlterSchema(alter) if dialect == SqlDialectKind::MySql => alter
            .name
            .0
            .first()
            .and_then(|p| p.as_ident())
            .is_none_or(|id| id.value != target_database || alter.name.0.len() > 1),
        Statement::AlterTable(alter) => {
            check(&alter.name)
                || alter.operations.iter().any(|op| match op {
                    AlterTableOperation::RenameTable {
                        table_name: RenameTableNameKind::As(name) | RenameTableNameKind::To(name),
                    } => check(name),
                    _ => false,
                })
        }
        Statement::AlterFunction(alter) => check(&alter.function.name),
        Statement::AlterType(alter) => check(&alter.name),
        Statement::RenameTable(renames) => renames
            .iter()
            .any(|rename| check(&rename.old_name) || check(&rename.new_name)),
        Statement::Drop {
            object_type,
            names,
            table,
            ..
        } => {
            if matches!(object_type, ObjectType::Database)
                || (dialect == SqlDialectKind::MySql && matches!(object_type, ObjectType::Schema))
            {
                return true;
            }
            names.iter().any(check) || table.as_ref().is_some_and(check)
        }
        Statement::DropFunction(drop) => drop.func_desc.iter().any(|desc| check(&desc.name)),
        Statement::DropProcedure { proc_desc, .. } => {
            proc_desc.iter().any(|desc| check(&desc.name))
        }
        Statement::DropTrigger(drop) => {
            check(&drop.trigger_name) || drop.table_name.as_ref().is_some_and(check)
        }
        Statement::DropDomain(drop) => check(&drop.name),
        Statement::Truncate(truncate) => truncate
            .table_names
            .iter()
            .any(|target| check(&target.name)),
        Statement::Call(function) => check(&function.name),
        _ => false,
    }
}

fn table_with_joins_cross_db(table: &TableWithJoins, check: &impl Fn(&ObjectName) -> bool) -> bool {
    table_factor_cross_db(&table.relation, check)
        || table
            .joins
            .iter()
            .any(|join| table_factor_cross_db(&join.relation, check))
}

fn table_factor_cross_db(factor: &TableFactor, check: &impl Fn(&ObjectName) -> bool) -> bool {
    match factor {
        TableFactor::Table { name, .. } => check(name),
        TableFactor::NestedJoin {
            table_with_joins, ..
        } => table_with_joins_cross_db(table_with_joins, check),
        _ => false,
    }
}

/// Detects leading DDL keywords (`CREATE`/`ALTER`/`DROP`/`TRUNCATE`/`RENAME`) even when
/// `sqlparser` cannot parse the statement (e.g. `MySQL` `CREATE EVENT ... DO BEGIN ... END`).
fn looks_like_ddl(dialect: SqlDialectKind, sql: &str) -> bool {
    first_sql_keyword(dialect, sql).is_some_and(|kw| {
        kw.eq_ignore_ascii_case("CREATE")
            || kw.eq_ignore_ascii_case("ALTER")
            || kw.eq_ignore_ascii_case("DROP")
            || kw.eq_ignore_ascii_case("TRUNCATE")
            || kw.eq_ignore_ascii_case("RENAME")
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MysqlWriteTargetTable {
    pub schema: String,
    pub table: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MysqlBatchWriteTargets {
    /// Direct base target tables resolved for every mutating statement in the batch.
    /// Empty for pure read-only batches.
    Resolved(Vec<MysqlWriteTargetTable>),
    /// At least one statement cannot have its target storage engines statically verified
    /// (e.g., `CALL`, unparsed SQL, dynamic target, or non-standard mutating statement).
    Unverifiable(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExplicitTxEffect {
    None,
    Begin,
    DisableAutocommit,
    EnableAutocommit,
    ContinueOpen,
    CommitAndChain,
    Commit,
    Rollback,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(clippy::struct_excessive_bools)]
pub struct ExplicitTxBatchAnalysis {
    pub has_explicit_tx_control: bool,
    pub disables_autocommit: bool,
    pub leaves_transaction_open: bool,
    /// `true` when explicit transaction control rolled back all work in the batch without any
    /// committed write before or after the final `ROLLBACK` / `ABORT`.
    pub ended_with_explicit_rollback: bool,
}

/// Extracts write-target tables from a classified `MySQL` batch so the executor can verify
/// storage-engine transactional support before promising atomic rollback.
#[must_use]
pub fn extract_mysql_write_targets(
    target_database: &str,
    report: &SqlClassificationReport,
) -> MysqlBatchWriteTargets {
    let mut targets = Vec::new();
    for stmt in &report.statements {
        if stmt.category == SqlStatementCategory::ReadOnly {
            continue;
        }
        if stmt.category == SqlStatementCategory::ProcedureCall {
            return MysqlBatchWriteTargets::Unverifiable(
                "Stored procedure CALL statements may modify non-transactional tables or trigger implicit commits."
                    .into(),
            );
        }
        if stmt.category == SqlStatementCategory::UnparsedHighRisk {
            return MysqlBatchWriteTargets::Unverifiable(
                "Unparsed or administrative MySQL statements cannot be verified for transactional rollback."
                    .into(),
            );
        }
        let Ok(parsed) = Parser::parse_sql(&MySqlDialect {}, &stmt.sql) else {
            return MysqlBatchWriteTargets::Unverifiable(
                "One or more MySQL statements could not be parsed to verify target storage engines."
                    .into(),
            );
        };
        let [ast] = parsed.as_slice() else {
            return MysqlBatchWriteTargets::Unverifiable(
                "Statement did not parse into a single AST node for target engine verification."
                    .into(),
            );
        };
        if let Err(reason) =
            collect_mysql_write_targets_from_ast(target_database, ast, &mut targets)
        {
            return MysqlBatchWriteTargets::Unverifiable(reason);
        }
    }

    let mut deduped: Vec<MysqlWriteTargetTable> = Vec::with_capacity(targets.len());
    for target in targets {
        if !deduped.iter().any(|existing| {
            existing.schema.eq_ignore_ascii_case(&target.schema)
                && existing.table.eq_ignore_ascii_case(&target.table)
        }) {
            deduped.push(target);
        }
    }
    MysqlBatchWriteTargets::Resolved(deduped)
}

fn resolve_mysql_object_name(
    target_database: &str,
    name: &ObjectName,
) -> Result<MysqlWriteTargetTable, String> {
    if name.0.iter().any(|part| part.as_ident().is_none()) {
        return Err("Write target uses a non-identifier object reference.".into());
    }
    match name.0.as_slice() {
        [table] => Ok(MysqlWriteTargetTable {
            schema: target_database.to_owned(),
            table: table
                .as_ident()
                .ok_or_else(|| "Write target table identifier is missing.".to_owned())?
                .value
                .clone(),
        }),
        [schema, table] => Ok(MysqlWriteTargetTable {
            schema: schema
                .as_ident()
                .ok_or_else(|| "Write target schema identifier is missing.".to_owned())?
                .value
                .clone(),
            table: table
                .as_ident()
                .ok_or_else(|| "Write target table identifier is missing.".to_owned())?
                .value
                .clone(),
        }),
        _ => Err("Write target uses an unsupported multi-part table qualifier.".into()),
    }
}

fn collect_table_factors_with_aliases(
    target_database: &str,
    table: &TableWithJoins,
    tables: &mut Vec<(Option<String>, MysqlWriteTargetTable)>,
) -> Result<(), String> {
    collect_single_table_factor(target_database, &table.relation, tables)?;
    for join in &table.joins {
        collect_single_table_factor(target_database, &join.relation, tables)?;
    }
    Ok(())
}

fn collect_single_table_factor(
    target_database: &str,
    factor: &TableFactor,
    tables: &mut Vec<(Option<String>, MysqlWriteTargetTable)>,
) -> Result<(), String> {
    match factor {
        TableFactor::Table { name, alias, .. } => {
            let resolved = resolve_mysql_object_name(target_database, name)?;
            let alias_name = alias.as_ref().map(|a| a.name.value.clone());
            tables.push((alias_name, resolved));
            Ok(())
        }
        TableFactor::NestedJoin {
            table_with_joins, ..
        } => collect_table_factors_with_aliases(target_database, table_with_joins, tables),
        // Derived subqueries in JOIN clauses cannot themselves be written to in MySQL.
        TableFactor::Derived { .. } => Ok(()),
        _ => Err(
            "Statement references a table source whose storage engine cannot be verified.".into(),
        ),
    }
}

fn collect_mysql_write_targets_from_ast(
    target_database: &str,
    statement: &Statement,
    out: &mut Vec<MysqlWriteTargetTable>,
) -> Result<(), String> {
    match statement {
        Statement::Insert(insert) => match &insert.table {
            TableObject::TableName(name) => {
                out.push(resolve_mysql_object_name(target_database, name)?);
                Ok(())
            }
            TableObject::TableFunction(_) | TableObject::TableQuery(_) => Err(
                "INSERT target is not a direct base table and cannot be verified for rollback."
                    .into(),
            ),
        },
        Statement::Update(update) => {
            let mut from_tables = Vec::new();
            collect_table_factors_with_aliases(target_database, &update.table, &mut from_tables)?;
            if from_tables.is_empty() {
                return Err("Could not resolve UPDATE target table for engine verification.".into());
            }
            for (_, target) in from_tables {
                out.push(target);
            }
            Ok(())
        }
        Statement::Delete(delete) => {
            let mut from_tables = Vec::new();
            let from_list = match &delete.from {
                FromTable::WithFromKeyword(list) | FromTable::WithoutKeyword(list) => list,
            };
            for table in from_list {
                collect_table_factors_with_aliases(target_database, table, &mut from_tables)?;
            }
            if delete.tables.is_empty() {
                if from_tables.is_empty() {
                    return Err(
                        "Could not resolve DELETE target table for engine verification.".into(),
                    );
                }
                for (_, target) in from_tables {
                    out.push(target);
                }
                return Ok(());
            }

            let mut alias_map: HashMap<String, MysqlWriteTargetTable> = HashMap::new();
            for (alias, target) in &from_tables {
                if let Some(alias_name) = alias {
                    alias_map.insert(alias_name.to_ascii_lowercase(), target.clone());
                }
                alias_map.insert(target.table.to_ascii_lowercase(), target.clone());
            }

            for target_ref in &delete.tables {
                if let [single] = target_ref.0.as_slice()
                    && let Some(ident) = single.as_ident()
                    && let Some(resolved) = alias_map.get(&ident.value.to_ascii_lowercase())
                {
                    out.push(resolved.clone());
                } else {
                    out.push(resolve_mysql_object_name(target_database, target_ref)?);
                }
            }
            Ok(())
        }
        Statement::Merge(merge) => {
            let mut tables = Vec::new();
            collect_single_table_factor(target_database, &merge.table, &mut tables)?;
            if tables.is_empty() {
                return Err("Could not resolve MERGE target table for engine verification.".into());
            }
            for (_, target) in tables {
                out.push(target);
            }
            Ok(())
        }
        Statement::Explain {
            analyze,
            statement: inner,
            options,
            ..
        } => {
            if has_explain_analyze(*analyze, options.as_deref()) {
                collect_mysql_write_targets_from_ast(target_database, inner, out)
            } else {
                Ok(())
            }
        }
        _ => Err(
            "Statement type cannot have its MySQL target storage engines verified for atomic rollback."
                .into(),
        ),
    }
}

/// Classifies how a single SQL statement affects explicit transaction state.
#[must_use]
pub fn classify_explicit_tx_effect(dialect: SqlDialectKind, sql: &str) -> ExplicitTxEffect {
    let tokens = match dialect {
        SqlDialectKind::PostgreSql => Tokenizer::new(&PostgreSqlDialect {}, sql).tokenize(),
        SqlDialectKind::MySql => Tokenizer::new(&MySqlDialect {}, sql).tokenize(),
    };
    let Ok(tokens) = tokens else {
        return classify_explicit_tx_effect_fallback(dialect, sql);
    };

    let significant: Vec<&Token> = tokens
        .iter()
        .filter(|tok| !matches!(tok, Token::Whitespace(_)))
        .collect();
    if significant.is_empty() {
        return ExplicitTxEffect::None;
    }

    let word_at = |idx: usize| -> Option<&str> {
        match significant.get(idx) {
            Some(Token::Word(w)) if w.quote_style.is_none() => Some(w.value.as_str()),
            _ => None,
        }
    };
    let has_and_chain = || -> bool {
        significant.windows(2).any(|pair| {
            matches!(pair[0], Token::Word(w) if w.quote_style.is_none() && w.value.eq_ignore_ascii_case("AND"))
                && matches!(pair[1], Token::Word(w) if w.quote_style.is_none() && w.value.eq_ignore_ascii_case("CHAIN"))
        })
    };

    let Some(first) = word_at(0) else {
        return ExplicitTxEffect::None;
    };

    if first.eq_ignore_ascii_case("BEGIN") {
        return ExplicitTxEffect::Begin;
    }
    if first.eq_ignore_ascii_case("START") {
        if word_at(1).is_some_and(|w| w.eq_ignore_ascii_case("TRANSACTION")) {
            return ExplicitTxEffect::Begin;
        }
        return ExplicitTxEffect::None;
    }
    if first.eq_ignore_ascii_case("SAVEPOINT") || first.eq_ignore_ascii_case("RELEASE") {
        return ExplicitTxEffect::ContinueOpen;
    }
    if first.eq_ignore_ascii_case("COMMIT") {
        return if has_and_chain() {
            ExplicitTxEffect::CommitAndChain
        } else {
            ExplicitTxEffect::Commit
        };
    }
    if first.eq_ignore_ascii_case("ROLLBACK") {
        let is_to_savepoint = significant.iter().skip(1).any(|tok| {
            matches!(tok, Token::Word(w) if w.quote_style.is_none() && w.value.eq_ignore_ascii_case("TO"))
        });
        if is_to_savepoint || has_and_chain() {
            return ExplicitTxEffect::ContinueOpen;
        }
        return ExplicitTxEffect::Rollback;
    }
    if dialect == SqlDialectKind::PostgreSql && first.eq_ignore_ascii_case("END") {
        return if has_and_chain() {
            ExplicitTxEffect::CommitAndChain
        } else {
            ExplicitTxEffect::Commit
        };
    }
    if dialect == SqlDialectKind::PostgreSql && first.eq_ignore_ascii_case("ABORT") {
        return if has_and_chain() {
            ExplicitTxEffect::ContinueOpen
        } else {
            ExplicitTxEffect::Rollback
        };
    }
    if first.eq_ignore_ascii_case("SET") {
        return detect_set_autocommit_effect(&significant);
    }

    ExplicitTxEffect::None
}

fn detect_set_autocommit_effect(significant: &[&Token]) -> ExplicitTxEffect {
    let mut i = 1usize;
    let mut effect = ExplicitTxEffect::None;
    while i < significant.len() {
        let is_autocommit_ident = match significant[i] {
            Token::Word(w) => {
                let raw = w.value.as_str();
                raw.eq_ignore_ascii_case("autocommit")
                    || raw.eq_ignore_ascii_case("@@autocommit")
                    || raw.eq_ignore_ascii_case("@@session.autocommit")
                    || raw.eq_ignore_ascii_case("@@local.autocommit")
            }
            _ => false,
        };
        if is_autocommit_ident {
            let mut next = i + 1;
            let has_assign_sep = matches!(
                significant.get(next),
                Some(Token::Eq | Token::Assignment)
            ) || matches!(
                significant.get(next),
                Some(Token::Word(w)) if w.quote_style.is_none() && w.value.eq_ignore_ascii_case("TO")
            );
            if has_assign_sep {
                next += 1;
            } else {
                i += 1;
                continue;
            }
            if let Some(val) = significant.get(next) {
                match val {
                    Token::Number(n, _) if n == "0" => {
                        return ExplicitTxEffect::DisableAutocommit;
                    }
                    Token::Word(w)
                        if w.value.eq_ignore_ascii_case("OFF")
                            || w.value.eq_ignore_ascii_case("FALSE") =>
                    {
                        return ExplicitTxEffect::DisableAutocommit;
                    }
                    Token::SingleQuotedString(s)
                        if s.eq_ignore_ascii_case("0")
                            || s.eq_ignore_ascii_case("OFF")
                            || s.eq_ignore_ascii_case("FALSE") =>
                    {
                        return ExplicitTxEffect::DisableAutocommit;
                    }
                    Token::Number(n, _) if n == "1" => {
                        effect = ExplicitTxEffect::EnableAutocommit;
                    }
                    Token::Word(w)
                        if w.value.eq_ignore_ascii_case("ON")
                            || w.value.eq_ignore_ascii_case("TRUE")
                            || w.value.eq_ignore_ascii_case("DEFAULT") =>
                    {
                        effect = ExplicitTxEffect::EnableAutocommit;
                    }
                    _ => {
                        // Unknown expression assigned to autocommit: fail closed as disabling autocommit.
                        return ExplicitTxEffect::DisableAutocommit;
                    }
                }
            }
        }
        i += 1;
    }
    effect
}

fn classify_explicit_tx_effect_fallback(dialect: SqlDialectKind, sql: &str) -> ExplicitTxEffect {
    let Some(first) = first_sql_keyword(dialect, sql) else {
        return ExplicitTxEffect::None;
    };
    if first.eq_ignore_ascii_case("BEGIN") || first.eq_ignore_ascii_case("START") {
        ExplicitTxEffect::Begin
    } else if first.eq_ignore_ascii_case("COMMIT") {
        ExplicitTxEffect::Commit
    } else if first.eq_ignore_ascii_case("ROLLBACK") {
        ExplicitTxEffect::Rollback
    } else if first.eq_ignore_ascii_case("SAVEPOINT") || first.eq_ignore_ascii_case("RELEASE") {
        ExplicitTxEffect::ContinueOpen
    } else if dialect == SqlDialectKind::PostgreSql && first.eq_ignore_ascii_case("END") {
        ExplicitTxEffect::Commit
    } else if dialect == SqlDialectKind::PostgreSql && first.eq_ignore_ascii_case("ABORT") {
        ExplicitTxEffect::Rollback
    } else {
        ExplicitTxEffect::None
    }
}

/// Statically analyzes explicit transaction control across a classified batch.
#[must_use]
pub fn analyze_explicit_transactions(
    dialect: SqlDialectKind,
    statements: &[ClassifiedSqlStatement],
) -> ExplicitTxBatchAnalysis {
    let mut has_explicit_tx_control = false;
    let mut disables_autocommit = false;
    let mut tx_open = false;
    let mut last_closed_by_rollback = false;
    let mut any_committed_write = false;
    let mut mutated_after_last_rollback = false;

    for stmt in statements {
        match classify_explicit_tx_effect(dialect, &stmt.sql) {
            ExplicitTxEffect::Begin | ExplicitTxEffect::ContinueOpen => {
                has_explicit_tx_control = true;
                tx_open = true;
                last_closed_by_rollback = false;
            }
            ExplicitTxEffect::DisableAutocommit => {
                has_explicit_tx_control = true;
                disables_autocommit = true;
            }
            ExplicitTxEffect::EnableAutocommit => {
                has_explicit_tx_control = true;
            }
            ExplicitTxEffect::CommitAndChain => {
                has_explicit_tx_control = true;
                any_committed_write = true;
                tx_open = true;
                last_closed_by_rollback = false;
            }
            ExplicitTxEffect::Commit => {
                has_explicit_tx_control = true;
                any_committed_write = true;
                tx_open = false;
                last_closed_by_rollback = false;
            }
            ExplicitTxEffect::Rollback => {
                has_explicit_tx_control = true;
                tx_open = false;
                last_closed_by_rollback = true;
                mutated_after_last_rollback = false;
            }
            ExplicitTxEffect::None => {
                if dialect == SqlDialectKind::MySql && stmt.is_implicit_commit_ddl {
                    if tx_open {
                        tx_open = false;
                    }
                    any_committed_write = true;
                    last_closed_by_rollback = false;
                    mutated_after_last_rollback = true;
                } else if !tx_open && stmt.category != SqlStatementCategory::ReadOnly {
                    any_committed_write = true;
                    mutated_after_last_rollback = true;
                }
            }
        }
    }

    let ended_with_explicit_rollback = has_explicit_tx_control
        && !tx_open
        && last_closed_by_rollback
        && !mutated_after_last_rollback
        && !any_committed_write;

    ExplicitTxBatchAnalysis {
        has_explicit_tx_control,
        disables_autocommit,
        leaves_transaction_open: tx_open,
        ended_with_explicit_rollback,
    }
}

pub(crate) fn is_explicit_transaction_control(dialect: SqlDialectKind, sql: &str) -> bool {
    classify_explicit_tx_effect(dialect, sql) != ExplicitTxEffect::None
}

/// Detects `PostgreSQL` statements that cannot run inside a transaction block
/// (`CREATE/DROP DATABASE`, `VACUUM`, `CREATE/DROP INDEX CONCURRENTLY`).
fn is_pg_non_transactional_statement(sql: &str) -> bool {
    if let Ok(stmts) = Parser::parse_sql(&PostgreSqlDialect {}, sql)
        && stmts.iter().any(|stmt| {
            matches!(
                stmt,
                Statement::CreateDatabase { .. }
                    | Statement::Drop {
                        object_type: ObjectType::Database,
                        ..
                    }
            ) || matches!(stmt, Statement::CreateIndex(idx) if idx.concurrently)
        })
    {
        return true;
    }

    let bytes = sql.as_bytes();
    let mut words = Vec::with_capacity(4);
    let mut pos = 0usize;
    while words.len() < 4 {
        let start = skip_ws_and_comments(SqlDialectKind::PostgreSql, bytes, pos);
        if start >= bytes.len() || !is_ident_start(bytes[start]) {
            break;
        }
        let mut end = start + 1;
        while end < bytes.len() && is_ident_continue(bytes[end]) {
            end += 1;
        }
        words.push(&sql[start..end]);
        pos = end;
    }

    matches!(
        words.as_slice(),
        [w0, ..] if w0.eq_ignore_ascii_case("VACUUM")
    ) || matches!(
        words.as_slice(),
        [w0, w1, ..]
            if (w0.eq_ignore_ascii_case("CREATE") || w0.eq_ignore_ascii_case("DROP"))
                && w1.eq_ignore_ascii_case("DATABASE")
    ) || matches!(
        words.as_slice(),
        [w0, w1, w2, ..]
            if (w0.eq_ignore_ascii_case("CREATE") || w0.eq_ignore_ascii_case("DROP"))
                && w1.eq_ignore_ascii_case("INDEX")
                && w2.eq_ignore_ascii_case("CONCURRENTLY")
    ) || matches!(
        words.as_slice(),
        [w0, w1, w2, w3]
            if w0.eq_ignore_ascii_case("CREATE")
                && w1.eq_ignore_ascii_case("UNIQUE")
                && w2.eq_ignore_ascii_case("INDEX")
                && w3.eq_ignore_ascii_case("CONCURRENTLY")
    )
}

fn first_sql_keyword(dialect: SqlDialectKind, sql: &str) -> Option<&str> {
    let bytes = sql.as_bytes();
    let i = skip_ws_and_comments(dialect, bytes, 0);
    if i >= bytes.len() || !is_ident_start(bytes[i]) {
        return None;
    }
    let start = i;
    let mut end = i + 1;
    while end < bytes.len() && is_ident_continue(bytes[end]) {
        end += 1;
    }
    Some(&sql[start..end])
}

fn has_non_comment_sql(dialect: SqlDialectKind, fragment: &str) -> bool {
    let bytes = fragment.as_bytes();
    skip_ws_and_comments(dialect, bytes, 0) < bytes.len()
}

fn skip_ws_and_comments(dialect: SqlDialectKind, bytes: &[u8], mut i: usize) -> usize {
    let len = bytes.len();
    while i < len {
        if bytes[i].is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if bytes[i] == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            let is_comment = match dialect {
                SqlDialectKind::PostgreSql => true,
                SqlDialectKind::MySql => {
                    i + 2 >= len
                        || bytes[i + 2].is_ascii_whitespace()
                        || bytes[i + 2].is_ascii_control()
                        || bytes[i + 2] == b'-'
                }
            };
            if is_comment {
                i += 2;
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
        }
        if dialect == SqlDialectKind::MySql && bytes[i] == b'#' {
            i += 1;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            let mut depth = 1usize;
            while i < len && depth > 0 {
                if dialect == SqlDialectKind::PostgreSql
                    && bytes[i] == b'/'
                    && i + 1 < len
                    && bytes[i + 1] == b'*'
                {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        break;
    }
    i
}

fn skip_quoted(bytes: &[u8], start: usize, quote: u8, backslash_escape: bool) -> usize {
    let len = bytes.len();
    let mut i = start + 1;
    while i < len {
        let ch = bytes[i];
        if backslash_escape && ch == b'\\' {
            i = (i + 2).min(len);
            continue;
        }
        if ch == quote {
            if i + 1 < len && bytes[i + 1] == quote {
                i += 2;
                continue;
            }
            return i + 1;
        }
        i += 1;
    }
    len
}

fn match_dollar_quote_tag(bytes: &[u8], start: usize) -> Option<usize> {
    let len = bytes.len();
    if start + 1 >= len || bytes[start] != b'$' {
        return None;
    }
    if bytes[start + 1] == b'$' {
        return Some(start + 1);
    }
    if !is_ident_start(bytes[start + 1]) {
        return None;
    }
    let mut j = start + 2;
    while j < len && is_ident_continue(bytes[j]) {
        j += 1;
    }
    if j < len && bytes[j] == b'$' {
        Some(j)
    } else {
        None
    }
}

fn peek_next_mysql_word(sql: &str, pos: usize) -> Option<(&str, usize)> {
    let bytes = sql.as_bytes();
    let start = skip_ws_and_comments(SqlDialectKind::MySql, bytes, pos);
    if start >= bytes.len() || !is_ident_start(bytes[start]) {
        return None;
    }
    let mut end = start + 1;
    while end < bytes.len() && is_ident_continue(bytes[end]) {
        end += 1;
    }
    Some((&sql[start..end], end))
}

fn next_mysql_token_is_tx_terminator(sql: &str, pos: usize) -> bool {
    let bytes = sql.as_bytes();
    let next = skip_ws_and_comments(SqlDialectKind::MySql, bytes, pos);
    if next >= bytes.len() || bytes[next] == b';' {
        return true;
    }
    if let Some((word, _)) = peek_next_mysql_word(sql, pos) {
        return word.eq_ignore_ascii_case("WORK") || word.eq_ignore_ascii_case("TRANSACTION");
    }
    false
}

const fn is_ident_start(ch: u8) -> bool {
    ch.is_ascii_alphabetic() || ch == b'_'
}

const fn is_ident_continue(ch: u8) -> bool {
    ch.is_ascii_alphanumeric() || ch == b'_'
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn risk_level_ordering_is_safe_lt_medium_lt_high() {
        assert!(SqlRiskLevel::Safe < SqlRiskLevel::Medium);
        assert!(SqlRiskLevel::Medium < SqlRiskLevel::High);
        assert!(SqlRiskLevel::Safe < SqlRiskLevel::High);
    }

    #[test]
    fn splits_mysql_compound_begin_end_and_transaction_begin_correctly() {
        let script = r"
            -- leading comment
            CREATE EVENT nightly_cleanup
            ON SCHEDULE EVERY 1 DAY
            DO BEGIN
                DELETE FROM audit_logs WHERE created_at < NOW() - INTERVAL 30 DAY;
                INSERT INTO cleanup_runs(ran_at) VALUES (NOW());
            END;
            SELECT COUNT(*) FROM cleanup_runs;
            # trailing comment only
        ";
        let parts = split_sql_statements(SqlDialectKind::MySql, script);
        assert_eq!(parts.len(), 2);
        assert!(parts[0].contains("CREATE EVENT nightly_cleanup"));
        assert!(parts[0].contains("DELETE FROM audit_logs"));
        assert!(parts[0].contains("INSERT INTO cleanup_runs"));
        assert!(parts[0].ends_with("END"));
        assert_eq!(parts[1], "SELECT COUNT(*) FROM cleanup_runs");

        // Standalone transaction BEGIN; ...; COMMIT; MUST still split!
        let tx = "BEGIN; UPDATE users SET active = 1 WHERE id = 1; COMMIT;";
        let tx_parts = split_sql_statements(SqlDialectKind::MySql, tx);
        assert_eq!(
            tx_parts,
            vec![
                "BEGIN",
                "UPDATE users SET active = 1 WHERE id = 1",
                "COMMIT"
            ]
        );
    }

    #[test]
    fn splits_mysql_nested_control_flow_inside_procedure() {
        let proc_sql = r"
            CREATE PROCEDURE p_test()
            BEGIN
                IF 1 = 1 THEN
                    SELECT CASE WHEN 1 = 1 THEN 'a;b' ELSE 'c' END;
                END IF;
                BEGIN
                    UPDATE t SET v = 'x;y' WHERE id = 1;
                END;
            END;
            SELECT 42;
        ";
        let parts = split_sql_statements(SqlDialectKind::MySql, proc_sql);
        assert_eq!(parts.len(), 2);
        assert!(parts[0].starts_with("CREATE PROCEDURE p_test()"));
        assert!(parts[0].ends_with("END"));
        assert_eq!(parts[1], "SELECT 42");

        let fn_with_characteristics = r"
            CREATE DEFINER = CURRENT_USER() FUNCTION calc_tax(a DECIMAL(10, 2))
            RETURNS DECIMAL(10, 2)
            DETERMINISTIC
            READS SQL DATA
            COMMENT 'Tax helper'
            BEGIN
                DECLARE r DECIMAL(10, 2);
                SET r = a * 0.10;
                RETURN r;
            END;
            DROP TABLE users;
        ";
        let fn_parts = split_sql_statements(SqlDialectKind::MySql, fn_with_characteristics);
        assert_eq!(fn_parts.len(), 2);
        assert!(fn_parts[0].ends_with("END"));
        assert_eq!(fn_parts[1], "DROP TABLE users");
    }

    #[test]
    fn splits_postgres_dollar_quotes_and_nested_block_comments() {
        let pg_sql = r"
            /* outer /* nested ; comment */ still comment */
            CREATE FUNCTION add_one(x int) RETURNS int AS $fn$
            BEGIN
                RETURN x + 1;
            END;
            $fn$ LANGUAGE plpgsql;
            SELECT $$hello;world$$, E'escaped\';quote';
        ";
        let parts = split_sql_statements(SqlDialectKind::PostgreSql, pg_sql);
        assert_eq!(parts.len(), 2);
        assert!(parts[0].contains("RETURN x + 1;"));
        assert!(parts[1].contains("$$hello;world$$"));
    }

    #[test]
    fn rejects_empty_oversized_and_nul_sql() {
        assert!(classify_sql(SqlDialectKind::MySql, "app", false, "   -- only comment").is_err());
        assert!(classify_sql(SqlDialectKind::PostgreSql, "app", false, "SELECT 1\0").is_err());
        let oversized = "a".repeat(MAX_WRITE_SQL_BYTES + 1);
        assert!(classify_sql(SqlDialectKind::PostgreSql, "app", false, &oversized).is_err());
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn mysql_statement_classification_matrix() {
        let safe_cases = [
            "SELECT * FROM users WHERE id = 1",
            "WITH cte AS (SELECT 1 AS id) SELECT id FROM cte",
            "SHOW TABLES",
            "SHOW CREATE TABLE users",
            "SHOW VARIABLES LIKE 'time_zone'",
            "DESCRIBE users",
            "DESC users",
            "EXPLAIN SELECT * FROM users WHERE id = 1",
        ];
        for sql in safe_cases {
            let report = classify_sql(SqlDialectKind::MySql, "orders", true, sql).unwrap();
            assert_eq!(report.highest_risk, SqlRiskLevel::Safe, "mysql safe: {sql}");
            assert_eq!(
                report.statements[0].category,
                SqlStatementCategory::ReadOnly,
                "mysql category: {sql}"
            );
            assert!(!report.contains_ddl);
            assert!(!report.contains_mysql_implicit_commit_ddl);
            assert!(report.can_rollback_batch);
            assert!(!report.requires_target_confirmation);
            assert_eq!(report.confirmation_target, None);
        }

        let medium_dml_cases = [
            (
                "UPDATE users SET active = 0 WHERE id = 42",
                SqlStatementCategory::DmlWithWhere,
            ),
            (
                "UPDATE orders.users SET active = 0 WHERE id = 42",
                SqlStatementCategory::DmlWithWhere,
            ),
            (
                "DELETE FROM users WHERE id = 42",
                SqlStatementCategory::DmlWithWhere,
            ),
            (
                "INSERT INTO users (id, name) VALUES (1, 'Ada')",
                SqlStatementCategory::InsertOrReplace,
            ),
            (
                "REPLACE INTO users (id, name) VALUES (1, 'Ada')",
                SqlStatementCategory::InsertOrReplace,
            ),
            (
                "CALL rebuild_stats(2026)",
                SqlStatementCategory::ProcedureCall,
            ),
        ];
        for (sql, expected_cat) in medium_dml_cases {
            let report = classify_sql(SqlDialectKind::MySql, "orders", true, sql).unwrap();
            assert_eq!(
                report.highest_risk,
                SqlRiskLevel::Medium,
                "mysql medium: {sql}"
            );
            assert_eq!(report.statements[0].category, expected_cat, "cat: {sql}");
            assert!(!report.contains_ddl);
            assert!(!report.contains_mysql_implicit_commit_ddl);
            assert!(report.can_rollback_batch);
            assert!(!report.requires_target_confirmation);
        }

        let medium_schema_cases = [
            "CREATE TABLE items (id INT PRIMARY KEY)",
            "CREATE TABLE orders.items (id INT PRIMARY KEY)",
            "ALTER TABLE users ADD COLUMN nickname VARCHAR(64)",
            "CREATE INDEX idx_users_name ON users (name)",
            "CREATE VIEW active_users AS SELECT id FROM users WHERE active = 1",
            "RENAME TABLE orders.old_t TO orders.new_t",
        ];
        for sql in medium_schema_cases {
            let report = classify_sql(SqlDialectKind::MySql, "orders", false, sql).unwrap();
            assert_eq!(
                report.highest_risk,
                SqlRiskLevel::Medium,
                "mysql ddl: {sql}"
            );
            assert_eq!(report.statements[0].category, SqlStatementCategory::Ddl);
            assert!(report.contains_ddl);
            assert!(report.contains_mysql_implicit_commit_ddl);
            assert!(!report.can_rollback_batch);
            assert!(report.statements[0].is_implicit_commit_ddl);
        }

        let high_cases = [
            (
                "UPDATE users SET active = 0",
                SqlStatementCategory::DmlWithoutWhere,
                false,
            ),
            (
                "DELETE FROM users",
                SqlStatementCategory::DmlWithoutWhere,
                false,
            ),
            (
                "DROP TABLE users",
                SqlStatementCategory::DropOrTruncate,
                true,
            ),
            (
                "TRUNCATE TABLE users",
                SqlStatementCategory::DropOrTruncate,
                true,
            ),
            (
                "UPDATE other_db.users SET active = 0 WHERE id = 1",
                SqlStatementCategory::CrossDatabaseWrite,
                false,
            ),
            (
                "DELETE FROM other_db.users WHERE id = 1",
                SqlStatementCategory::CrossDatabaseWrite,
                false,
            ),
            (
                "INSERT INTO other_db.users (id) VALUES (1)",
                SqlStatementCategory::CrossDatabaseWrite,
                false,
            ),
            (
                "CREATE TABLE other_db.t (id INT)",
                SqlStatementCategory::CrossDatabaseWrite,
                true,
            ),
            (
                "ALTER TABLE other_db.users ADD COLUMN x INT",
                SqlStatementCategory::CrossDatabaseWrite,
                true,
            ),
            (
                "RENAME TABLE orders.a TO other_db.a",
                SqlStatementCategory::CrossDatabaseWrite,
                true,
            ),
            (
                "GRANT ALL PRIVILEGES ON *.* TO 'u'@'%'",
                SqlStatementCategory::UnparsedHighRisk,
                false,
            ),
            (
                "SET GLOBAL max_connections = 500",
                SqlStatementCategory::UnparsedHighRisk,
                false,
            ),
            (
                "SELECT /*!50000 1 */",
                SqlStatementCategory::UnparsedHighRisk,
                false,
            ),
            (
                "SELECT /*+ MAX_EXECUTION_TIME(0) */ 1",
                SqlStatementCategory::UnparsedHighRisk,
                false,
            ),
            (
                "EXPLAIN ANALYZE DELETE FROM users",
                SqlStatementCategory::DmlWithoutWhere,
                false,
            ),
        ];
        for (sql, expected_cat, expected_ddl) in high_cases {
            let report = classify_sql(SqlDialectKind::MySql, "orders", true, sql).unwrap();
            assert_eq!(report.highest_risk, SqlRiskLevel::High, "mysql high: {sql}");
            assert_eq!(report.statements[0].category, expected_cat, "cat: {sql}");
            assert_eq!(report.contains_ddl, expected_ddl, "ddl: {sql}");
            assert_eq!(
                report.contains_mysql_implicit_commit_ddl, expected_ddl,
                "implicit commit: {sql}"
            );
            assert_eq!(
                report.can_rollback_batch,
                !expected_ddl && expected_cat != SqlStatementCategory::UnparsedHighRisk,
                "rollback honesty: {sql}"
            );
            assert!(report.requires_target_confirmation);
            assert_eq!(report.confirmation_target.as_deref(), Some("orders"));
        }
    }

    #[test]
    fn mysql_unparsed_complex_event_fails_closed_to_high_and_marks_implicit_commit_ddl() {
        let event_sql = r"
            CREATE EVENT nightly_cleanup
            ON SCHEDULE EVERY 1 DAY STARTS '2026-01-01 02:00:00'
            ON COMPLETION PRESERVE
            ENABLE
            DO BEGIN
                DELETE FROM logs WHERE created_at < NOW() - INTERVAL 30 DAY;
                INSERT INTO cleanup_audit VALUES (NOW());
            END
        ";
        let report = classify_sql(SqlDialectKind::MySql, "orders", true, event_sql).unwrap();
        assert_eq!(report.statement_count, 1);
        assert_eq!(report.highest_risk, SqlRiskLevel::High);
        assert_eq!(
            report.statements[0].category,
            SqlStatementCategory::UnparsedHighRisk
        );
        assert!(report.statements[0].is_ddl);
        assert!(report.statements[0].is_implicit_commit_ddl);
        assert!(report.contains_ddl);
        assert!(report.contains_mysql_implicit_commit_ddl);
        assert!(!report.can_rollback_batch);
        assert!(report.requires_target_confirmation);
        assert_eq!(report.confirmation_target.as_deref(), Some("orders"));
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn postgres_statement_classification_matrix() {
        let safe_cases = [
            "SELECT * FROM public.users WHERE id = 1",
            "WITH cte AS (SELECT 1 AS id) SELECT id FROM cte",
            "SHOW timezone",
            "EXPLAIN SELECT * FROM public.users",
        ];
        for sql in safe_cases {
            let report = classify_sql(SqlDialectKind::PostgreSql, "app", true, sql).unwrap();
            assert_eq!(report.highest_risk, SqlRiskLevel::Safe, "pg safe: {sql}");
            assert_eq!(
                report.statements[0].category,
                SqlStatementCategory::ReadOnly
            );
        }

        // PostgreSQL 2-part schema.table is SAME database (NOT cross-db!).
        let medium_cases = [
            (
                "UPDATE analytics.events SET seen = true WHERE id = 1 RETURNING id",
                SqlStatementCategory::DmlWithWhere,
                false,
            ),
            (
                "DELETE FROM public.sessions WHERE expired_at < NOW()",
                SqlStatementCategory::DmlWithWhere,
                false,
            ),
            (
                "INSERT INTO public.users (name) VALUES ('Ada') RETURNING id",
                SqlStatementCategory::InsertOrReplace,
                false,
            ),
            (
                "CREATE TABLE analytics.metrics (id BIGSERIAL PRIMARY KEY)",
                SqlStatementCategory::Ddl,
                true,
            ),
            (
                "ALTER TABLE public.users ADD COLUMN bio TEXT",
                SqlStatementCategory::Ddl,
                true,
            ),
            (
                "CREATE TYPE public.order_status AS ENUM ('open', 'closed')",
                SqlStatementCategory::Ddl,
                true,
            ),
            (
                "CREATE SEQUENCE public.invoice_seq START 100",
                SqlStatementCategory::Ddl,
                true,
            ),
            (
                "CALL public.refresh_metrics()",
                SqlStatementCategory::ProcedureCall,
                false,
            ),
        ];
        for (sql, expected_cat, expected_ddl) in medium_cases {
            let report = classify_sql(SqlDialectKind::PostgreSql, "app", true, sql).unwrap();
            assert_eq!(
                report.highest_risk,
                SqlRiskLevel::Medium,
                "pg medium: {sql}"
            );
            assert_eq!(report.statements[0].category, expected_cat, "cat: {sql}");
            assert_eq!(report.contains_ddl, expected_ddl, "ddl: {sql}");
            // PostgreSQL DDL is transactional — never MySQL implicit-commit!
            assert!(!report.contains_mysql_implicit_commit_ddl);
            assert!(report.can_rollback_batch);
            assert!(!report.requires_target_confirmation);
        }

        let high_cases = [
            (
                "UPDATE public.users SET active = false",
                SqlStatementCategory::DmlWithoutWhere,
                false,
            ),
            (
                "DELETE FROM public.users",
                SqlStatementCategory::DmlWithoutWhere,
                false,
            ),
            (
                "WITH d AS (DELETE FROM public.users RETURNING id) SELECT * FROM d",
                SqlStatementCategory::DmlWithoutWhere,
                false,
            ),
            (
                "DROP TABLE public.users",
                SqlStatementCategory::DropOrTruncate,
                true,
            ),
            (
                "TRUNCATE public.users RESTART IDENTITY",
                SqlStatementCategory::DropOrTruncate,
                true,
            ),
            (
                "UPDATE other_db.public.users SET active = false WHERE id = 1",
                SqlStatementCategory::CrossDatabaseWrite,
                false,
            ),
            (
                "CREATE TABLE other_db.public.t (id INT)",
                SqlStatementCategory::CrossDatabaseWrite,
                true,
            ),
            (
                "COPY public.users TO STDOUT",
                SqlStatementCategory::UnparsedHighRisk,
                false,
            ),
            (
                "GRANT ALL ON TABLE public.users TO PUBLIC",
                SqlStatementCategory::UnparsedHighRisk,
                false,
            ),
            (
                "EXPLAIN (ANALYZE) DELETE FROM public.users",
                SqlStatementCategory::DmlWithoutWhere,
                false,
            ),
        ];
        for (sql, expected_cat, expected_ddl) in high_cases {
            let report = classify_sql(SqlDialectKind::PostgreSql, "app", true, sql).unwrap();
            assert_eq!(report.highest_risk, SqlRiskLevel::High, "pg high: {sql}");
            assert_eq!(report.statements[0].category, expected_cat, "cat: {sql}");
            assert_eq!(report.contains_ddl, expected_ddl, "ddl: {sql}");
            assert!(!report.contains_mysql_implicit_commit_ddl);
            assert!(report.can_rollback_batch);
            assert!(report.requires_target_confirmation);
            assert_eq!(report.confirmation_target.as_deref(), Some("app"));
        }
    }

    #[test]
    fn non_production_high_risk_does_not_require_target_confirmation() {
        let report = classify_sql(
            SqlDialectKind::PostgreSql,
            "dev_db",
            false,
            "DROP TABLE tmp",
        )
        .unwrap();
        assert_eq!(report.highest_risk, SqlRiskLevel::High);
        assert!(!report.requires_target_confirmation);
        assert_eq!(report.confirmation_target, None);
    }

    #[test]
    fn mixed_batch_reports_highest_risk_and_implicit_commit_honestly() {
        let batch = r"
            INSERT INTO users (id, name) VALUES (1, 'Ada');
            ALTER TABLE users ADD COLUMN role VARCHAR(32);
            DELETE FROM temp_cache;
        ";
        let mysql_report = classify_sql(SqlDialectKind::MySql, "orders", true, batch).unwrap();
        assert_eq!(mysql_report.statement_count, 3);
        assert_eq!(mysql_report.highest_risk, SqlRiskLevel::High);
        assert!(mysql_report.contains_ddl);
        assert!(mysql_report.contains_mysql_implicit_commit_ddl);
        assert!(!mysql_report.can_rollback_batch);
        assert!(mysql_report.requires_target_confirmation);

        let pg_report = classify_sql(SqlDialectKind::PostgreSql, "orders", true, batch).unwrap();
        assert_eq!(pg_report.statement_count, 3);
        assert_eq!(pg_report.highest_risk, SqlRiskLevel::High);
        assert!(pg_report.contains_ddl);
        assert!(!pg_report.contains_mysql_implicit_commit_ddl);
        assert!(pg_report.can_rollback_batch);
    }

    #[test]
    fn cte_body_and_insert_source_mutations_cannot_bypass_high_risk_grading() {
        // (a) Medium CTE followed by High outer DELETE without WHERE in `query.body`
        let report_a = classify_sql(
            SqlDialectKind::PostgreSql,
            "app",
            true,
            "WITH d AS (DELETE FROM public.users WHERE id = 1 RETURNING id) DELETE FROM public.orders",
        )
        .unwrap();
        assert_eq!(report_a.highest_risk, SqlRiskLevel::High);
        assert_eq!(
            report_a.statements[0].category,
            SqlStatementCategory::DmlWithoutWhere
        );
        assert!(report_a.requires_target_confirmation);
        assert_eq!(report_a.confirmation_target.as_deref(), Some("app"));

        // (b) Medium CTE followed by Cross-DB UPDATE in `query.body`
        let report_b = classify_sql(
            SqlDialectKind::PostgreSql,
            "app",
            true,
            "WITH d AS (INSERT INTO public.tmp VALUES (1)) UPDATE other_db.public.users SET active = false WHERE id = 1",
        )
        .unwrap();
        assert_eq!(report_b.highest_risk, SqlRiskLevel::High);
        assert_eq!(
            report_b.statements[0].category,
            SqlStatementCategory::CrossDatabaseWrite
        );
        assert!(report_b.requires_target_confirmation);

        // (c) INSERT wrapping a mutating CTE without WHERE in `insert.source`
        let report_c = classify_sql(
            SqlDialectKind::PostgreSql,
            "app",
            true,
            "INSERT INTO public.audit_log WITH d AS (DELETE FROM public.users RETURNING id) SELECT id FROM d",
        )
        .unwrap();
        assert_eq!(report_c.highest_risk, SqlRiskLevel::High);
        assert_eq!(
            report_c.statements[0].category,
            SqlStatementCategory::DmlWithoutWhere
        );
        assert!(report_c.requires_target_confirmation);
    }

    #[test]
    fn batch_rollback_flag_fails_closed_for_explicit_tx_and_mysql_unparsed_admin() {
        let explicit_tx = "BEGIN; UPDATE users SET active = 1 WHERE id = 1; COMMIT;";
        let pg_tx = classify_sql(SqlDialectKind::PostgreSql, "app", false, explicit_tx).unwrap();
        assert!(!pg_tx.can_rollback_batch);
        let mysql_tx = classify_sql(SqlDialectKind::MySql, "app", false, explicit_tx).unwrap();
        assert!(!mysql_tx.can_rollback_batch);

        for mysql_non_rollback in [
            "GRANT SELECT ON app.* TO 'ro'@'%'",
            "LOCK TABLES users WRITE",
            "FLUSH PRIVILEGES",
            "UPDATE users SET active = 1 WHERE id = 1; GRANT SELECT ON app.* TO 'ro'@'%'",
        ] {
            let report =
                classify_sql(SqlDialectKind::MySql, "app", false, mysql_non_rollback).unwrap();
            assert!(
                !report.can_rollback_batch,
                "MySQL batch with admin/unparsed SQL must not promise rollback: {mysql_non_rollback}"
            );
        }
    }

    #[test]
    fn explain_analyze_and_analyse_select_escalate_to_medium() {
        for (dialect, sql) in [
            (SqlDialectKind::PostgreSql, "EXPLAIN ANALYZE SELECT 1"),
            (SqlDialectKind::PostgreSql, "EXPLAIN (ANALYZE) SELECT 1"),
            (SqlDialectKind::PostgreSql, "EXPLAIN (ANALYSE) SELECT 1"),
            (
                SqlDialectKind::PostgreSql,
                "EXPLAIN (ANALYSE TRUE, BUFFERS) SELECT * FROM public.users",
            ),
            (SqlDialectKind::MySql, "EXPLAIN ANALYZE SELECT 1"),
        ] {
            let report = classify_sql(dialect, "app", true, sql).unwrap();
            assert_eq!(report.highest_risk, SqlRiskLevel::Medium, "sql: {sql}");
            assert_eq!(
                report.statements[0].reason_code,
                SqlRiskReasonCode::ExplainAnalyze,
                "reason_code for {sql}"
            );
        }

        // Unparenthesized British spelling `EXPLAIN ANALYSE SELECT 1` is not parsed by sqlparser
        // and therefore fails closed to High (UnparsedHighRisk), never Safe.
        let unparenthesized = classify_sql(
            SqlDialectKind::PostgreSql,
            "app",
            true,
            "EXPLAIN ANALYSE SELECT 1",
        )
        .unwrap();
        assert_eq!(unparenthesized.highest_risk, SqlRiskLevel::High);
        assert_eq!(
            unparenthesized.statements[0].reason_code,
            SqlRiskReasonCode::UnparsedHighRisk
        );
    }

    #[test]
    fn merge_with_delete_escalates_to_high_with_merge_with_delete_reason_code() {
        let merge_delete = r"
            MERGE INTO public.target t
            USING public.source s ON t.id = s.id
            WHEN MATCHED AND s.deleted THEN DELETE
            WHEN MATCHED THEN UPDATE SET name = s.name
        ";
        let report = classify_sql(SqlDialectKind::PostgreSql, "app", true, merge_delete).unwrap();
        assert_eq!(report.highest_risk, SqlRiskLevel::High);
        assert_eq!(
            report.statements[0].reason_code,
            SqlRiskReasonCode::MergeWithDelete
        );
        assert!(report.requires_target_confirmation);
        assert_eq!(report.confirmation_target.as_deref(), Some("app"));

        let merge_upsert = r"
            MERGE INTO public.target t
            USING public.source s ON t.id = s.id
            WHEN MATCHED THEN UPDATE SET name = s.name
            WHEN NOT MATCHED THEN INSERT (id, name) VALUES (s.id, s.name)
        ";
        let upsert_report =
            classify_sql(SqlDialectKind::PostgreSql, "app", true, merge_upsert).unwrap();
        assert_eq!(upsert_report.highest_risk, SqlRiskLevel::Medium);
        assert_eq!(
            upsert_report.statements[0].reason_code,
            SqlRiskReasonCode::InsertOrReplace
        );
    }

    #[test]
    fn unquoted_mysql_begin_identifier_does_not_swallow_following_statement() {
        let sql = "SELECT begin FROM schedules; DROP TABLE users;";
        let parts = split_sql_statements(SqlDialectKind::MySql, sql);
        assert_eq!(
            parts,
            vec!["SELECT begin FROM schedules", "DROP TABLE users"]
        );

        let report = classify_sql(SqlDialectKind::MySql, "app", true, sql).unwrap();
        assert_eq!(report.statement_count, 2);
        assert_eq!(report.statements[0].risk_level, SqlRiskLevel::Safe);
        assert_eq!(report.statements[1].risk_level, SqlRiskLevel::High);
        assert_eq!(
            report.statements[1].category,
            SqlStatementCategory::DropOrTruncate
        );
        assert_eq!(
            report.statements[1].reason_code,
            SqlRiskReasonCode::DropOrTruncate
        );
        assert!(report.contains_ddl);
        assert!(report.contains_mysql_implicit_commit_ddl);
        assert!(!report.can_rollback_batch);
    }

    #[test]
    fn postgres_abort_and_non_transactional_statements_disable_batch_rollback() {
        let abort_report = classify_sql(
            SqlDialectKind::PostgreSql,
            "app",
            false,
            "INSERT INTO t VALUES (1); ABORT;",
        )
        .unwrap();
        assert!(abort_report.contains_explicit_transaction_control(SqlDialectKind::PostgreSql));
        assert!(!abort_report.can_rollback_batch);

        for non_tx_sql in [
            "CREATE DATABASE analytics_copy",
            "DROP DATABASE analytics_copy",
            "VACUUM",
            "VACUUM FULL ANALYZE public.users",
            "CREATE INDEX CONCURRENTLY idx_users_email ON public.users (email)",
            "CREATE UNIQUE INDEX CONCURRENTLY idx_users_slug ON public.users (slug)",
            "DROP INDEX CONCURRENTLY public.idx_users_email",
        ] {
            let report =
                classify_sql(SqlDialectKind::PostgreSql, "app", false, non_tx_sql).unwrap();
            assert!(
                !report.can_rollback_batch,
                "PG non-transactional SQL must set can_rollback_batch = false: {non_tx_sql}"
            );
        }
    }

    #[test]
    fn reason_code_serializes_as_camel_case() {
        let pairs = [
            (SqlRiskReasonCode::ReadOnly, "readOnly"),
            (SqlRiskReasonCode::DmlWithWhere, "dmlWithWhere"),
            (SqlRiskReasonCode::DmlWithoutWhere, "dmlWithoutWhere"),
            (SqlRiskReasonCode::InsertOrReplace, "insertOrReplace"),
            (SqlRiskReasonCode::MergeWithDelete, "mergeWithDelete"),
            (SqlRiskReasonCode::Ddl, "ddl"),
            (SqlRiskReasonCode::DropOrTruncate, "dropOrTruncate"),
            (SqlRiskReasonCode::ProcedureCall, "procedureCall"),
            (SqlRiskReasonCode::CrossDatabaseWrite, "crossDatabaseWrite"),
            (SqlRiskReasonCode::ExplainAnalyze, "explainAnalyze"),
            (SqlRiskReasonCode::MutatingCteOrQuery, "mutatingCteOrQuery"),
            (SqlRiskReasonCode::ExecutableComment, "executableComment"),
            (SqlRiskReasonCode::UnparsedHighRisk, "unparsedHighRisk"),
            (
                SqlRiskReasonCode::MultiStatementFragment,
                "multiStatementFragment",
            ),
            (
                SqlRiskReasonCode::PrivilegedOrUnknownStatement,
                "privilegedOrUnknownStatement",
            ),
        ];
        for (variant, expected) in pairs {
            let serialized = serde_json::to_value(variant).unwrap();
            assert_eq!(serialized, serde_json::Value::String(expected.to_owned()));
            let round_tripped: SqlRiskReasonCode = serde_json::from_value(serialized).unwrap();
            assert_eq!(round_tripped, variant);
        }
    }

    #[test]
    fn extracts_mysql_write_targets_and_marks_unverifiable_statements_conservatively() {
        let dml = classify_sql(
            SqlDialectKind::MySql,
            "shop",
            false,
            "SELECT * FROM users; INSERT INTO orders (id) VALUES (1); UPDATE shop.orders o JOIN items i ON o.id = i.order_id SET o.status = 'done' WHERE o.id = 1; DELETE a FROM audit_logs AS a WHERE a.id = 2;",
        )
        .unwrap();
        let targets = extract_mysql_write_targets("shop", &dml);
        assert_eq!(
            targets,
            MysqlBatchWriteTargets::Resolved(vec![
                MysqlWriteTargetTable {
                    schema: "shop".into(),
                    table: "orders".into(),
                },
                MysqlWriteTargetTable {
                    schema: "shop".into(),
                    table: "items".into(),
                },
                MysqlWriteTargetTable {
                    schema: "shop".into(),
                    table: "audit_logs".into(),
                },
            ])
        );

        let pure_read = classify_sql(
            SqlDialectKind::MySql,
            "shop",
            false,
            "SELECT 1; SHOW TABLES;",
        )
        .unwrap();
        assert_eq!(
            extract_mysql_write_targets("shop", &pure_read),
            MysqlBatchWriteTargets::Resolved(vec![])
        );

        let proc_call = classify_sql(
            SqlDialectKind::MySql,
            "shop",
            false,
            "INSERT INTO orders (id) VALUES (1); CALL rebuild_stats(1);",
        )
        .unwrap();
        assert!(matches!(
            extract_mysql_write_targets("shop", &proc_call),
            MysqlBatchWriteTargets::Unverifiable(_)
        ));
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn explicit_transaction_tracker_detects_unclosed_autocommit_and_rollback_batches() {
        // Unclosed BEGIN / START TRANSACTION
        for (dialect, sql) in [
            (
                SqlDialectKind::MySql,
                "BEGIN; UPDATE users SET active = 1 WHERE id = 1;",
            ),
            (
                SqlDialectKind::MySql,
                "START TRANSACTION; INSERT INTO users VALUES (1);",
            ),
            (
                SqlDialectKind::PostgreSql,
                "BEGIN; UPDATE users SET active = true WHERE id = 1;",
            ),
            (
                SqlDialectKind::PostgreSql,
                "BEGIN; UPDATE users SET active = true WHERE id = 1; SAVEPOINT sp1; ROLLBACK TO SAVEPOINT sp1;",
            ),
            (
                SqlDialectKind::MySql,
                "BEGIN; UPDATE users SET active = 1 WHERE id = 1; COMMIT AND CHAIN;",
            ),
            (
                SqlDialectKind::PostgreSql,
                "BEGIN; UPDATE users SET active = true WHERE id = 1; ROLLBACK AND CHAIN;",
            ),
        ] {
            let report = classify_sql(dialect, "app", false, sql).unwrap();
            let analysis = analyze_explicit_transactions(dialect, &report.statements);
            assert!(
                analysis.leaves_transaction_open,
                "expected unclosed tx for {dialect:?}: {sql}"
            );
            assert!(!analysis.ended_with_explicit_rollback);
        }

        // Properly closed with COMMIT / PG END
        for (dialect, sql) in [
            (
                SqlDialectKind::MySql,
                "BEGIN; UPDATE users SET active = 1 WHERE id = 1; COMMIT;",
            ),
            (
                SqlDialectKind::PostgreSql,
                "BEGIN; UPDATE users SET active = true WHERE id = 1; SAVEPOINT sp1; ROLLBACK TO SAVEPOINT sp1; END WORK;",
            ),
        ] {
            let report = classify_sql(dialect, "app", false, sql).unwrap();
            let analysis = analyze_explicit_transactions(dialect, &report.statements);
            assert!(!analysis.leaves_transaction_open, "closed: {sql}");
            assert!(!analysis.ended_with_explicit_rollback, "committed: {sql}");
        }

        // Explicit ROLLBACK / PG ABORT batches
        for (dialect, sql) in [
            (
                SqlDialectKind::MySql,
                "BEGIN; UPDATE users SET active = 1 WHERE id = 1; ROLLBACK;",
            ),
            (
                SqlDialectKind::MySql,
                "START TRANSACTION; DELETE FROM users WHERE id = 1; ROLLBACK; SELECT COUNT(*) FROM users;",
            ),
            (
                SqlDialectKind::PostgreSql,
                "BEGIN; UPDATE users SET active = true WHERE id = 1; ABORT;",
            ),
        ] {
            let report = classify_sql(dialect, "app", false, sql).unwrap();
            let analysis = analyze_explicit_transactions(dialect, &report.statements);
            assert!(!analysis.leaves_transaction_open, "closed rollback: {sql}");
            assert!(
                analysis.ended_with_explicit_rollback,
                "expected ended_with_explicit_rollback for {sql}"
            );
        }

        // Prior committed write + later ROLLBACK must NOT report whole batch rolled back.
        let mixed = classify_sql(
            SqlDialectKind::PostgreSql,
            "app",
            false,
            "BEGIN; UPDATE users SET active = true WHERE id = 1; COMMIT AND CHAIN; UPDATE users SET active = false WHERE id = 2; ROLLBACK;",
        )
        .unwrap();
        let mixed_analysis =
            analyze_explicit_transactions(SqlDialectKind::PostgreSql, &mixed.statements);
        assert!(!mixed_analysis.leaves_transaction_open);
        assert!(!mixed_analysis.ended_with_explicit_rollback);

        // Autocommit write followed by stray ROLLBACK must NOT report rolled back.
        let stray_rb = classify_sql(
            SqlDialectKind::MySql,
            "app",
            false,
            "INSERT INTO users (id) VALUES (1); ROLLBACK;",
        )
        .unwrap();
        let stray_analysis =
            analyze_explicit_transactions(SqlDialectKind::MySql, &stray_rb.statements);
        assert!(!stray_analysis.leaves_transaction_open);
        assert!(!stray_analysis.ended_with_explicit_rollback);

        // SET autocommit = 0 / OFF / FALSE detection (and string literal non-match)
        for disable_sql in [
            "SET autocommit = 0; UPDATE users SET active = 1 WHERE id = 1;",
            "SET SESSION autocommit = OFF",
            "SET @@session.autocommit = FALSE",
            "SET @a = 1, autocommit = 0",
        ] {
            let report = classify_sql(SqlDialectKind::MySql, "app", false, disable_sql).unwrap();
            assert!(!report.can_rollback_batch);
            let analysis = analyze_explicit_transactions(SqlDialectKind::MySql, &report.statements);
            assert!(
                analysis.disables_autocommit,
                "expected disables_autocommit for {disable_sql}"
            );
        }

        let harmless_string = classify_sql(
            SqlDialectKind::MySql,
            "app",
            false,
            "SET @note = 'autocommit = 0'",
        )
        .unwrap();
        let harmless_analysis =
            analyze_explicit_transactions(SqlDialectKind::MySql, &harmless_string.statements);
        assert!(!harmless_analysis.disables_autocommit);
    }
}
