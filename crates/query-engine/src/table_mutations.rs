//! Dialect-aware `MySQL` and `PostgreSQL` table row-level mutations, null-safe optimistic
//! locking, full single-row fetch, and deterministic SQL preview generation.

use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, Connection, MySql, MySqlPool, PgPool, Postgres, Row};
use thiserror::Error;

use crate::{
    DEFAULT_RESULT_BYTES, MAX_CELL_BYTES, QueryCell, QueryColumn, QueryError,
    mysql_value::cell_from_bytes as mysql_cell_from_bytes, sql_risk::SqlDialectKind,
    value::cell_from_text as pg_cell_from_text,
};

/// Maximum number of row changes permitted in a single network table save transaction.
pub const NETWORK_TABLE_CHANGE_LIMIT: usize = 100;

const MAX_IDENTIFIER_BYTES: usize = 256;
const MAX_MUTATION_CELL_BYTES: usize = MAX_CELL_BYTES * 2;
const MUTATION_TIMEOUT: Duration = Duration::from_secs(30);
const ROLLBACK_TIMEOUT: Duration = Duration::from_secs(3);
const COMMIT_TIMEOUT: Duration = Duration::from_secs(5);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_ERROR_CHARS: usize = 400;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum NetworkCellValue {
    Null,
    Default,
    Boolean { value: bool },
    Number { value: String },
    Text { value: String },
    Json { value: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkColumnMeta {
    pub name: String,
    pub database_type: String,
    pub nullable: bool,
    #[serde(default)]
    pub generated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkKeyPredicate {
    pub column: String,
    pub database_type: String,
    pub value: NetworkCellValue,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInsertField {
    pub column: String,
    pub database_type: String,
    pub value: NetworkCellValue,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkFieldUpdate {
    pub column: String,
    pub database_type: String,
    pub value: NetworkCellValue,
    #[serde(default)]
    pub original_value: Option<NetworkCellValue>,
    #[serde(default)]
    pub skip_optimistic_check: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkExpectedField {
    pub column: String,
    pub database_type: String,
    pub value: NetworkCellValue,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum NetworkTableRowChange {
    Insert {
        fields: Vec<NetworkInsertField>,
    },
    Update {
        key: Vec<NetworkKeyPredicate>,
        fields: Vec<NetworkFieldUpdate>,
    },
    Delete {
        key: Vec<NetworkKeyPredicate>,
        #[serde(default)]
        expected_original_fields: Vec<NetworkExpectedField>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkTableChangesPreview {
    pub statements: Vec<String>,
    pub insert_count: usize,
    pub update_count: usize,
    pub delete_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SaveNetworkTableChangesResult {
    pub inserted: usize,
    pub updated: usize,
    pub deleted: usize,
    pub total_affected: usize,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkRowData {
    pub columns: Vec<QueryColumn>,
    pub cells: Vec<QueryCell>,
}

const MYSQL_WARNING_NOT_COMPLETE_ROLLBACK: u64 = 1196;
const MAX_MYSQL_WARNINGS: usize = 20;

#[derive(Debug, Error)]
pub enum TableMutationError {
    #[error("{0}")]
    Validation(String),
    #[error(
        "Inline row batch editing requires a transactional MySQL storage engine (such as InnoDB), but this table uses {engine}."
    )]
    NonTransactionalTable { engine: String },
    #[error("The table structure changed since it was last loaded: {0}")]
    StaleSchema(String),
    #[error(
        "A row was modified or deleted by another session. All changes in this batch were rolled back. Refresh the table and try again."
    )]
    ConcurrencyConflict,
    #[error("The requested row could not be uniquely located: {0}")]
    RowNotFoundOrNotUnique(String),
    #[error("The database connection is unavailable.")]
    Connection,
    #[error("Database operation failed: {0}")]
    Database(String),
    #[error("The database operation timed out and all changes were rolled back.")]
    Timeout,
    #[error("{0}")]
    PartialWritePossible(String),
    #[error("The server did not confirm the commit outcome. Refresh the table before retrying.")]
    OutcomeUnknown,
    #[error("The returned row exceeded the maximum allowed size.")]
    ResultLimit,
    #[error("An unsupported database value was returned.")]
    UnsupportedType,
}

impl TableMutationError {
    /// Returns a strictly sanitized error category message suitable for local audit logs,
    /// guaranteed never to contain plaintext application row values or raw constraint details.
    #[must_use]
    pub const fn audit_message(&self) -> &'static str {
        match self {
            Self::Validation(_) => "Validation failed.",
            Self::NonTransactionalTable { .. } => {
                "Target table uses a non-transactional storage engine."
            }
            Self::StaleSchema(_) => "Table structure changed since last load.",
            Self::ConcurrencyConflict => "Concurrency conflict; transaction rolled back.",
            Self::RowNotFoundOrNotUnique(_) => "Target row could not be uniquely located.",
            Self::Connection => "Database connection unavailable.",
            Self::Database(_) => "Database operation failed; transaction rolled back.",
            Self::Timeout => "Operation timed out; transaction rolled back.",
            Self::PartialWritePossible(_) => {
                "Operation failed; rollback incomplete or unconfirmed (partial write possible)."
            }
            Self::OutcomeUnknown => "Commit outcome unknown.",
            Self::ResultLimit => "Returned row exceeded size limit.",
            Self::UnsupportedType => "Unsupported database value returned.",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum BoundParam {
    Null,
    Bool(bool),
    Int(i64),
    UInt(u64),
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BuiltStatement {
    sql: String,
    params: Vec<BoundParam>,
}

#[derive(Debug, Clone)]
struct ColumnTypeSpec {
    /// Whether this column is a `MySQL` `JSON` column.
    is_mysql_json: bool,
    /// Whether this column is a `PostgreSQL` `json` (or `xml`) column requiring `::text` comparison.
    is_pg_text_compare: bool,
    /// Optional safe `PostgreSQL` cast target (e.g. `integer`, `numeric`, `jsonb`, `boolean`, or
    /// live `format_type(atttypid, -1)`).
    pg_cast: Option<String>,
}

impl ColumnTypeSpec {
    fn from_preview_meta(dialect: SqlDialectKind, database_type: &str) -> Self {
        let normalized = normalize_type_name(database_type);
        match dialect {
            SqlDialectKind::MySql => Self {
                is_mysql_json: normalized == "json",
                is_pg_text_compare: false,
                pg_cast: None,
            },
            SqlDialectKind::PostgreSql => Self {
                is_mysql_json: false,
                is_pg_text_compare: is_pg_text_compare_type(&normalized),
                pg_cast: preview_pg_cast_type(&normalized),
            },
        }
    }

    fn from_live_mysql(data_type: &str) -> Self {
        Self {
            is_mysql_json: data_type.eq_ignore_ascii_case("json"),
            is_pg_text_compare: false,
            pg_cast: None,
        }
    }

    fn from_live_postgres(type_name: &str, formatted_type: &str) -> Self {
        let lower = type_name.to_ascii_lowercase();
        let is_pg_text_compare = is_pg_text_compare_type(&lower);
        let pg_cast = live_pg_cast_type(&lower, formatted_type);
        Self {
            is_mysql_json: false,
            is_pg_text_compare,
            pg_cast,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RenderMode {
    Preview,
    Parameterized,
}

struct StatementBuilder {
    dialect: SqlDialectKind,
    mode: RenderMode,
    sql: String,
    params: Vec<BoundParam>,
}

impl StatementBuilder {
    fn new(dialect: SqlDialectKind, mode: RenderMode) -> Self {
        Self {
            dialect,
            mode,
            sql: String::new(),
            params: Vec::new(),
        }
    }

    fn push_str(&mut self, fragment: &str) {
        self.sql.push_str(fragment);
    }

    fn push_ident(&mut self, ident: &str) {
        self.sql.push_str(&quote_ident(self.dialect, ident));
    }

    fn push_qualified_table(&mut self, schema: &str, table: &str) {
        self.push_ident(schema);
        self.sql.push('.');
        self.push_ident(table);
    }

    fn push_placeholder(&mut self, param: BoundParam, pg_cast: Option<&str>) {
        self.params.push(param);
        match self.dialect {
            SqlDialectKind::MySql => self.sql.push('?'),
            SqlDialectKind::PostgreSql => {
                let idx = self.params.len();
                self.sql.push('$');
                self.sql.push_str(&idx.to_string());
                if let Some(cast) = pg_cast {
                    self.sql.push_str("::");
                    self.sql.push_str(cast);
                }
            }
        }
    }

    fn push_json_expr(&mut self, raw: &str, spec: &ColumnTypeSpec) {
        match self.dialect {
            SqlDialectKind::MySql => match self.mode {
                RenderMode::Preview => {
                    self.sql.push_str("CAST(");
                    self.sql.push_str(&quote_sql_string(self.dialect, raw));
                    self.sql.push_str(" AS JSON)");
                }
                RenderMode::Parameterized => {
                    self.sql.push_str("CAST(");
                    self.push_placeholder(BoundParam::Text(raw.to_owned()), None);
                    self.sql.push_str(" AS JSON)");
                }
            },
            SqlDialectKind::PostgreSql => {
                let cast = spec.pg_cast.as_deref().unwrap_or("jsonb");
                match self.mode {
                    RenderMode::Preview => {
                        self.sql.push_str(&quote_sql_string(self.dialect, raw));
                        self.sql.push_str("::");
                        self.sql.push_str(cast);
                    }
                    RenderMode::Parameterized => {
                        self.push_placeholder(BoundParam::Text(raw.to_owned()), Some(cast));
                    }
                }
            }
        }
    }

    fn push_text_expr(&mut self, text: &str, spec: &ColumnTypeSpec) {
        match self.dialect {
            SqlDialectKind::MySql if spec.is_mysql_json => self.push_json_expr(text, spec),
            SqlDialectKind::MySql => match self.mode {
                RenderMode::Preview => self.sql.push_str(&quote_sql_string(self.dialect, text)),
                RenderMode::Parameterized => {
                    self.push_placeholder(BoundParam::Text(text.to_owned()), None);
                }
            },
            SqlDialectKind::PostgreSql => match self.mode {
                RenderMode::Preview => {
                    self.sql.push_str(&quote_sql_string(self.dialect, text));
                    if let Some(cast) = spec.pg_cast.as_deref() {
                        self.sql.push_str("::");
                        self.sql.push_str(cast);
                    }
                }
                RenderMode::Parameterized => {
                    self.push_placeholder(
                        BoundParam::Text(text.to_owned()),
                        spec.pg_cast.as_deref(),
                    );
                }
            },
        }
    }

    fn push_value_expr(&mut self, value: &NetworkCellValue, spec: &ColumnTypeSpec) {
        match value {
            NetworkCellValue::Default => self.sql.push_str("DEFAULT"),
            NetworkCellValue::Null => match self.mode {
                RenderMode::Preview => self.sql.push_str("NULL"),
                RenderMode::Parameterized => {
                    self.push_placeholder(BoundParam::Null, spec.pg_cast.as_deref());
                }
            },
            NetworkCellValue::Boolean { value: flag } => match self.mode {
                RenderMode::Preview => self.sql.push_str(if *flag { "TRUE" } else { "FALSE" }),
                RenderMode::Parameterized => {
                    let cast = match self.dialect {
                        SqlDialectKind::MySql => None,
                        SqlDialectKind::PostgreSql => {
                            Some(spec.pg_cast.as_deref().unwrap_or("boolean"))
                        }
                    };
                    self.push_placeholder(BoundParam::Bool(*flag), cast);
                }
            },
            NetworkCellValue::Number { value: num } => match self.mode {
                RenderMode::Preview => self.sql.push_str(num),
                RenderMode::Parameterized => match self.dialect {
                    SqlDialectKind::MySql => self.push_placeholder(mysql_number_param(num), None),
                    SqlDialectKind::PostgreSql => {
                        self.push_placeholder(
                            BoundParam::Text(num.clone()),
                            spec.pg_cast.as_deref(),
                        );
                    }
                },
            },
            NetworkCellValue::Json { value: raw } => self.push_json_expr(raw, spec),
            NetworkCellValue::Text { value: text } => self.push_text_expr(text, spec),
        }
    }

    fn push_key_predicate(
        &mut self,
        column: &str,
        value: &NetworkCellValue,
        spec: &ColumnTypeSpec,
    ) {
        if self.dialect == SqlDialectKind::PostgreSql && spec.is_pg_text_compare {
            self.push_ident(column);
            self.sql.push_str("::text = ");
            self.push_text_compare_rhs(value);
            return;
        }
        self.push_ident(column);
        self.sql.push_str(" = ");
        self.push_value_expr(value, spec);
    }

    fn push_optimistic_predicate(
        &mut self,
        column: &str,
        original: &NetworkCellValue,
        spec: &ColumnTypeSpec,
    ) {
        match self.dialect {
            SqlDialectKind::MySql => {
                self.push_ident(column);
                if spec.is_mysql_json && matches!(original, NetworkCellValue::Null) {
                    self.sql.push_str(" IS NULL");
                } else {
                    self.sql.push_str(" <=> ");
                    self.push_value_expr(original, spec);
                }
            }
            SqlDialectKind::PostgreSql => {
                self.push_ident(column);
                if spec.is_pg_text_compare {
                    self.sql.push_str("::text IS NOT DISTINCT FROM ");
                    self.push_text_compare_rhs(original);
                } else {
                    self.sql.push_str(" IS NOT DISTINCT FROM ");
                    self.push_value_expr(original, spec);
                }
            }
        }
    }

    fn push_text_compare_rhs(&mut self, value: &NetworkCellValue) {
        match value {
            NetworkCellValue::Null => match self.mode {
                RenderMode::Preview => self.sql.push_str("NULL"),
                RenderMode::Parameterized => self.push_placeholder(BoundParam::Null, Some("text")),
            },
            NetworkCellValue::Json { value: text }
            | NetworkCellValue::Text { value: text }
            | NetworkCellValue::Number { value: text } => match self.mode {
                RenderMode::Preview => {
                    self.sql.push_str(&quote_sql_string(self.dialect, text));
                    self.sql.push_str("::text");
                }
                RenderMode::Parameterized => {
                    self.push_placeholder(BoundParam::Text(text.clone()), Some("text"));
                }
            },
            NetworkCellValue::Boolean { value: flag } => {
                let text = if *flag { "true" } else { "false" };
                match self.mode {
                    RenderMode::Preview => {
                        self.sql.push_str(&quote_sql_string(self.dialect, text));
                        self.sql.push_str("::text");
                    }
                    RenderMode::Parameterized => {
                        self.push_placeholder(BoundParam::Text(text.to_owned()), Some("text"));
                    }
                }
            }
            NetworkCellValue::Default => {
                // Unreachable after validation; emit safe NULL fallback.
                match self.mode {
                    RenderMode::Preview => self.sql.push_str("NULL"),
                    RenderMode::Parameterized => {
                        self.push_placeholder(BoundParam::Null, Some("text"));
                    }
                }
            }
        }
    }

    fn finish(self) -> BuiltStatement {
        BuiltStatement {
            sql: self.sql,
            params: self.params,
        }
    }
}

fn build_insert_clause(
    b: &mut StatementBuilder,
    dialect: SqlDialectKind,
    schema: &str,
    table: &str,
    fields: &[NetworkInsertField],
    type_specs: &HashMap<String, ColumnTypeSpec>,
) -> Result<(), TableMutationError> {
    b.push_str("INSERT INTO ");
    b.push_qualified_table(schema, table);
    if fields.is_empty() {
        match dialect {
            SqlDialectKind::MySql => b.push_str(" () VALUES ()"),
            SqlDialectKind::PostgreSql => b.push_str(" DEFAULT VALUES"),
        }
        return Ok(());
    }
    b.push_str(" (");
    for (idx, field) in fields.iter().enumerate() {
        if idx > 0 {
            b.push_str(", ");
        }
        b.push_ident(&field.column);
    }
    b.push_str(") VALUES (");
    for (idx, field) in fields.iter().enumerate() {
        if idx > 0 {
            b.push_str(", ");
        }
        let spec = lookup_spec(type_specs, &field.column)?;
        b.push_value_expr(&field.value, spec);
    }
    b.push_str(")");
    Ok(())
}

fn push_key_predicates<'a>(
    b: &mut StatementBuilder,
    key: &'a [NetworkKeyPredicate],
    type_specs: &HashMap<String, ColumnTypeSpec>,
) -> Result<(HashSet<&'a str>, usize), TableMutationError> {
    let mut key_cols = HashSet::with_capacity(key.len());
    let mut pred_count = 0usize;
    for pred in key {
        if pred_count > 0 {
            b.push_str(" AND ");
        }
        let spec = lookup_spec(type_specs, &pred.column)?;
        b.push_key_predicate(&pred.column, &pred.value, spec);
        key_cols.insert(pred.column.as_str());
        pred_count += 1;
    }
    Ok((key_cols, pred_count))
}

fn build_change_statement(
    dialect: SqlDialectKind,
    mode: RenderMode,
    schema: &str,
    table: &str,
    change: &NetworkTableRowChange,
    type_specs: &HashMap<String, ColumnTypeSpec>,
) -> Result<BuiltStatement, TableMutationError> {
    let mut b = StatementBuilder::new(dialect, mode);
    match change {
        NetworkTableRowChange::Insert { fields } => {
            build_insert_clause(&mut b, dialect, schema, table, fields, type_specs)?;
        }
        NetworkTableRowChange::Update { key, fields } => {
            b.push_str("UPDATE ");
            b.push_qualified_table(schema, table);
            b.push_str(" SET ");
            for (idx, field) in fields.iter().enumerate() {
                if idx > 0 {
                    b.push_str(", ");
                }
                let spec = lookup_spec(type_specs, &field.column)?;
                b.push_ident(&field.column);
                b.push_str(" = ");
                b.push_value_expr(&field.value, spec);
            }
            b.push_str(" WHERE ");
            let (key_cols, mut pred_count) = push_key_predicates(&mut b, key, type_specs)?;
            for field in fields {
                if field.skip_optimistic_check || key_cols.contains(field.column.as_str()) {
                    continue;
                }
                if let Some(original) = &field.original_value {
                    if pred_count > 0 {
                        b.push_str(" AND ");
                    }
                    let spec = lookup_spec(type_specs, &field.column)?;
                    b.push_optimistic_predicate(&field.column, original, spec);
                    pred_count += 1;
                }
            }
        }
        NetworkTableRowChange::Delete {
            key,
            expected_original_fields,
        } => {
            b.push_str("DELETE FROM ");
            b.push_qualified_table(schema, table);
            b.push_str(" WHERE ");
            let (key_cols, mut pred_count) = push_key_predicates(&mut b, key, type_specs)?;
            for expected in expected_original_fields {
                if key_cols.contains(expected.column.as_str()) {
                    continue;
                }
                if pred_count > 0 {
                    b.push_str(" AND ");
                }
                let spec = lookup_spec(type_specs, &expected.column)?;
                b.push_optimistic_predicate(&expected.column, &expected.value, spec);
                pred_count += 1;
            }
        }
    }
    if mode == RenderMode::Preview {
        b.push_str(";");
    }
    Ok(b.finish())
}

fn lookup_spec<'a>(
    specs: &'a HashMap<String, ColumnTypeSpec>,
    column: &str,
) -> Result<&'a ColumnTypeSpec, TableMutationError> {
    specs.get(column).ok_or_else(|| {
        TableMutationError::Validation(format!("Unknown column \"{column}\" referenced."))
    })
}

/// Validates a single-row lookup request (schema, table, and key predicates) before opening a
/// database connection.
///
/// # Errors
/// Returns [`TableMutationError::Validation`] for empty/invalid identifiers, cross-database `MySQL`
/// schemas, empty or duplicate key predicates, `Null`/`Default` key values, or malformed payloads.
pub fn validate_row_key_lookup(
    dialect: SqlDialectKind,
    target_database: Option<&str>,
    schema: &str,
    table: &str,
    key: &[NetworkKeyPredicate],
) -> Result<(), TableMutationError> {
    validate_identifier(schema, "schema")?;
    validate_identifier(table, "table")?;
    if dialect == SqlDialectKind::MySql
        && let Some(expected_db) = target_database
        && schema != expected_db
    {
        return Err(TableMutationError::Validation(
            "Target schema must match the active MySQL database.".into(),
        ));
    }
    if key.is_empty() {
        return Err(TableMutationError::Validation(
            "At least one key predicate is required to fetch a row.".into(),
        ));
    }
    let mut seen = HashSet::with_capacity(key.len());
    for pred in key {
        validate_identifier(&pred.column, "key column")?;
        validate_type_label(&pred.database_type, &pred.column)?;
        if !seen.insert(pred.column.as_str()) {
            return Err(TableMutationError::Validation(format!(
                "Duplicate key column \"{}\".",
                pred.column
            )));
        }
        if matches!(
            pred.value,
            NetworkCellValue::Null | NetworkCellValue::Default
        ) {
            return Err(TableMutationError::Validation(format!(
                "Key column \"{}\" cannot be NULL or DEFAULT.",
                pred.column
            )));
        }
        validate_cell_value(dialect, &pred.column, &pred.database_type, &pred.value)?;
    }
    Ok(())
}

/// Strictly validates a batch of network table row changes before preview or execution.
///
/// # Errors
/// Returns [`TableMutationError::Validation`] if identifiers, key definitions, column references,
/// batch limits, cross-database `MySQL` target, or cell value payloads violate safety invariants.
#[allow(clippy::too_many_lines)]
pub fn validate_table_changes(
    dialect: SqlDialectKind,
    target_database: Option<&str>,
    schema: &str,
    table: &str,
    key_columns: &[String],
    columns: &[NetworkColumnMeta],
    changes: &[NetworkTableRowChange],
) -> Result<(), TableMutationError> {
    validate_identifier(schema, "schema")?;
    validate_identifier(table, "table")?;
    if dialect == SqlDialectKind::MySql
        && let Some(expected_db) = target_database
        && schema != expected_db
    {
        return Err(TableMutationError::Validation(
            "Target schema must match the active MySQL database.".into(),
        ));
    }
    if changes.is_empty() {
        return Err(TableMutationError::Validation(
            "At least one row change is required.".into(),
        ));
    }
    if changes.len() > NETWORK_TABLE_CHANGE_LIMIT {
        return Err(TableMutationError::Validation(format!(
            "At most {NETWORK_TABLE_CHANGE_LIMIT} row changes may be saved in a single batch."
        )));
    }
    if columns.is_empty() {
        return Err(TableMutationError::Validation(
            "Table column metadata is required.".into(),
        ));
    }
    let mut column_map: HashMap<&str, &NetworkColumnMeta> = HashMap::with_capacity(columns.len());
    for col in columns {
        validate_identifier(&col.name, "column")?;
        validate_type_label(&col.database_type, &col.name)?;
        if column_map.insert(col.name.as_str(), col).is_some() {
            return Err(TableMutationError::Validation(format!(
                "Duplicate column metadata for \"{}\".",
                col.name
            )));
        }
    }

    if key_columns.is_empty() {
        return Err(TableMutationError::Validation(
            "At least one non-null key column is required for row editing.".into(),
        ));
    }
    let mut key_set: HashSet<&str> = HashSet::with_capacity(key_columns.len());
    for key_col in key_columns {
        validate_identifier(key_col, "key column")?;
        if !key_set.insert(key_col.as_str()) {
            return Err(TableMutationError::Validation(format!(
                "Duplicate key column \"{key_col}\"."
            )));
        }
        let meta = column_map.get(key_col.as_str()).ok_or_else(|| {
            TableMutationError::Validation(format!(
                "Key column \"{key_col}\" does not exist in table metadata."
            ))
        })?;
        if meta.nullable {
            return Err(TableMutationError::Validation(format!(
                "Key column \"{key_col}\" must be NOT NULL."
            )));
        }
        if meta.generated {
            return Err(TableMutationError::Validation(format!(
                "Key column \"{key_col}\" cannot be a generated column."
            )));
        }
        if is_binary_type(dialect, &meta.database_type) {
            return Err(TableMutationError::Validation(format!(
                "Binary column \"{key_col}\" cannot be used as an editing key."
            )));
        }
    }

    for change in changes {
        match change {
            NetworkTableRowChange::Insert { fields } => {
                let mut seen = HashSet::with_capacity(fields.len());
                for field in fields {
                    validate_identifier(&field.column, "column")?;
                    if !seen.insert(field.column.as_str()) {
                        return Err(TableMutationError::Validation(format!(
                            "Duplicate column \"{}\" in insert change.",
                            field.column
                        )));
                    }
                    let meta = column_map.get(field.column.as_str()).ok_or_else(|| {
                        TableMutationError::Validation(format!(
                            "Unknown column \"{}\" in insert change.",
                            field.column
                        ))
                    })?;
                    if meta.generated {
                        return Err(TableMutationError::Validation(format!(
                            "Generated column \"{}\" cannot be inserted.",
                            field.column
                        )));
                    }
                    if is_binary_type(dialect, &meta.database_type)
                        && !matches!(
                            field.value,
                            NetworkCellValue::Null | NetworkCellValue::Default
                        )
                    {
                        return Err(TableMutationError::Validation(format!(
                            "Binary column \"{}\" cannot be edited inline.",
                            field.column
                        )));
                    }
                    validate_cell_value(dialect, &field.column, &meta.database_type, &field.value)?;
                }
            }
            NetworkTableRowChange::Update { key, fields } => {
                validate_change_key(dialect, key, &key_set, &column_map)?;
                if fields.is_empty() {
                    return Err(TableMutationError::Validation(
                        "Update change must modify at least one column.".into(),
                    ));
                }
                let mut seen = HashSet::with_capacity(fields.len());
                for field in fields {
                    validate_identifier(&field.column, "column")?;
                    if !seen.insert(field.column.as_str()) {
                        return Err(TableMutationError::Validation(format!(
                            "Duplicate column \"{}\" in update change.",
                            field.column
                        )));
                    }
                    let meta = column_map.get(field.column.as_str()).ok_or_else(|| {
                        TableMutationError::Validation(format!(
                            "Unknown column \"{}\" in update change.",
                            field.column
                        ))
                    })?;
                    if meta.generated {
                        return Err(TableMutationError::Validation(format!(
                            "Generated column \"{}\" cannot be updated.",
                            field.column
                        )));
                    }
                    if is_binary_type(dialect, &meta.database_type)
                        && !matches!(
                            field.value,
                            NetworkCellValue::Null | NetworkCellValue::Default
                        )
                    {
                        return Err(TableMutationError::Validation(format!(
                            "Binary column \"{}\" cannot be edited inline.",
                            field.column
                        )));
                    }
                    validate_cell_value(dialect, &field.column, &meta.database_type, &field.value)?;
                    if let Some(original) = &field.original_value {
                        if matches!(original, NetworkCellValue::Default) {
                            return Err(TableMutationError::Validation(format!(
                                "Original value for column \"{}\" cannot be DEFAULT.",
                                field.column
                            )));
                        }
                        validate_cell_value(dialect, &field.column, &meta.database_type, original)?;
                    }
                }
            }
            NetworkTableRowChange::Delete {
                key,
                expected_original_fields,
            } => {
                validate_change_key(dialect, key, &key_set, &column_map)?;
                let mut seen = HashSet::with_capacity(expected_original_fields.len());
                for expected in expected_original_fields {
                    validate_identifier(&expected.column, "column")?;
                    if !seen.insert(expected.column.as_str()) {
                        return Err(TableMutationError::Validation(format!(
                            "Duplicate expected column \"{}\" in delete change.",
                            expected.column
                        )));
                    }
                    let meta = column_map.get(expected.column.as_str()).ok_or_else(|| {
                        TableMutationError::Validation(format!(
                            "Unknown column \"{}\" in delete change.",
                            expected.column
                        ))
                    })?;
                    if meta.generated {
                        return Err(TableMutationError::Validation(format!(
                            "Generated column \"{}\" cannot be used in delete predicates.",
                            expected.column
                        )));
                    }
                    if matches!(expected.value, NetworkCellValue::Default) {
                        return Err(TableMutationError::Validation(format!(
                            "Expected original value for column \"{}\" cannot be DEFAULT.",
                            expected.column
                        )));
                    }
                    validate_cell_value(
                        dialect,
                        &expected.column,
                        &meta.database_type,
                        &expected.value,
                    )?;
                }
            }
        }
    }

    Ok(())
}

fn validate_change_key(
    dialect: SqlDialectKind,
    key: &[NetworkKeyPredicate],
    expected_key_cols: &HashSet<&str>,
    column_map: &HashMap<&str, &NetworkColumnMeta>,
) -> Result<(), TableMutationError> {
    if key.is_empty() {
        return Err(TableMutationError::Validation(
            "Row key predicates cannot be empty.".into(),
        ));
    }
    let mut provided = HashSet::with_capacity(key.len());
    for pred in key {
        validate_identifier(&pred.column, "key column")?;
        if !provided.insert(pred.column.as_str()) {
            return Err(TableMutationError::Validation(format!(
                "Duplicate key column \"{}\" in row predicate.",
                pred.column
            )));
        }
        if !expected_key_cols.contains(pred.column.as_str()) {
            return Err(TableMutationError::Validation(format!(
                "Key predicate column \"{}\" does not match declared keyColumns.",
                pred.column
            )));
        }
        if matches!(
            pred.value,
            NetworkCellValue::Null | NetworkCellValue::Default
        ) {
            return Err(TableMutationError::Validation(format!(
                "Key column \"{}\" cannot be NULL or DEFAULT.",
                pred.column
            )));
        }
        let meta = column_map.get(pred.column.as_str()).ok_or_else(|| {
            TableMutationError::Validation(format!(
                "Key column \"{}\" does not exist in table metadata.",
                pred.column
            ))
        })?;
        validate_cell_value(dialect, &pred.column, &meta.database_type, &pred.value)?;
    }
    if provided.len() != expected_key_cols.len() {
        return Err(TableMutationError::Validation(
            "Row key predicates must include all declared keyColumns.".into(),
        ));
    }
    Ok(())
}

/// Generates a deterministic, dialect-accurate SQL preview using the exact same predicate and
/// clause builder as the parameterized executor.
///
/// # Errors
/// Returns [`TableMutationError::Validation`] when the change batch fails validation.
pub fn preview_network_table_changes(
    dialect: SqlDialectKind,
    schema: &str,
    table: &str,
    key_columns: &[String],
    columns: &[NetworkColumnMeta],
    changes: &[NetworkTableRowChange],
) -> Result<NetworkTableChangesPreview, TableMutationError> {
    validate_table_changes(dialect, None, schema, table, key_columns, columns, changes)?;
    let type_specs: HashMap<String, ColumnTypeSpec> = columns
        .iter()
        .map(|col| {
            (
                col.name.clone(),
                ColumnTypeSpec::from_preview_meta(dialect, &col.database_type),
            )
        })
        .collect();

    let mut statements = Vec::with_capacity(changes.len());
    let mut insert_count = 0usize;
    let mut update_count = 0usize;
    let mut delete_count = 0usize;
    for change in changes {
        match change {
            NetworkTableRowChange::Insert { .. } => insert_count += 1,
            NetworkTableRowChange::Update { .. } => update_count += 1,
            NetworkTableRowChange::Delete { .. } => delete_count += 1,
        }
        let built = build_change_statement(
            dialect,
            RenderMode::Preview,
            schema,
            table,
            change,
            &type_specs,
        )?;
        statements.push(built.sql);
    }

    Ok(NetworkTableChangesPreview {
        statements,
        insert_count,
        update_count,
        delete_count,
    })
}

/// Fetches a single `MySQL` row by validated key predicates using parameterized bindings and
/// `MAX_CELL_BYTES` (256 KiB) per cell so truncated cells can be inspected and edited cleanly.
///
/// # Errors
/// Returns validation, stale-schema, not-found/not-unique, connection, size-limit, timeout, or
/// database errors.
#[allow(clippy::too_many_lines)]
pub async fn fetch_network_row_mysql(
    pool: &MySqlPool,
    target_database: &str,
    schema: &str,
    table: &str,
    key: &[NetworkKeyPredicate],
) -> Result<NetworkRowData, TableMutationError> {
    if target_database.trim().is_empty() {
        return Err(TableMutationError::Validation(
            "Target database name cannot be empty.".into(),
        ));
    }
    validate_row_key_lookup(
        SqlDialectKind::MySql,
        Some(target_database),
        schema,
        table,
        key,
    )?;

    let mut connection = tokio::time::timeout(MUTATION_TIMEOUT, pool.acquire())
        .await
        .map_err(|_| TableMutationError::Timeout)?
        .map_err(|_| TableMutationError::Connection)?
        .detach();

    let operation = async {
        verify_mysql_session_database(&mut connection, target_database).await?;
        sqlx::raw_sql("SET SESSION max_execution_time = 30000; START TRANSACTION READ ONLY")
            .execute(&mut connection)
            .await
            .map_err(|err| map_mysql_db_error(&err))?;

        verify_mysql_base_table(&mut connection, schema, table, false).await?;
        let live_cols = load_live_mysql_columns(&mut connection, schema, table).await?;
        if live_cols.is_empty() {
            return Err(TableMutationError::StaleSchema(
                "Target table has no columns.".into(),
            ));
        }

        let live_map: HashMap<&str, &LiveMySqlColumn> = live_cols
            .iter()
            .map(|col| (col.name.as_str(), col))
            .collect();

        let mut b = StatementBuilder::new(SqlDialectKind::MySql, RenderMode::Parameterized);
        b.push_str("SELECT ");
        let char_cap = MAX_CELL_BYTES + 1;
        for (idx, col) in live_cols.iter().enumerate() {
            if idx > 0 {
                b.push_str(", ");
            }
            if is_binary_type(SqlDialectKind::MySql, &col.data_type) {
                b.push_str("CAST(OCTET_LENGTH(");
                b.push_ident(&col.name);
                b.push_str(") AS SIGNED)");
            } else {
                b.push_str("SUBSTRING(CAST(");
                b.push_ident(&col.name);
                b.push_str(" AS CHAR), 1, ");
                b.push_str(&char_cap.to_string());
                b.push_str(")");
            }
        }
        b.push_str(" FROM ");
        b.push_qualified_table(schema, table);
        b.push_str(" WHERE ");
        for (idx, pred) in key.iter().enumerate() {
            if idx > 0 {
                b.push_str(" AND ");
            }
            let live = live_map.get(pred.column.as_str()).ok_or_else(|| {
                TableMutationError::StaleSchema(format!(
                    "Key column \"{}\" no longer exists.",
                    pred.column
                ))
            })?;
            let spec = ColumnTypeSpec::from_live_mysql(&live.data_type);
            b.push_key_predicate(&pred.column, &pred.value, &spec);
        }
        b.push_str(" LIMIT 2");

        let built = b.finish();
        let mut query = sqlx::query(AssertSqlSafe(built.sql));
        for param in &built.params {
            query = bind_mysql_param(query, param);
        }
        let rows = query
            .fetch_all(&mut connection)
            .await
            .map_err(|err| map_mysql_db_error(&err))?;

        let _ = sqlx::raw_sql("ROLLBACK").execute(&mut connection).await;

        let [row] = rows.as_slice() else {
            return Err(TableMutationError::RowNotFoundOrNotUnique(
                if rows.is_empty() {
                    "no matching row found".into()
                } else {
                    "key matched more than one row".into()
                },
            ));
        };

        let mut columns = Vec::with_capacity(live_cols.len());
        let mut cells = Vec::with_capacity(live_cols.len());
        let mut total_bytes = 0usize;
        for (idx, col) in live_cols.iter().enumerate() {
            let type_name = mysql_canonical_type_name(&col.data_type, &col.column_type);
            columns.push(QueryColumn {
                name: col.name.clone(),
                database_type: type_name.clone(),
            });
            if is_binary_type(SqlDialectKind::MySql, &col.data_type) {
                let len: Option<i64> = row
                    .try_get(idx)
                    .map_err(|_| TableMutationError::UnsupportedType)?;
                cells.push(match len {
                    None => QueryCell::Null,
                    Some(n) => QueryCell::Binary {
                        byte_length: usize::try_from(n).unwrap_or(0),
                    },
                });
            } else {
                let raw: Option<Vec<u8>> = row
                    .try_get(idx)
                    .map_err(|_| TableMutationError::UnsupportedType)?;
                match raw {
                    None => cells.push(QueryCell::Null),
                    Some(bytes) => {
                        let cell = mysql_cell_from_bytes(&type_name, &bytes, MAX_CELL_BYTES)
                            .map_err(map_query_error)?;
                        total_bytes = total_bytes.saturating_add(query_cell_byte_len(&cell));
                        if total_bytes > DEFAULT_RESULT_BYTES {
                            return Err(TableMutationError::ResultLimit);
                        }
                        cells.push(cell);
                    }
                }
            }
        }

        Ok(NetworkRowData { columns, cells })
    };

    let result = tokio::time::timeout(MUTATION_TIMEOUT, operation)
        .await
        .unwrap_or(Err(TableMutationError::Timeout));
    let _ = tokio::time::timeout(CLOSE_TIMEOUT, connection.close()).await;
    result
}

/// Fetches a single `PostgreSQL` row by validated key predicates using parameterized bindings and
/// `MAX_CELL_BYTES` (256 KiB) per cell so truncated cells can be inspected and edited cleanly.
///
/// # Errors
/// Returns validation, stale-schema, not-found/not-unique, connection, size-limit, timeout, or
/// database errors.
#[allow(clippy::too_many_lines)]
pub async fn fetch_network_row_postgres(
    pool: &PgPool,
    expected_database: &str,
    schema: &str,
    table: &str,
    key: &[NetworkKeyPredicate],
) -> Result<NetworkRowData, TableMutationError> {
    if expected_database.trim().is_empty() {
        return Err(TableMutationError::Validation(
            "Target database name cannot be empty.".into(),
        ));
    }
    validate_row_key_lookup(SqlDialectKind::PostgreSql, None, schema, table, key)?;

    let mut connection = tokio::time::timeout(MUTATION_TIMEOUT, pool.acquire())
        .await
        .map_err(|_| TableMutationError::Timeout)?
        .map_err(|_| TableMutationError::Connection)?
        .detach();

    let operation = async {
        verify_pg_session_database(&mut connection, expected_database).await?;
        sqlx::raw_sql("BEGIN READ ONLY; SET LOCAL statement_timeout = '30s'")
            .execute(&mut connection)
            .await
            .map_err(|err| map_pg_db_error(&err))?;

        let table_oid = verify_pg_base_table(&mut connection, schema, table).await?;
        let live_cols = load_live_pg_columns(&mut connection, table_oid).await?;
        if live_cols.is_empty() {
            return Err(TableMutationError::StaleSchema(
                "Target table has no columns.".into(),
            ));
        }

        let live_map: HashMap<&str, &LivePgColumn> = live_cols
            .iter()
            .map(|col| (col.name.as_str(), col))
            .collect();

        let mut b = StatementBuilder::new(SqlDialectKind::PostgreSql, RenderMode::Parameterized);
        b.push_str("SELECT ");
        let char_cap = MAX_CELL_BYTES + 1;
        for (idx, col) in live_cols.iter().enumerate() {
            if idx > 0 {
                b.push_str(", ");
            }
            if is_binary_type(SqlDialectKind::PostgreSql, &col.type_name) {
                b.push_str("octet_length(");
                b.push_ident(&col.name);
                b.push_str(")::bigint");
            } else {
                b.push_str("left((");
                b.push_ident(&col.name);
                b.push_str(")::text, ");
                b.push_str(&char_cap.to_string());
                b.push_str(")");
            }
        }
        b.push_str(" FROM ");
        b.push_qualified_table(schema, table);
        b.push_str(" WHERE ");
        for (idx, pred) in key.iter().enumerate() {
            if idx > 0 {
                b.push_str(" AND ");
            }
            let live = live_map.get(pred.column.as_str()).ok_or_else(|| {
                TableMutationError::StaleSchema(format!(
                    "Key column \"{}\" no longer exists.",
                    pred.column
                ))
            })?;
            let spec = ColumnTypeSpec::from_live_postgres(&live.type_name, &live.formatted_type);
            b.push_key_predicate(&pred.column, &pred.value, &spec);
        }
        b.push_str(" LIMIT 2");

        let built = b.finish();
        let mut query = sqlx::query(AssertSqlSafe(built.sql));
        for param in &built.params {
            query = bind_pg_param(query, param);
        }
        let rows = query
            .fetch_all(&mut connection)
            .await
            .map_err(|err| map_pg_db_error(&err))?;

        let _ = sqlx::raw_sql("ROLLBACK").execute(&mut connection).await;

        let [row] = rows.as_slice() else {
            return Err(TableMutationError::RowNotFoundOrNotUnique(
                if rows.is_empty() {
                    "no matching row found".into()
                } else {
                    "key matched more than one row".into()
                },
            ));
        };

        let mut columns = Vec::with_capacity(live_cols.len());
        let mut cells = Vec::with_capacity(live_cols.len());
        let mut total_bytes = 0usize;
        for (idx, col) in live_cols.iter().enumerate() {
            columns.push(QueryColumn {
                name: col.name.clone(),
                database_type: col.type_name.clone(),
            });
            if is_binary_type(SqlDialectKind::PostgreSql, &col.type_name) {
                let len: Option<i64> = row
                    .try_get(idx)
                    .map_err(|_| TableMutationError::UnsupportedType)?;
                cells.push(match len {
                    None => QueryCell::Null,
                    Some(n) => QueryCell::Binary {
                        byte_length: usize::try_from(n).unwrap_or(0),
                    },
                });
            } else {
                let text: Option<String> = row
                    .try_get(idx)
                    .map_err(|_| TableMutationError::UnsupportedType)?;
                match text {
                    None => cells.push(QueryCell::Null),
                    Some(value) => {
                        let cell = pg_cell_from_text(&col.type_name, &value, MAX_CELL_BYTES);
                        total_bytes = total_bytes.saturating_add(query_cell_byte_len(&cell));
                        if total_bytes > DEFAULT_RESULT_BYTES {
                            return Err(TableMutationError::ResultLimit);
                        }
                        cells.push(cell);
                    }
                }
            }
        }

        Ok(NetworkRowData { columns, cells })
    };

    let result = tokio::time::timeout(MUTATION_TIMEOUT, operation)
        .await
        .unwrap_or(Err(TableMutationError::Timeout));
    let _ = tokio::time::timeout(CLOSE_TIMEOUT, connection.close()).await;
    result
}

/// Applies a validated batch of `MySQL` table row changes in a single explicit transaction over a
/// dedicated detached connection with live schema verification, null-safe optimistic locking, and
/// strict `rows_affected == 1` assertions.
///
/// # Errors
/// Returns validation, stale-schema, concurrency-conflict, connection, database, timeout, or
/// unknown-commit errors. Any error before commit rolls back the transaction.
#[allow(clippy::too_many_lines)]
pub async fn save_network_table_changes_mysql(
    pool: &MySqlPool,
    target_database: &str,
    schema: &str,
    table: &str,
    key_columns: &[String],
    columns: &[NetworkColumnMeta],
    changes: &[NetworkTableRowChange],
) -> Result<SaveNetworkTableChangesResult, TableMutationError> {
    if target_database.trim().is_empty() {
        return Err(TableMutationError::Validation(
            "Target database name cannot be empty.".into(),
        ));
    }
    validate_table_changes(
        SqlDialectKind::MySql,
        Some(target_database),
        schema,
        table,
        key_columns,
        columns,
        changes,
    )?;

    let started = Instant::now();
    let mut connection = tokio::time::timeout(MUTATION_TIMEOUT, pool.acquire())
        .await
        .map_err(|_| TableMutationError::Timeout)?
        .map_err(|_| TableMutationError::Connection)?
        .detach();

    let mut tx_open = false;
    let mut wrote_any = false;
    let body = async {
        verify_mysql_session_database(&mut connection, target_database).await?;
        sqlx::raw_sql(
            "SET SESSION lock_wait_timeout = 5, innodb_lock_wait_timeout = 5, max_execution_time = 30000, foreign_key_checks = 1",
        )
        .execute(&mut connection)
        .await
        .map_err(|err| map_mysql_db_error(&err))?;

        // Fail closed before starting a write transaction if the target table is non-transactional.
        verify_mysql_base_table(&mut connection, schema, table, true).await?;

        sqlx::raw_sql("START TRANSACTION")
            .execute(&mut connection)
            .await
            .map_err(|err| map_mysql_db_error(&err))?;
        tx_open = true;

        let live_cols = load_live_mysql_columns(&mut connection, schema, table).await?;
        let live_specs = verify_live_mysql_schema(
            &mut connection,
            schema,
            table,
            key_columns,
            changes,
            &live_cols,
        )
        .await?;

        let mut inserted = 0usize;
        let mut updated = 0usize;
        let mut deleted = 0usize;

        for change in changes {
            let built = build_change_statement(
                SqlDialectKind::MySql,
                RenderMode::Parameterized,
                schema,
                table,
                change,
                &live_specs,
            )?;
            let mut query = sqlx::query(AssertSqlSafe(built.sql));
            for param in &built.params {
                query = bind_mysql_param(query, param);
            }
            wrote_any = true;
            let done = query
                .execute(&mut connection)
                .await
                .map_err(|err| map_mysql_db_error(&err))?;
            let affected = done.rows_affected();
            match change {
                NetworkTableRowChange::Insert { .. } => {
                    if affected != 1 {
                        return Err(TableMutationError::Database(
                            "Insert statement did not affect exactly one row.".into(),
                        ));
                    }
                    inserted += 1;
                }
                NetworkTableRowChange::Update { .. } => {
                    if affected != 1 {
                        return Err(TableMutationError::ConcurrencyConflict);
                    }
                    updated += 1;
                }
                NetworkTableRowChange::Delete { .. } => {
                    if affected != 1 {
                        return Err(TableMutationError::ConcurrencyConflict);
                    }
                    deleted += 1;
                }
            }
        }

        Ok((inserted, updated, deleted))
    };

    let outcome = match tokio::time::timeout(MUTATION_TIMEOUT, body).await {
        Ok(Ok((inserted, updated, deleted))) => {
            let commit = tokio::time::timeout(
                COMMIT_TIMEOUT,
                sqlx::raw_sql("COMMIT").execute(&mut connection),
            )
            .await;
            match commit {
                Ok(Ok(_)) => Ok(SaveNetworkTableChangesResult {
                    inserted,
                    updated,
                    deleted,
                    total_affected: inserted + updated + deleted,
                    duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                }),
                Ok(Err(err)) => {
                    if err.as_database_error().is_some() {
                        Err(map_mysql_db_error(&err))
                    } else {
                        Err(TableMutationError::OutcomeUnknown)
                    }
                }
                Err(_) => Err(TableMutationError::OutcomeUnknown),
            }
        }
        Ok(Err(err)) => {
            let rollback = if tx_open {
                Some(rollback_mysql_tx(&mut connection).await)
            } else {
                None
            };
            Err(finalize_mysql_mutation_error(
                err, tx_open, wrote_any, rollback,
            ))
        }
        Err(_) => {
            let rollback = if tx_open {
                Some(rollback_mysql_tx(&mut connection).await)
            } else {
                None
            };
            Err(finalize_mysql_mutation_error(
                TableMutationError::Timeout,
                tx_open,
                wrote_any,
                rollback,
            ))
        }
    };

    let _ = tokio::time::timeout(CLOSE_TIMEOUT, connection.close()).await;
    outcome
}

/// Applies a validated batch of `PostgreSQL` table row changes in a single explicit transaction over
/// a dedicated detached connection with live schema verification, null-safe optimistic locking, and
/// strict `rows_affected == 1` assertions.
///
/// # Errors
/// Returns validation, stale-schema, concurrency-conflict, connection, database, timeout, or
/// unknown-commit errors. Any error before commit rolls back the transaction.
#[allow(clippy::too_many_lines)]
pub async fn save_network_table_changes_postgres(
    pool: &PgPool,
    expected_database: &str,
    schema: &str,
    table: &str,
    key_columns: &[String],
    columns: &[NetworkColumnMeta],
    changes: &[NetworkTableRowChange],
) -> Result<SaveNetworkTableChangesResult, TableMutationError> {
    if expected_database.trim().is_empty() {
        return Err(TableMutationError::Validation(
            "Target database name cannot be empty.".into(),
        ));
    }
    validate_table_changes(
        SqlDialectKind::PostgreSql,
        None,
        schema,
        table,
        key_columns,
        columns,
        changes,
    )?;

    let started = Instant::now();
    let mut connection = tokio::time::timeout(MUTATION_TIMEOUT, pool.acquire())
        .await
        .map_err(|_| TableMutationError::Timeout)?
        .map_err(|_| TableMutationError::Connection)?
        .detach();

    let mut tx_open = false;
    let body = async {
        verify_pg_session_database(&mut connection, expected_database).await?;
        sqlx::raw_sql("BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '30s'")
            .execute(&mut connection)
            .await
            .map_err(|err| map_pg_db_error(&err))?;
        tx_open = true;

        let table_oid = verify_pg_base_table(&mut connection, schema, table).await?;
        let live_cols = load_live_pg_columns(&mut connection, table_oid).await?;
        let live_specs =
            verify_live_pg_schema(&mut connection, table_oid, key_columns, changes, &live_cols)
                .await?;

        let mut inserted = 0usize;
        let mut updated = 0usize;
        let mut deleted = 0usize;

        for change in changes {
            let built = build_change_statement(
                SqlDialectKind::PostgreSql,
                RenderMode::Parameterized,
                schema,
                table,
                change,
                &live_specs,
            )?;
            let mut query = sqlx::query(AssertSqlSafe(built.sql));
            for param in &built.params {
                query = bind_pg_param(query, param);
            }
            let done = query
                .execute(&mut connection)
                .await
                .map_err(|err| map_pg_db_error(&err))?;
            let affected = done.rows_affected();
            match change {
                NetworkTableRowChange::Insert { .. } => {
                    if affected != 1 {
                        return Err(TableMutationError::Database(
                            "Insert statement did not affect exactly one row.".into(),
                        ));
                    }
                    inserted += 1;
                }
                NetworkTableRowChange::Update { .. } => {
                    if affected != 1 {
                        return Err(TableMutationError::ConcurrencyConflict);
                    }
                    updated += 1;
                }
                NetworkTableRowChange::Delete { .. } => {
                    if affected != 1 {
                        return Err(TableMutationError::ConcurrencyConflict);
                    }
                    deleted += 1;
                }
            }
        }

        Ok((inserted, updated, deleted))
    };

    let outcome = match tokio::time::timeout(MUTATION_TIMEOUT, body).await {
        Ok(Ok((inserted, updated, deleted))) => {
            let commit = tokio::time::timeout(
                COMMIT_TIMEOUT,
                sqlx::raw_sql("COMMIT").execute(&mut connection),
            )
            .await;
            match commit {
                Ok(Ok(_)) => Ok(SaveNetworkTableChangesResult {
                    inserted,
                    updated,
                    deleted,
                    total_affected: inserted + updated + deleted,
                    duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                }),
                Ok(Err(err)) => {
                    if err.as_database_error().is_some() {
                        Err(map_pg_db_error(&err))
                    } else {
                        Err(TableMutationError::OutcomeUnknown)
                    }
                }
                Err(_) => Err(TableMutationError::OutcomeUnknown),
            }
        }
        Ok(Err(err)) => {
            if tx_open {
                let _ = tokio::time::timeout(
                    ROLLBACK_TIMEOUT,
                    sqlx::raw_sql("ROLLBACK").execute(&mut connection),
                )
                .await;
            }
            Err(err)
        }
        Err(_) => {
            if tx_open {
                let _ = tokio::time::timeout(
                    ROLLBACK_TIMEOUT,
                    sqlx::raw_sql("ROLLBACK").execute(&mut connection),
                )
                .await;
            }
            Err(TableMutationError::Timeout)
        }
    };

    let _ = tokio::time::timeout(CLOSE_TIMEOUT, connection.close()).await;
    outcome
}

// ---------------------------------------------------------------------------
// Live schema verification helpers
// ---------------------------------------------------------------------------

struct LiveMySqlColumn {
    name: String,
    data_type: String,
    column_type: String,
    nullable: bool,
    generated: bool,
}

async fn verify_mysql_session_database(
    connection: &mut sqlx::MySqlConnection,
    expected: &str,
) -> Result<(), TableMutationError> {
    let actual: Option<String> = sqlx::query_scalar("SELECT DATABASE()")
        .fetch_one(connection)
        .await
        .map_err(|err| map_mysql_db_error(&err))?;
    if actual.as_deref() != Some(expected) {
        return Err(TableMutationError::Validation(
            "The MySQL session is connected to a different database.".into(),
        ));
    }
    Ok(())
}

async fn verify_pg_session_database(
    connection: &mut sqlx::PgConnection,
    expected: &str,
) -> Result<(), TableMutationError> {
    let actual: Option<String> = sqlx::query_scalar("SELECT current_database()")
        .fetch_one(connection)
        .await
        .map_err(|err| map_pg_db_error(&err))?;
    if actual.as_deref() != Some(expected) {
        return Err(TableMutationError::Validation(
            "The PostgreSQL session is connected to a different database.".into(),
        ));
    }
    Ok(())
}

fn verify_live_binary_restrictions<'a>(
    dialect: SqlDialectKind,
    key_columns: &[String],
    changes: &[NetworkTableRowChange],
    live_type_for: impl Fn(&str) -> Option<&'a str>,
) -> Result<(), TableMutationError> {
    for key_col in key_columns {
        if let Some(live_type) = live_type_for(key_col)
            && is_binary_type(dialect, live_type)
        {
            return Err(TableMutationError::StaleSchema(format!(
                "Binary column \"{key_col}\" cannot be used as an editing key on the live table."
            )));
        }
    }
    for change in changes {
        match change {
            NetworkTableRowChange::Insert { fields } => {
                for field in fields {
                    if let Some(live_type) = live_type_for(&field.column)
                        && is_binary_type(dialect, live_type)
                        && !matches!(
                            field.value,
                            NetworkCellValue::Null | NetworkCellValue::Default
                        )
                    {
                        return Err(TableMutationError::StaleSchema(format!(
                            "Binary column \"{}\" cannot be edited inline on the live table.",
                            field.column
                        )));
                    }
                }
            }
            NetworkTableRowChange::Update { fields, .. } => {
                for field in fields {
                    if let Some(live_type) = live_type_for(&field.column)
                        && is_binary_type(dialect, live_type)
                        && !matches!(
                            field.value,
                            NetworkCellValue::Null | NetworkCellValue::Default
                        )
                    {
                        return Err(TableMutationError::StaleSchema(format!(
                            "Binary column \"{}\" cannot be edited inline on the live table.",
                            field.column
                        )));
                    }
                }
            }
            NetworkTableRowChange::Delete { .. } => {}
        }
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum MySqlRollbackOutcome {
    RolledBack,
    IncompleteRollbackWarning(String),
    RollbackFailed,
}

fn detect_mysql_incomplete_rollback_warning(warnings: &[(String, u64, String)]) -> Option<String> {
    warnings
        .iter()
        .find(|(_, code, _)| *code == MYSQL_WARNING_NOT_COMPLETE_ROLLBACK)
        .map(|(_, code, msg)| {
            let trimmed: String = msg.trim().chars().take(MAX_ERROR_CHARS).collect();
            if trimmed.is_empty() {
                format!("MySQL warning {code} (ER_WARNING_NOT_COMPLETE_ROLLBACK)")
            } else {
                format!("MySQL warning {code}: {trimmed}")
            }
        })
}

async fn rollback_mysql_tx(connection: &mut sqlx::MySqlConnection) -> MySqlRollbackOutcome {
    let rollback = tokio::time::timeout(
        ROLLBACK_TIMEOUT,
        sqlx::raw_sql("ROLLBACK").execute(&mut *connection),
    )
    .await;
    if !matches!(rollback, Ok(Ok(_))) {
        return MySqlRollbackOutcome::RollbackFailed;
    }

    let Ok(Ok(rows)) = tokio::time::timeout(
        ROLLBACK_TIMEOUT,
        sqlx::raw_sql("SHOW WARNINGS").fetch_all(connection),
    )
    .await
    else {
        return MySqlRollbackOutcome::RollbackFailed;
    };

    let warnings: Vec<(String, u64, String)> = rows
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
        .collect();

    if let Some(detail) = detect_mysql_incomplete_rollback_warning(&warnings) {
        MySqlRollbackOutcome::IncompleteRollbackWarning(detail)
    } else {
        MySqlRollbackOutcome::RolledBack
    }
}

fn base_failure_without_rollback_claim(err: &TableMutationError) -> String {
    match err {
        TableMutationError::ConcurrencyConflict => {
            "A row was modified or deleted by another session.".to_owned()
        }
        TableMutationError::Timeout => "The database operation timed out.".to_owned(),
        TableMutationError::Database(msg) => format!("Database operation failed: {msg}"),
        other => other.to_string(),
    }
}

fn finalize_mysql_mutation_error(
    err: TableMutationError,
    tx_open: bool,
    wrote_any: bool,
    rollback: Option<MySqlRollbackOutcome>,
) -> TableMutationError {
    if !tx_open || !wrote_any {
        return err;
    }
    match rollback {
        Some(MySqlRollbackOutcome::RolledBack) => err,
        Some(MySqlRollbackOutcome::IncompleteRollbackWarning(detail)) => {
            TableMutationError::PartialWritePossible(format!(
                "{} Rollback was incomplete ({detail}); non-transactional changes may have persisted. Refresh the table and inspect rows before retrying.",
                base_failure_without_rollback_claim(&err)
            ))
        }
        Some(MySqlRollbackOutcome::RollbackFailed) | None => {
            TableMutationError::PartialWritePossible(format!(
                "{} Automatic rollback could not be confirmed; partial changes may have persisted. Refresh the table and inspect rows before retrying.",
                base_failure_without_rollback_claim(&err)
            ))
        }
    }
}

fn validate_mysql_table_metadata(
    table_type: Option<&str>,
    engine: Option<&str>,
    transactions: Option<&str>,
    require_transactional: bool,
) -> Result<(), TableMutationError> {
    match table_type {
        Some(kind) if kind.eq_ignore_ascii_case("BASE TABLE") => {}
        Some(_) => {
            return Err(TableMutationError::StaleSchema(
                "Target object is not a base table and cannot be edited.".into(),
            ));
        }
        None => {
            return Err(TableMutationError::StaleSchema(
                "Target table no longer exists.".into(),
            ));
        }
    }

    if require_transactional && !transactions.is_some_and(|tx| tx.eq_ignore_ascii_case("YES")) {
        let engine_label = engine
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or("an unknown storage engine")
            .to_owned();
        return Err(TableMutationError::NonTransactionalTable {
            engine: engine_label,
        });
    }

    Ok(())
}

async fn verify_mysql_base_table(
    connection: &mut sqlx::MySqlConnection,
    schema: &str,
    table: &str,
    require_transactional: bool,
) -> Result<(), TableMutationError> {
    let row = sqlx::query(
        "SELECT t.TABLE_TYPE, t.ENGINE, e.TRANSACTIONS \
         FROM information_schema.TABLES t \
         LEFT JOIN information_schema.ENGINES e ON UPPER(e.ENGINE) = UPPER(t.ENGINE) \
         WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ?",
    )
    .bind(schema)
    .bind(table)
    .fetch_optional(connection)
    .await
    .map_err(|err| map_mysql_db_error(&err))?;

    let Some(row) = row else {
        return validate_mysql_table_metadata(None, None, None, require_transactional);
    };
    let table_type: Option<String> = row
        .try_get(0)
        .map_err(|_| TableMutationError::UnsupportedType)?;
    let engine: Option<String> = row
        .try_get(1)
        .map_err(|_| TableMutationError::UnsupportedType)?;
    let transactions: Option<String> = row
        .try_get(2)
        .map_err(|_| TableMutationError::UnsupportedType)?;

    validate_mysql_table_metadata(
        table_type.as_deref(),
        engine.as_deref(),
        transactions.as_deref(),
        require_transactional,
    )
}

async fn load_live_mysql_columns(
    connection: &mut sqlx::MySqlConnection,
    schema: &str,
    table: &str,
) -> Result<Vec<LiveMySqlColumn>, TableMutationError> {
    let rows = sqlx::query(
        "SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, EXTRA \
         FROM information_schema.COLUMNS \
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
         ORDER BY ORDINAL_POSITION",
    )
    .bind(schema)
    .bind(table)
    .fetch_all(connection)
    .await
    .map_err(|err| map_mysql_db_error(&err))?;

    let mut cols = Vec::with_capacity(rows.len());
    for row in rows {
        let name: String = row
            .try_get(0)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        let data_type: String = row
            .try_get(1)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        let column_type: String = row
            .try_get(2)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        let is_nullable: String = row
            .try_get(3)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        let extra: String = row
            .try_get(4)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        cols.push(LiveMySqlColumn {
            name,
            data_type,
            column_type,
            nullable: is_nullable.eq_ignore_ascii_case("YES"),
            generated: extra.to_ascii_uppercase().contains("GENERATED"),
        });
    }
    Ok(cols)
}

async fn verify_live_mysql_schema(
    connection: &mut sqlx::MySqlConnection,
    schema: &str,
    table: &str,
    key_columns: &[String],
    changes: &[NetworkTableRowChange],
    live_cols: &[LiveMySqlColumn],
) -> Result<HashMap<String, ColumnTypeSpec>, TableMutationError> {
    let live_map: HashMap<&str, &LiveMySqlColumn> = live_cols
        .iter()
        .map(|col| (col.name.as_str(), col))
        .collect();

    for key_col in key_columns {
        let live = live_map.get(key_col.as_str()).ok_or_else(|| {
            TableMutationError::StaleSchema(format!("Key column \"{key_col}\" no longer exists."))
        })?;
        if live.nullable {
            return Err(TableMutationError::StaleSchema(format!(
                "Key column \"{key_col}\" is nullable on the live table."
            )));
        }
        if live.generated {
            return Err(TableMutationError::StaleSchema(format!(
                "Key column \"{key_col}\" is a generated column on the live table."
            )));
        }
    }

    for referenced in referenced_change_columns(changes) {
        let live = live_map.get(referenced).ok_or_else(|| {
            TableMutationError::StaleSchema(format!(
                "Column \"{referenced}\" no longer exists on the live table."
            ))
        })?;
        if live.generated {
            return Err(TableMutationError::StaleSchema(format!(
                "Column \"{referenced}\" is a generated column on the live table."
            )));
        }
    }
    verify_live_binary_restrictions(SqlDialectKind::MySql, key_columns, changes, |col| {
        live_map.get(col).map(|live| live.data_type.as_str())
    })?;

    let stat_rows = sqlx::query(
        "SELECT INDEX_NAME, COLUMN_NAME \
         FROM information_schema.STATISTICS \
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND NON_UNIQUE = 0 \
         ORDER BY INDEX_NAME, SEQ_IN_INDEX",
    )
    .bind(schema)
    .bind(table)
    .fetch_all(connection)
    .await
    .map_err(|err| map_mysql_db_error(&err))?;

    let mut indexes: HashMap<String, Option<HashSet<String>>> = HashMap::new();
    for row in stat_rows {
        let index_name: String = row
            .try_get(0)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        let column_name: Option<String> = row
            .try_get(1)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        let entry = indexes
            .entry(index_name)
            .or_insert_with(|| Some(HashSet::new()));
        match column_name {
            Some(col) => {
                if let Some(set) = entry {
                    set.insert(col);
                }
            }
            None => {
                // Functional / expression unique index cannot satisfy column-based key uniqueness.
                *entry = None;
            }
        }
    }

    let expected_key_set: HashSet<String> = key_columns.iter().cloned().collect();
    let has_valid_unique_key = indexes
        .values()
        .flatten()
        .any(|cols| !cols.is_empty() && *cols == expected_key_set);
    if !has_valid_unique_key {
        return Err(TableMutationError::StaleSchema(
            "Key columns do not match any live PRIMARY KEY or UNIQUE index.".into(),
        ));
    }

    Ok(live_cols
        .iter()
        .map(|col| {
            (
                col.name.clone(),
                ColumnTypeSpec::from_live_mysql(&col.data_type),
            )
        })
        .collect())
}

struct LivePgColumn {
    name: String,
    type_name: String,
    formatted_type: String,
    nullable: bool,
    generated: bool,
}

async fn verify_pg_base_table(
    connection: &mut sqlx::PgConnection,
    schema: &str,
    table: &str,
) -> Result<i64, TableMutationError> {
    let row = sqlx::query(
        "SELECT c.oid::bigint, c.relkind::text, \
                EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhparent = c.oid) AS has_children \
         FROM pg_catalog.pg_class c \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = $1 AND c.relname = $2",
    )
    .bind(schema)
    .bind(table)
    .fetch_optional(connection)
    .await
    .map_err(|err| map_pg_db_error(&err))?;

    let Some(row) = row else {
        return Err(TableMutationError::StaleSchema(
            "Target table no longer exists.".into(),
        ));
    };
    let oid: i64 = row
        .try_get(0)
        .map_err(|_| TableMutationError::UnsupportedType)?;
    let relkind: String = row
        .try_get(1)
        .map_err(|_| TableMutationError::UnsupportedType)?;
    let has_children: bool = row
        .try_get(2)
        .map_err(|_| TableMutationError::UnsupportedType)?;

    if relkind != "r" && relkind != "p" {
        return Err(TableMutationError::StaleSchema(
            "Target object is not a base table and cannot be edited.".into(),
        ));
    }
    if relkind == "r" && has_children {
        return Err(TableMutationError::StaleSchema(
            "PostgreSQL parent tables with inherited child tables cannot be edited inline.".into(),
        ));
    }
    Ok(oid)
}

async fn load_live_pg_columns(
    connection: &mut sqlx::PgConnection,
    table_oid: i64,
) -> Result<Vec<LivePgColumn>, TableMutationError> {
    let rows = sqlx::query(
        "SELECT \
             a.attname::text, \
             t.typname::text, \
             pg_catalog.format_type(a.atttypid, -1)::text, \
             (NOT a.attnotnull), \
             (a.attgenerated <> '') \
         FROM pg_catalog.pg_attribute a \
         JOIN pg_catalog.pg_type t ON t.oid = a.atttypid \
         WHERE a.attrelid = $1::oid \
           AND a.attnum > 0 \
           AND NOT a.attisdropped \
         ORDER BY a.attnum",
    )
    .bind(table_oid)
    .fetch_all(connection)
    .await
    .map_err(|err| map_pg_db_error(&err))?;

    let mut cols = Vec::with_capacity(rows.len());
    for row in rows {
        let name: String = row
            .try_get(0)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        let type_name: String = row
            .try_get(1)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        let formatted_type: String = row
            .try_get(2)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        let nullable: bool = row
            .try_get(3)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        let generated: bool = row
            .try_get(4)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        cols.push(LivePgColumn {
            name,
            type_name,
            formatted_type,
            nullable,
            generated,
        });
    }
    Ok(cols)
}

async fn verify_live_pg_schema(
    connection: &mut sqlx::PgConnection,
    table_oid: i64,
    key_columns: &[String],
    changes: &[NetworkTableRowChange],
    live_cols: &[LivePgColumn],
) -> Result<HashMap<String, ColumnTypeSpec>, TableMutationError> {
    let live_map: HashMap<&str, &LivePgColumn> = live_cols
        .iter()
        .map(|col| (col.name.as_str(), col))
        .collect();

    for key_col in key_columns {
        let live = live_map.get(key_col.as_str()).ok_or_else(|| {
            TableMutationError::StaleSchema(format!("Key column \"{key_col}\" no longer exists."))
        })?;
        if live.nullable {
            return Err(TableMutationError::StaleSchema(format!(
                "Key column \"{key_col}\" is nullable on the live table."
            )));
        }
        if live.generated {
            return Err(TableMutationError::StaleSchema(format!(
                "Key column \"{key_col}\" is a generated column on the live table."
            )));
        }
    }

    for referenced in referenced_change_columns(changes) {
        let live = live_map.get(referenced).ok_or_else(|| {
            TableMutationError::StaleSchema(format!(
                "Column \"{referenced}\" no longer exists on the live table."
            ))
        })?;
        if live.generated {
            return Err(TableMutationError::StaleSchema(format!(
                "Column \"{referenced}\" is a generated column on the live table."
            )));
        }
    }
    verify_live_binary_restrictions(SqlDialectKind::PostgreSql, key_columns, changes, |col| {
        live_map.get(col).map(|live| live.type_name.as_str())
    })?;

    let index_rows = sqlx::query(
        "SELECT i.indexrelid::bigint, i.indnkeyatts::int4, a.attname::text \
         FROM pg_catalog.pg_index i \
         CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) \
         JOIN pg_catalog.pg_attribute a \
           ON a.attrelid = i.indrelid \
          AND a.attnum = k.attnum \
         WHERE i.indrelid = $1::oid \
           AND (i.indisprimary OR i.indisunique) \
           AND i.indisvalid \
           AND i.indisready \
           AND i.indpred IS NULL \
           AND i.indexprs IS NULL \
           AND k.ord <= i.indnkeyatts \
           AND k.attnum > 0 \
         ORDER BY i.indexrelid, k.ord",
    )
    .bind(table_oid)
    .fetch_all(connection)
    .await
    .map_err(|err| map_pg_db_error(&err))?;

    let mut indexes: HashMap<i64, (usize, HashSet<String>)> = HashMap::new();
    for row in index_rows {
        let idx_oid: i64 = row
            .try_get(0)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        let key_att_count: i32 = row
            .try_get(1)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        let col_name: String = row
            .try_get(2)
            .map_err(|_| TableMutationError::UnsupportedType)?;
        let expected_count = usize::try_from(key_att_count).unwrap_or(0);
        indexes
            .entry(idx_oid)
            .or_insert_with(|| (expected_count, HashSet::new()))
            .1
            .insert(col_name);
    }

    let expected_key_set: HashSet<String> = key_columns.iter().cloned().collect();
    let has_valid_unique_key = indexes.values().any(|(expected_count, cols)| {
        *expected_count > 0 && cols.len() == *expected_count && *cols == expected_key_set
    });
    if !has_valid_unique_key {
        return Err(TableMutationError::StaleSchema(
            "Key columns do not match any live PRIMARY KEY or non-partial UNIQUE index.".into(),
        ));
    }

    Ok(live_cols
        .iter()
        .map(|col| {
            (
                col.name.clone(),
                ColumnTypeSpec::from_live_postgres(&col.type_name, &col.formatted_type),
            )
        })
        .collect())
}

fn referenced_change_columns(changes: &[NetworkTableRowChange]) -> HashSet<&str> {
    let mut set = HashSet::new();
    for change in changes {
        match change {
            NetworkTableRowChange::Insert { fields } => {
                for field in fields {
                    set.insert(field.column.as_str());
                }
            }
            NetworkTableRowChange::Update { key, fields } => {
                for pred in key {
                    set.insert(pred.column.as_str());
                }
                for field in fields {
                    set.insert(field.column.as_str());
                }
            }
            NetworkTableRowChange::Delete {
                key,
                expected_original_fields,
            } => {
                for pred in key {
                    set.insert(pred.column.as_str());
                }
                for expected in expected_original_fields {
                    set.insert(expected.column.as_str());
                }
            }
        }
    }
    set
}

// ---------------------------------------------------------------------------
// Binding, validation, quoting, and type normalization helpers
// ---------------------------------------------------------------------------

fn bind_mysql_param<'q>(
    query: sqlx::query::Query<'q, MySql, sqlx::mysql::MySqlArguments>,
    param: &'q BoundParam,
) -> sqlx::query::Query<'q, MySql, sqlx::mysql::MySqlArguments> {
    match param {
        BoundParam::Null => query.bind(None::<String>),
        BoundParam::Bool(value) => query.bind(*value),
        BoundParam::Int(value) => query.bind(*value),
        BoundParam::UInt(value) => query.bind(*value),
        BoundParam::Text(value) => query.bind(value.as_str()),
    }
}

fn bind_pg_param<'q>(
    query: sqlx::query::Query<'q, Postgres, sqlx::postgres::PgArguments>,
    param: &'q BoundParam,
) -> sqlx::query::Query<'q, Postgres, sqlx::postgres::PgArguments> {
    match param {
        BoundParam::Null => query.bind(None::<String>),
        BoundParam::Bool(value) => query.bind(*value),
        BoundParam::Int(value) => query.bind(*value),
        BoundParam::UInt(value) => query.bind(value.to_string()),
        BoundParam::Text(value) => query.bind(value.as_str()),
    }
}

fn mysql_number_param(raw: &str) -> BoundParam {
    if !raw.contains(['.', 'e', 'E']) {
        if let Ok(value) = raw.parse::<i64>() {
            return BoundParam::Int(value);
        }
        if let Ok(value) = raw.parse::<u64>() {
            return BoundParam::UInt(value);
        }
    }
    BoundParam::Text(raw.to_owned())
}

fn validate_identifier(name: &str, label: &str) -> Result<(), TableMutationError> {
    if name.trim().is_empty() {
        return Err(TableMutationError::Validation(format!(
            "The {label} name cannot be empty."
        )));
    }
    if name.len() > MAX_IDENTIFIER_BYTES {
        return Err(TableMutationError::Validation(format!(
            "The {label} name exceeds the maximum allowed length."
        )));
    }
    if name.chars().any(|ch| ch == '\0' || ch.is_control()) {
        return Err(TableMutationError::Validation(format!(
            "The {label} name contains invalid control characters."
        )));
    }
    Ok(())
}

fn validate_type_label(database_type: &str, column: &str) -> Result<(), TableMutationError> {
    if database_type.trim().is_empty()
        || database_type.len() > MAX_IDENTIFIER_BYTES
        || database_type
            .chars()
            .any(|ch| ch == '\0' || ch.is_control())
    {
        return Err(TableMutationError::Validation(format!(
            "Column \"{column}\" has an invalid database type label."
        )));
    }
    Ok(())
}

fn validate_cell_value(
    dialect: SqlDialectKind,
    column: &str,
    database_type: &str,
    value: &NetworkCellValue,
) -> Result<(), TableMutationError> {
    let normalized_type = normalize_type_name(database_type);
    match value {
        NetworkCellValue::Null | NetworkCellValue::Default => Ok(()),
        NetworkCellValue::Boolean { .. } => {
            if !is_boolean_compatible_type(dialect, &normalized_type) {
                return Err(TableMutationError::Validation(format!(
                    "Boolean value is not valid for column \"{column}\" ({database_type})."
                )));
            }
            Ok(())
        }
        NetworkCellValue::Number { value: raw } => {
            if !is_valid_number_text(raw) {
                return Err(TableMutationError::Validation(format!(
                    "Column \"{column}\" contains an invalid numeric value."
                )));
            }
            Ok(())
        }
        NetworkCellValue::Json { value: raw } => {
            if raw.len() > MAX_MUTATION_CELL_BYTES {
                return Err(TableMutationError::Validation(format!(
                    "Column \"{column}\" exceeds the maximum editable cell size."
                )));
            }
            if raw.contains('\0') {
                return Err(TableMutationError::Validation(format!(
                    "Column \"{column}\" contains an invalid NUL byte."
                )));
            }
            serde_json::from_str::<serde_json::Value>(raw).map_err(|_| {
                TableMutationError::Validation(format!(
                    "Column \"{column}\" contains invalid JSON."
                ))
            })?;
            Ok(())
        }
        NetworkCellValue::Text { value: raw } => {
            if raw.len() > MAX_MUTATION_CELL_BYTES {
                return Err(TableMutationError::Validation(format!(
                    "Column \"{column}\" exceeds the maximum editable cell size."
                )));
            }
            if dialect == SqlDialectKind::PostgreSql && raw.contains('\0') {
                return Err(TableMutationError::Validation(format!(
                    "Column \"{column}\" contains a NUL byte unsupported by PostgreSQL text."
                )));
            }
            if is_json_type(&normalized_type) {
                serde_json::from_str::<serde_json::Value>(raw).map_err(|_| {
                    TableMutationError::Validation(format!(
                        "Column \"{column}\" contains invalid JSON."
                    ))
                })?;
            } else if is_strict_boolean_type(&normalized_type) && !is_valid_boolean_text(raw) {
                return Err(TableMutationError::Validation(format!(
                    "Column \"{column}\" contains an invalid boolean value."
                )));
            } else if is_numeric_type(&normalized_type) && !is_valid_number_text(raw) {
                return Err(TableMutationError::Validation(format!(
                    "Column \"{column}\" contains an invalid numeric value."
                )));
            }
            Ok(())
        }
    }
}

fn is_valid_number_text(raw: &str) -> bool {
    if raw.is_empty() || raw != raw.trim() || raw.len() > 128 {
        return false;
    }
    let bytes = raw.as_bytes();
    let mut i = 0usize;
    if matches!(bytes.get(i), Some(b'+' | b'-')) {
        i += 1;
    }
    let mut has_digits = false;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        has_digits = true;
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            has_digits = true;
            i += 1;
        }
    }
    if !has_digits {
        return false;
    }
    if i < bytes.len() && matches!(bytes[i], b'e' | b'E') {
        i += 1;
        if i < bytes.len() && matches!(bytes[i], b'+' | b'-') {
            i += 1;
        }
        let exp_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == exp_start {
            return false;
        }
    }
    i == bytes.len()
}

fn is_valid_boolean_text(raw: &str) -> bool {
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "true" | "false" | "t" | "f" | "1" | "0" | "yes" | "no" | "on" | "off"
    )
}

fn normalize_type_name(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    let without_params = trimmed.split('(').next().unwrap_or(&trimmed).trim();
    without_params.to_owned()
}

fn is_json_type(normalized: &str) -> bool {
    matches!(normalized, "json" | "jsonb")
}

fn is_strict_boolean_type(normalized: &str) -> bool {
    matches!(normalized, "bool" | "boolean")
}

fn is_boolean_compatible_type(dialect: SqlDialectKind, normalized: &str) -> bool {
    match dialect {
        SqlDialectKind::PostgreSql => matches!(normalized, "bool" | "boolean"),
        SqlDialectKind::MySql => matches!(
            normalized,
            "bool" | "boolean" | "tinyint" | "tinyint unsigned" | "smallint" | "int" | "integer"
        ),
    }
}

fn query_cell_byte_len(cell: &QueryCell) -> usize {
    match cell {
        QueryCell::Null
        | QueryCell::Boolean { .. }
        | QueryCell::Number { .. }
        | QueryCell::Binary { .. } => 0,
        QueryCell::Text { value, .. } => value.len(),
        QueryCell::Json { raw, value, .. } => raw
            .as_ref()
            .map_or_else(|| value.to_string().len(), String::len),
    }
}

fn is_numeric_type(normalized: &str) -> bool {
    matches!(
        normalized,
        "tinyint"
            | "tinyint unsigned"
            | "smallint"
            | "smallint unsigned"
            | "mediumint"
            | "mediumint unsigned"
            | "int"
            | "int unsigned"
            | "integer"
            | "bigint"
            | "bigint unsigned"
            | "int2"
            | "int4"
            | "int8"
            | "decimal"
            | "decimal unsigned"
            | "numeric"
            | "float"
            | "float unsigned"
            | "double"
            | "double unsigned"
            | "double precision"
            | "real"
            | "float4"
            | "float8"
            | "year"
    )
}

fn is_binary_type(dialect: SqlDialectKind, raw: &str) -> bool {
    let normalized = normalize_type_name(raw);
    match dialect {
        SqlDialectKind::PostgreSql => {
            matches!(
                normalized.as_str(),
                "bytea" | "bit" | "varbit" | "bit varying"
            )
        }
        SqlDialectKind::MySql => matches!(
            normalized.as_str(),
            "binary"
                | "varbinary"
                | "tinyblob"
                | "blob"
                | "mediumblob"
                | "longblob"
                | "bit"
                | "geometry"
                | "point"
                | "linestring"
                | "polygon"
                | "multipoint"
                | "multilinestring"
                | "multipolygon"
                | "geometrycollection"
        ),
    }
}

fn is_pg_text_compare_type(normalized: &str) -> bool {
    matches!(
        normalized,
        "json" | "xml" | "point" | "line" | "lseg" | "box" | "path" | "polygon" | "circle" | "xid"
    )
}

fn preview_pg_cast_type(normalized: &str) -> Option<String> {
    let base = normalized.strip_suffix("[]").unwrap_or(normalized);
    let is_array = normalized.ends_with("[]");
    let mapped = match base {
        "bool" | "boolean" => "boolean",
        "int2" | "smallint" => "smallint",
        "int4" | "int" | "integer" => "integer",
        "int8" | "bigint" => "bigint",
        "numeric" | "decimal" => "numeric",
        "float4" | "real" => "real",
        "float8" | "double precision" => "double precision",
        "json" => "json",
        "jsonb" => "jsonb",
        "uuid" => "uuid",
        "date" => "date",
        "time" | "time without time zone" => "time without time zone",
        "timetz" | "time with time zone" => "time with time zone",
        "timestamp" | "timestamp without time zone" => "timestamp without time zone",
        "timestamptz" | "timestamp with time zone" => "timestamp with time zone",
        "interval" => "interval",
        "inet" => "inet",
        "cidr" => "cidr",
        "macaddr" => "macaddr",
        "xml" => "xml",
        "money" => "money",
        "point" => "point",
        "line" => "line",
        "lseg" => "lseg",
        "box" => "box",
        "path" => "path",
        "polygon" => "polygon",
        "circle" => "circle",
        "xid" => "xid",
        _ => return None,
    };
    if is_array {
        Some(format!("{mapped}[]"))
    } else {
        Some(mapped.to_owned())
    }
}

fn live_pg_cast_type(type_name: &str, formatted_type: &str) -> Option<String> {
    if matches!(
        type_name,
        "text" | "varchar" | "bpchar" | "char" | "name" | "citext"
    ) {
        return None;
    }
    let trimmed = formatted_type.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("text")
        || trimmed.eq_ignore_ascii_case("character varying")
        || trimmed.eq_ignore_ascii_case("character")
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn mysql_canonical_type_name(data_type: &str, column_type: &str) -> String {
    let col_lower = column_type.trim().to_ascii_lowercase();
    if col_lower == "tinyint(1)" {
        return "BOOLEAN".to_owned();
    }
    let data_lower = data_type.trim().to_ascii_lowercase();
    if col_lower.contains("unsigned") {
        match data_lower.as_str() {
            "tinyint" => return "TINYINT UNSIGNED".to_owned(),
            "smallint" => return "SMALLINT UNSIGNED".to_owned(),
            "mediumint" => return "MEDIUMINT UNSIGNED".to_owned(),
            "int" => return "INT UNSIGNED".to_owned(),
            "bigint" => return "BIGINT UNSIGNED".to_owned(),
            _ => {}
        }
    }
    data_lower.to_ascii_uppercase()
}

fn quote_ident(dialect: SqlDialectKind, ident: &str) -> String {
    match dialect {
        SqlDialectKind::MySql => format!("`{}`", ident.replace('`', "``")),
        SqlDialectKind::PostgreSql => format!("\"{}\"", ident.replace('"', "\"\"")),
    }
}

fn quote_sql_string(dialect: SqlDialectKind, value: &str) -> String {
    match dialect {
        SqlDialectKind::MySql => {
            let escaped = value.replace('\\', "\\\\").replace('\'', "''");
            format!("'{escaped}'")
        }
        SqlDialectKind::PostgreSql => {
            let escaped = value.replace('\'', "''");
            format!("'{escaped}'")
        }
    }
}

fn map_mysql_db_error(error: &sqlx::Error) -> TableMutationError {
    if let sqlx::Error::Database(database) = error {
        if database
            .try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>()
            .is_some_and(|err| matches!(err.number(), 1205 | 3024))
        {
            return TableMutationError::Timeout;
        }
        return TableMutationError::Database(
            database.message().chars().take(MAX_ERROR_CHARS).collect(),
        );
    }
    TableMutationError::Connection
}

fn map_pg_db_error(error: &sqlx::Error) -> TableMutationError {
    if let sqlx::Error::Database(database) = error {
        if matches!(database.code().as_deref(), Some("57014" | "55P03")) {
            return TableMutationError::Timeout;
        }
        return TableMutationError::Database(
            database.message().chars().take(MAX_ERROR_CHARS).collect(),
        );
    }
    TableMutationError::Connection
}

fn map_query_error(error: QueryError) -> TableMutationError {
    match error {
        QueryError::ResultLimit => TableMutationError::ResultLimit,
        QueryError::Timeout => TableMutationError::Timeout,
        QueryError::Connection => TableMutationError::Connection,
        QueryError::Validation(msg) => TableMutationError::Validation(msg),
        QueryError::UnsupportedType => TableMutationError::UnsupportedType,
        QueryError::Database | QueryError::Cancelled | QueryError::Internal => {
            TableMutationError::Database(error.public_message())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_mysql_columns() -> Vec<NetworkColumnMeta> {
        vec![
            NetworkColumnMeta {
                name: "id".into(),
                database_type: "bigint unsigned".into(),
                nullable: false,
                generated: false,
            },
            NetworkColumnMeta {
                name: "name".into(),
                database_type: "varchar(255)".into(),
                nullable: true,
                generated: false,
            },
            NetworkColumnMeta {
                name: "amount".into(),
                database_type: "decimal(20,9)".into(),
                nullable: false,
                generated: false,
            },
            NetworkColumnMeta {
                name: "payload".into(),
                database_type: "json".into(),
                nullable: true,
                generated: false,
            },
            NetworkColumnMeta {
                name: "score".into(),
                database_type: "double".into(),
                nullable: true,
                generated: false,
            },
            NetworkColumnMeta {
                name: "active".into(),
                database_type: "boolean".into(),
                nullable: false,
                generated: false,
            },
            NetworkColumnMeta {
                name: "full_label".into(),
                database_type: "varchar(255)".into(),
                nullable: true,
                generated: true,
            },
        ]
    }

    fn sample_pg_columns() -> Vec<NetworkColumnMeta> {
        vec![
            NetworkColumnMeta {
                name: "id".into(),
                database_type: "int8".into(),
                nullable: false,
                generated: false,
            },
            NetworkColumnMeta {
                name: "name".into(),
                database_type: "text".into(),
                nullable: true,
                generated: false,
            },
            NetworkColumnMeta {
                name: "amount".into(),
                database_type: "numeric".into(),
                nullable: false,
                generated: false,
            },
            NetworkColumnMeta {
                name: "raw_json".into(),
                database_type: "json".into(),
                nullable: true,
                generated: false,
            },
            NetworkColumnMeta {
                name: "meta_jsonb".into(),
                database_type: "jsonb".into(),
                nullable: true,
                generated: false,
            },
            NetworkColumnMeta {
                name: "active".into(),
                database_type: "bool".into(),
                nullable: false,
                generated: false,
            },
            NetworkColumnMeta {
                name: "computed".into(),
                database_type: "text".into(),
                nullable: true,
                generated: true,
            },
        ]
    }

    fn sample_update_id_1() -> NetworkTableRowChange {
        NetworkTableRowChange::Update {
            key: vec![NetworkKeyPredicate {
                column: "id".into(),
                database_type: "bigint unsigned".into(),
                value: NetworkCellValue::Number {
                    value: "18446744073709551615".into(),
                },
            }],
            fields: vec![NetworkFieldUpdate {
                column: "name".into(),
                database_type: "varchar(255)".into(),
                value: NetworkCellValue::Text {
                    value: "O'Brien \\ test".into(),
                },
                original_value: Some(NetworkCellValue::Null),
                skip_optimistic_check: false,
            }],
        }
    }

    #[test]
    fn serde_round_trip_uses_exact_camel_case_contract() {
        let change = NetworkTableRowChange::Delete {
            key: vec![NetworkKeyPredicate {
                column: "id".into(),
                database_type: "int8".into(),
                value: NetworkCellValue::Number { value: "42".into() },
            }],
            expected_original_fields: vec![NetworkExpectedField {
                column: "name".into(),
                database_type: "text".into(),
                value: NetworkCellValue::Null,
            }],
        };
        let json = serde_json::to_value(&change).unwrap();
        assert_eq!(json["kind"], "delete");
        assert!(json.get("expectedOriginalFields").is_some());
        assert_eq!(json["key"][0]["databaseType"], "int8");
        assert_eq!(json["key"][0]["value"]["kind"], "number");
        assert_eq!(json["expectedOriginalFields"][0]["value"]["kind"], "null");
        let parsed: NetworkTableRowChange = serde_json::from_value(json).unwrap();
        assert_eq!(parsed, change);
    }

    #[test]
    fn validation_rejects_empty_and_oversized_batches() {
        let cols = sample_mysql_columns();
        let keys = vec!["id".to_owned()];

        let empty_err = validate_table_changes(
            SqlDialectKind::MySql,
            Some("app"),
            "app",
            "orders",
            &keys,
            &cols,
            &[],
        )
        .unwrap_err();
        assert!(matches!(empty_err, TableMutationError::Validation(_)));

        let too_many: Vec<NetworkTableRowChange> = (0..=NETWORK_TABLE_CHANGE_LIMIT)
            .map(|_| sample_update_id_1())
            .collect();
        let limit_err = validate_table_changes(
            SqlDialectKind::MySql,
            Some("app"),
            "app",
            "orders",
            &keys,
            &cols,
            &too_many,
        )
        .unwrap_err();
        assert!(matches!(limit_err, TableMutationError::Validation(_)));
    }

    #[test]
    fn validation_rejects_cross_db_nul_and_null_or_default_in_key() {
        let cols = sample_mysql_columns();
        let keys = vec!["id".to_owned()];

        assert!(
            validate_table_changes(
                SqlDialectKind::MySql,
                Some("app"),
                "other_db",
                "orders",
                &keys,
                &cols,
                &[sample_update_id_1()],
            )
            .is_err()
        );
        assert!(
            validate_table_changes(
                SqlDialectKind::MySql,
                Some("app"),
                "app",
                "ord\0ers",
                &keys,
                &cols,
                &[sample_update_id_1()],
            )
            .is_err()
        );

        for invalid_key_val in [NetworkCellValue::Null, NetworkCellValue::Default] {
            let change = NetworkTableRowChange::Delete {
                key: vec![NetworkKeyPredicate {
                    column: "id".into(),
                    database_type: "bigint".into(),
                    value: invalid_key_val,
                }],
                expected_original_fields: vec![],
            };
            assert!(
                validate_table_changes(
                    SqlDialectKind::MySql,
                    Some("app"),
                    "app",
                    "orders",
                    &keys,
                    &cols,
                    &[change],
                )
                .is_err()
            );
        }
    }

    #[test]
    fn validation_rejects_generated_cols_and_invalid_json_number_boolean_payloads() {
        let cols = sample_mysql_columns();
        let keys = vec!["id".to_owned()];

        let invalid_changes = [
            NetworkTableRowChange::Update {
                key: vec![NetworkKeyPredicate {
                    column: "id".into(),
                    database_type: "bigint unsigned".into(),
                    value: NetworkCellValue::Number { value: "1".into() },
                }],
                fields: vec![NetworkFieldUpdate {
                    column: "full_label".into(),
                    database_type: "varchar(255)".into(),
                    value: NetworkCellValue::Text { value: "x".into() },
                    original_value: None,
                    skip_optimistic_check: true,
                }],
            },
            NetworkTableRowChange::Insert {
                fields: vec![NetworkInsertField {
                    column: "payload".into(),
                    database_type: "json".into(),
                    value: NetworkCellValue::Json {
                        value: "{not-json".into(),
                    },
                }],
            },
            NetworkTableRowChange::Insert {
                fields: vec![NetworkInsertField {
                    column: "amount".into(),
                    database_type: "decimal(20,9)".into(),
                    value: NetworkCellValue::Number {
                        value: "12.34 OR 1=1".into(),
                    },
                }],
            },
            NetworkTableRowChange::Insert {
                fields: vec![NetworkInsertField {
                    column: "active".into(),
                    database_type: "boolean".into(),
                    value: NetworkCellValue::Text {
                        value: "maybe".into(),
                    },
                }],
            },
        ];

        for change in invalid_changes {
            assert!(
                validate_table_changes(
                    SqlDialectKind::MySql,
                    Some("app"),
                    "app",
                    "orders",
                    &keys,
                    &cols,
                    &[change],
                )
                .is_err()
            );
        }
    }

    #[test]
    fn mysql_preview_uses_null_safe_equals_json_cast_default_and_exact_numbers() {
        let cols = sample_mysql_columns();
        let keys = vec!["id".to_owned()];
        let insert = NetworkTableRowChange::Insert {
            fields: vec![
                NetworkInsertField {
                    column: "id".into(),
                    database_type: "bigint unsigned".into(),
                    value: NetworkCellValue::Default,
                },
                NetworkInsertField {
                    column: "amount".into(),
                    database_type: "decimal(20,9)".into(),
                    value: NetworkCellValue::Number {
                        value: "1234567890.123456789".into(),
                    },
                },
                NetworkInsertField {
                    column: "payload".into(),
                    database_type: "json".into(),
                    value: NetworkCellValue::Json {
                        value: r#"{"k":"v's"}"#.into(),
                    },
                },
            ],
        };
        let update = NetworkTableRowChange::Update {
            key: vec![NetworkKeyPredicate {
                column: "id".into(),
                database_type: "bigint unsigned".into(),
                value: NetworkCellValue::Number {
                    value: "18446744073709551615".into(),
                },
            }],
            fields: vec![
                NetworkFieldUpdate {
                    column: "name".into(),
                    database_type: "varchar(255)".into(),
                    value: NetworkCellValue::Text {
                        value: "O'Brien \\ 1".into(),
                    },
                    original_value: Some(NetworkCellValue::Null),
                    skip_optimistic_check: false,
                },
                NetworkFieldUpdate {
                    column: "payload".into(),
                    database_type: "json".into(),
                    value: NetworkCellValue::Json {
                        value: r#"{"a":2}"#.into(),
                    },
                    original_value: Some(NetworkCellValue::Json {
                        value: r#"{"a":1}"#.into(),
                    }),
                    skip_optimistic_check: false,
                },
                NetworkFieldUpdate {
                    column: "score".into(),
                    database_type: "double".into(),
                    value: NetworkCellValue::Number {
                        value: "3.14".into(),
                    },
                    original_value: Some(NetworkCellValue::Number {
                        value: "2.71".into(),
                    }),
                    skip_optimistic_check: true,
                },
            ],
        };

        let preview = preview_network_table_changes(
            SqlDialectKind::MySql,
            "app",
            "orders`2026",
            &keys,
            &cols,
            &[insert, update],
        )
        .unwrap();

        assert_eq!(
            (
                preview.insert_count,
                preview.update_count,
                preview.delete_count
            ),
            (1, 1, 0)
        );
        assert_eq!(
            preview.statements[0],
            "INSERT INTO `app`.`orders``2026` (`id`, `amount`, `payload`) VALUES (DEFAULT, 1234567890.123456789, CAST('{\"k\":\"v''s\"}' AS JSON));"
        );
        assert_eq!(
            preview.statements[1],
            "UPDATE `app`.`orders``2026` SET `name` = 'O''Brien \\\\ 1', `payload` = CAST('{\"a\":2}' AS JSON), `score` = 3.14 WHERE `id` = 18446744073709551615 AND `name` <=> NULL AND `payload` <=> CAST('{\"a\":1}' AS JSON);"
        );
    }

    #[test]
    fn mysql_delete_preview_uses_is_null_for_json_and_null_safe_equals_for_other_columns() {
        let cols = sample_mysql_columns();
        let keys = vec!["id".to_owned()];
        let delete = NetworkTableRowChange::Delete {
            key: vec![NetworkKeyPredicate {
                column: "id".into(),
                database_type: "bigint unsigned".into(),
                value: NetworkCellValue::Number { value: "99".into() },
            }],
            expected_original_fields: vec![
                NetworkExpectedField {
                    column: "name".into(),
                    database_type: "varchar(255)".into(),
                    value: NetworkCellValue::Null,
                },
                NetworkExpectedField {
                    column: "payload".into(),
                    database_type: "json".into(),
                    value: NetworkCellValue::Null,
                },
            ],
        };
        let preview = preview_network_table_changes(
            SqlDialectKind::MySql,
            "app",
            "orders`2026",
            &keys,
            &cols,
            &[delete],
        )
        .unwrap();
        assert_eq!(preview.delete_count, 1);
        assert_eq!(
            preview.statements[0],
            "DELETE FROM `app`.`orders``2026` WHERE `id` = 99 AND `name` <=> NULL AND `payload` IS NULL;"
        );
    }

    #[test]
    fn postgres_preview_uses_is_not_distinct_from_and_json_text_cast() {
        let cols = sample_pg_columns();
        let keys = vec!["id".to_owned()];
        let changes = vec![
            NetworkTableRowChange::Insert {
                fields: vec![
                    NetworkInsertField {
                        column: "id".into(),
                        database_type: "int8".into(),
                        value: NetworkCellValue::Default,
                    },
                    NetworkInsertField {
                        column: "amount".into(),
                        database_type: "numeric".into(),
                        value: NetworkCellValue::Number {
                            value: "9876543210.000001".into(),
                        },
                    },
                    NetworkInsertField {
                        column: "active".into(),
                        database_type: "bool".into(),
                        value: NetworkCellValue::Boolean { value: true },
                    },
                ],
            },
            NetworkTableRowChange::Update {
                key: vec![NetworkKeyPredicate {
                    column: "id".into(),
                    database_type: "int8".into(),
                    value: NetworkCellValue::Number {
                        value: "9223372036854775807".into(),
                    },
                }],
                fields: vec![
                    NetworkFieldUpdate {
                        column: "name".into(),
                        database_type: "text".into(),
                        value: NetworkCellValue::Text {
                            value: "Alice's \"Order\"".into(),
                        },
                        original_value: Some(NetworkCellValue::Null),
                        skip_optimistic_check: false,
                    },
                    NetworkFieldUpdate {
                        column: "raw_json".into(),
                        database_type: "json".into(),
                        value: NetworkCellValue::Json {
                            value: r#"{"v":2}"#.into(),
                        },
                        original_value: Some(NetworkCellValue::Json {
                            value: r#"{"v":1}"#.into(),
                        }),
                        skip_optimistic_check: false,
                    },
                    NetworkFieldUpdate {
                        column: "meta_jsonb".into(),
                        database_type: "jsonb".into(),
                        value: NetworkCellValue::Json {
                            value: r#"{"b":true}"#.into(),
                        },
                        original_value: Some(NetworkCellValue::Json {
                            value: r#"{"b":false}"#.into(),
                        }),
                        skip_optimistic_check: false,
                    },
                ],
            },
        ];

        let preview = preview_network_table_changes(
            SqlDialectKind::PostgreSql,
            "public",
            "my\"orders",
            &keys,
            &cols,
            &changes,
        )
        .unwrap();

        assert_eq!(
            preview.statements[0],
            "INSERT INTO \"public\".\"my\"\"orders\" (\"id\", \"amount\", \"active\") VALUES (DEFAULT, 9876543210.000001, TRUE);"
        );
        assert_eq!(
            preview.statements[1],
            "UPDATE \"public\".\"my\"\"orders\" SET \"name\" = 'Alice''s \"Order\"', \"raw_json\" = '{\"v\":2}'::json, \"meta_jsonb\" = '{\"b\":true}'::jsonb WHERE \"id\" = 9223372036854775807 AND \"name\" IS NOT DISTINCT FROM NULL AND \"raw_json\"::text IS NOT DISTINCT FROM '{\"v\":1}'::text AND \"meta_jsonb\" IS NOT DISTINCT FROM '{\"b\":false}'::jsonb;"
        );
    }

    #[test]
    fn mysql_parameterized_placeholder_counts_match_bound_parameters() {
        let mysql_specs: HashMap<String, ColumnTypeSpec> = sample_mysql_columns()
            .into_iter()
            .map(|c| {
                (
                    c.name,
                    ColumnTypeSpec::from_preview_meta(SqlDialectKind::MySql, &c.database_type),
                )
            })
            .collect();

        let insert = NetworkTableRowChange::Insert {
            fields: vec![
                NetworkInsertField {
                    column: "id".into(),
                    database_type: "bigint unsigned".into(),
                    value: NetworkCellValue::Default,
                },
                NetworkInsertField {
                    column: "name".into(),
                    database_type: "varchar(255)".into(),
                    value: NetworkCellValue::Text {
                        value: "hello".into(),
                    },
                },
                NetworkInsertField {
                    column: "payload".into(),
                    database_type: "json".into(),
                    value: NetworkCellValue::Json {
                        value: r#"{"x":1}"#.into(),
                    },
                },
            ],
        };
        let built_insert = build_change_statement(
            SqlDialectKind::MySql,
            RenderMode::Parameterized,
            "app",
            "orders",
            &insert,
            &mysql_specs,
        )
        .unwrap();
        assert_eq!(
            built_insert.sql.matches('?').count(),
            built_insert.params.len()
        );
        assert_eq!(built_insert.params.len(), 2);

        let built_update = build_change_statement(
            SqlDialectKind::MySql,
            RenderMode::Parameterized,
            "app",
            "orders",
            &sample_update_id_1(),
            &mysql_specs,
        )
        .unwrap();
        assert_eq!(
            built_update.sql.matches('?').count(),
            built_update.params.len()
        );
        assert_eq!(built_update.params.len(), 3);
        assert_eq!(built_update.params[2], BoundParam::Null);

        let delete = NetworkTableRowChange::Delete {
            key: vec![NetworkKeyPredicate {
                column: "id".into(),
                database_type: "bigint unsigned".into(),
                value: NetworkCellValue::Number { value: "5".into() },
            }],
            expected_original_fields: vec![
                NetworkExpectedField {
                    column: "name".into(),
                    database_type: "varchar(255)".into(),
                    value: NetworkCellValue::Text {
                        value: "old".into(),
                    },
                },
                NetworkExpectedField {
                    column: "payload".into(),
                    database_type: "json".into(),
                    value: NetworkCellValue::Null,
                },
            ],
        };
        let built_delete = build_change_statement(
            SqlDialectKind::MySql,
            RenderMode::Parameterized,
            "app",
            "orders",
            &delete,
            &mysql_specs,
        )
        .unwrap();
        assert_eq!(
            built_delete.sql.matches('?').count(),
            built_delete.params.len()
        );
        assert_eq!(built_delete.params.len(), 2);
        assert!(built_delete.sql.contains("`payload` IS NULL"));
    }

    #[test]
    fn postgres_parameterized_placeholder_counts_match_bound_parameters() {
        let pg_specs: HashMap<String, ColumnTypeSpec> = sample_pg_columns()
            .into_iter()
            .map(|c| {
                (
                    c.name,
                    ColumnTypeSpec::from_preview_meta(SqlDialectKind::PostgreSql, &c.database_type),
                )
            })
            .collect();

        let pg_update = NetworkTableRowChange::Update {
            key: vec![NetworkKeyPredicate {
                column: "id".into(),
                database_type: "int8".into(),
                value: NetworkCellValue::Number { value: "7".into() },
            }],
            fields: vec![
                NetworkFieldUpdate {
                    column: "name".into(),
                    database_type: "text".into(),
                    value: NetworkCellValue::Null,
                    original_value: Some(NetworkCellValue::Text {
                        value: "before".into(),
                    }),
                    skip_optimistic_check: false,
                },
                NetworkFieldUpdate {
                    column: "raw_json".into(),
                    database_type: "json".into(),
                    value: NetworkCellValue::Json {
                        value: r#"{"k":2}"#.into(),
                    },
                    original_value: Some(NetworkCellValue::Null),
                    skip_optimistic_check: false,
                },
            ],
        };
        let built_pg = build_change_statement(
            SqlDialectKind::PostgreSql,
            RenderMode::Parameterized,
            "public",
            "orders",
            &pg_update,
            &pg_specs,
        )
        .unwrap();
        assert_eq!(built_pg.params.len(), 5);
        for idx in 1..=built_pg.params.len() {
            assert!(
                built_pg.sql.contains(&format!("${idx}")),
                "missing ${idx} in {}",
                built_pg.sql
            );
        }
        assert!(
            built_pg
                .sql
                .contains("\"raw_json\"::text IS NOT DISTINCT FROM $5::text")
        );
    }

    #[test]
    fn postgres_rejects_boolean_on_smallint_while_mysql_accepts_tinyint_boolean() {
        let pg_cols = vec![
            NetworkColumnMeta {
                name: "id".into(),
                database_type: "int8".into(),
                nullable: false,
                generated: false,
            },
            NetworkColumnMeta {
                name: "flags".into(),
                database_type: "smallint".into(),
                nullable: false,
                generated: false,
            },
        ];
        let pg_insert = NetworkTableRowChange::Insert {
            fields: vec![NetworkInsertField {
                column: "flags".into(),
                database_type: "smallint".into(),
                value: NetworkCellValue::Boolean { value: true },
            }],
        };
        assert!(matches!(
            validate_table_changes(
                SqlDialectKind::PostgreSql,
                None,
                "public",
                "items",
                &["id".into()],
                &pg_cols,
                &[pg_insert],
            ),
            Err(TableMutationError::Validation(_))
        ));

        let mysql_cols = vec![
            NetworkColumnMeta {
                name: "id".into(),
                database_type: "bigint".into(),
                nullable: false,
                generated: false,
            },
            NetworkColumnMeta {
                name: "active".into(),
                database_type: "tinyint(1)".into(),
                nullable: false,
                generated: false,
            },
        ];
        let mysql_insert = NetworkTableRowChange::Insert {
            fields: vec![NetworkInsertField {
                column: "active".into(),
                database_type: "tinyint(1)".into(),
                value: NetworkCellValue::Boolean { value: true },
            }],
        };
        assert!(
            validate_table_changes(
                SqlDialectKind::MySql,
                Some("app"),
                "app",
                "items",
                &["id".into()],
                &mysql_cols,
                &[mysql_insert],
            )
            .is_ok()
        );
    }

    #[test]
    fn live_binary_restriction_helper_blocks_binary_keys_and_inline_writes() {
        let mut live_pg = HashMap::new();
        live_pg.insert("id", "int8");
        live_pg.insert("bin_key", "bytea");
        live_pg.insert("flags_bits", "varbit");

        // Binary key column must be rejected even if client metadata lied.
        let key_err = verify_live_binary_restrictions(
            SqlDialectKind::PostgreSql,
            &["bin_key".into()],
            &[],
            |col| live_pg.get(col).copied(),
        );
        assert!(matches!(key_err, Err(TableMutationError::StaleSchema(_))));

        // Non-null / non-default write to live binary column must be rejected.
        let write_binary = NetworkTableRowChange::Update {
            key: vec![NetworkKeyPredicate {
                column: "id".into(),
                database_type: "int8".into(),
                value: NetworkCellValue::Number { value: "1".into() },
            }],
            fields: vec![NetworkFieldUpdate {
                column: "flags_bits".into(),
                database_type: "text".into(),
                value: NetworkCellValue::Text {
                    value: "1010".into(),
                },
                original_value: None,
                skip_optimistic_check: true,
            }],
        };
        let write_err = verify_live_binary_restrictions(
            SqlDialectKind::PostgreSql,
            &["id".into()],
            &[write_binary],
            |col| live_pg.get(col).copied(),
        );
        assert!(matches!(write_err, Err(TableMutationError::StaleSchema(_))));

        // Setting a live binary column to NULL or DEFAULT is allowed.
        let clear_binary = NetworkTableRowChange::Insert {
            fields: vec![
                NetworkInsertField {
                    column: "flags_bits".into(),
                    database_type: "varbit".into(),
                    value: NetworkCellValue::Null,
                },
                NetworkInsertField {
                    column: "bin_key".into(),
                    database_type: "bytea".into(),
                    value: NetworkCellValue::Default,
                },
            ],
        };
        assert!(
            verify_live_binary_restrictions(
                SqlDialectKind::PostgreSql,
                &["id".into()],
                &[clear_binary],
                |col| live_pg.get(col).copied(),
            )
            .is_ok()
        );

        // PG bit/varbit/bit varying are aligned as binary types.
        for ty in ["bytea", "bit(4)", "varbit(8)", "bit varying(16)"] {
            assert!(
                is_binary_type(SqlDialectKind::PostgreSql, ty),
                "expected PG binary type {ty}"
            );
        }
    }

    #[test]
    fn postgres_geometric_and_xid_columns_use_text_is_not_distinct_from() {
        let cols = vec![
            NetworkColumnMeta {
                name: "id".into(),
                database_type: "int8".into(),
                nullable: false,
                generated: false,
            },
            NetworkColumnMeta {
                name: "location".into(),
                database_type: "point".into(),
                nullable: true,
                generated: false,
            },
            NetworkColumnMeta {
                name: "bounds".into(),
                database_type: "polygon".into(),
                nullable: true,
                generated: false,
            },
            NetworkColumnMeta {
                name: "area".into(),
                database_type: "circle".into(),
                nullable: true,
                generated: false,
            },
        ];
        let update = NetworkTableRowChange::Update {
            key: vec![NetworkKeyPredicate {
                column: "id".into(),
                database_type: "int8".into(),
                value: NetworkCellValue::Number { value: "10".into() },
            }],
            fields: vec![
                NetworkFieldUpdate {
                    column: "location".into(),
                    database_type: "point".into(),
                    value: NetworkCellValue::Text {
                        value: "(1,2)".into(),
                    },
                    original_value: Some(NetworkCellValue::Text {
                        value: "(0,0)".into(),
                    }),
                    skip_optimistic_check: false,
                },
                NetworkFieldUpdate {
                    column: "bounds".into(),
                    database_type: "polygon".into(),
                    value: NetworkCellValue::Text {
                        value: "((0,0),(1,1),(1,0))".into(),
                    },
                    original_value: Some(NetworkCellValue::Null),
                    skip_optimistic_check: false,
                },
                NetworkFieldUpdate {
                    column: "area".into(),
                    database_type: "circle".into(),
                    value: NetworkCellValue::Text {
                        value: "<(0,0),5>".into(),
                    },
                    original_value: Some(NetworkCellValue::Text {
                        value: "<(0,0),1>".into(),
                    }),
                    skip_optimistic_check: false,
                },
            ],
        };
        let preview = preview_network_table_changes(
            SqlDialectKind::PostgreSql,
            "public",
            "shapes",
            &["id".into()],
            &cols,
            &[update],
        )
        .unwrap();
        assert_eq!(
            preview.statements[0],
            "UPDATE \"public\".\"shapes\" SET \"location\" = '(1,2)'::point, \"bounds\" = '((0,0),(1,1),(1,0))'::polygon, \"area\" = '<(0,0),5>'::circle WHERE \"id\" = 10 AND \"location\"::text IS NOT DISTINCT FROM '(0,0)'::text AND \"bounds\"::text IS NOT DISTINCT FROM NULL AND \"area\"::text IS NOT DISTINCT FROM '<(0,0),1>'::text;"
        );

        for pg_type in [
            "point", "line", "lseg", "box", "path", "polygon", "circle", "xid",
        ] {
            assert!(is_pg_text_compare_type(pg_type), "expected {pg_type}");
            assert!(!is_binary_type(SqlDialectKind::PostgreSql, pg_type));
        }
    }

    #[test]
    fn query_cell_byte_len_uses_post_truncation_size() {
        let truncated = pg_cell_from_text("text", &"é".repeat(1_000), 64);
        assert!(query_cell_byte_len(&truncated) <= 64);
        assert_eq!(query_cell_byte_len(&QueryCell::Null), 0);
        assert_eq!(
            query_cell_byte_len(&QueryCell::Binary { byte_length: 999 }),
            0
        );
    }

    #[test]
    fn mysql_table_metadata_validation_fails_closed_for_non_transactional_engines() {
        assert!(
            validate_mysql_table_metadata(Some("BASE TABLE"), Some("InnoDB"), Some("YES"), true)
                .is_ok()
        );
        assert!(
            validate_mysql_table_metadata(Some("base table"), Some("InnoDB"), Some("yes"), true)
                .is_ok()
        );

        let myisam =
            validate_mysql_table_metadata(Some("BASE TABLE"), Some("MyISAM"), Some("NO"), true)
                .unwrap_err();
        assert!(matches!(
            myisam,
            TableMutationError::NonTransactionalTable { ref engine } if engine == "MyISAM"
        ));
        assert!(myisam.to_string().contains("MyISAM"));
        assert!(myisam.to_string().contains("InnoDB"));
        assert_eq!(
            myisam.audit_message(),
            "Target table uses a non-transactional storage engine."
        );

        let memory =
            validate_mysql_table_metadata(Some("BASE TABLE"), Some("MEMORY"), Some("NO"), true)
                .unwrap_err();
        assert!(matches!(
            memory,
            TableMutationError::NonTransactionalTable { ref engine } if engine == "MEMORY"
        ));

        // Unknown / NULL TRANSACTIONS must fail closed when writes require transactions.
        let unknown_tx =
            validate_mysql_table_metadata(Some("BASE TABLE"), Some("CustomEngine"), None, true)
                .unwrap_err();
        assert!(matches!(
            unknown_tx,
            TableMutationError::NonTransactionalTable { ref engine } if engine == "CustomEngine"
        ));

        let unknown_engine =
            validate_mysql_table_metadata(Some("BASE TABLE"), None, None, true).unwrap_err();
        assert!(matches!(
            unknown_engine,
            TableMutationError::NonTransactionalTable { ref engine } if engine == "an unknown storage engine"
        ));

        // Read-only single-row fetch still works on MyISAM base tables.
        assert!(
            validate_mysql_table_metadata(Some("BASE TABLE"), Some("MyISAM"), Some("NO"), false)
                .is_ok()
        );

        // Non-base tables and missing tables still return StaleSchema.
        assert!(matches!(
            validate_mysql_table_metadata(Some("VIEW"), None, None, true),
            Err(TableMutationError::StaleSchema(_))
        ));
        assert!(matches!(
            validate_mysql_table_metadata(None, None, None, true),
            Err(TableMutationError::StaleSchema(_))
        ));
    }

    #[test]
    fn mysql_rollback_warning_1196_and_rollback_failure_report_partial_write_honestly() {
        let warnings = vec![
            ("Note".to_owned(), 1003u64, "unrelated note".to_owned()),
            (
                "Warning".to_owned(),
                1196u64,
                "Some non-transactional changed tables couldn't be rolled back".to_owned(),
            ),
        ];
        let detected = detect_mysql_incomplete_rollback_warning(&warnings).unwrap();
        assert!(detected.contains("1196"));
        assert!(detected.contains("non-transactional"));
        assert_eq!(
            detect_mysql_incomplete_rollback_warning(&[(
                "Note".to_owned(),
                1003u64,
                "other".to_owned()
            )]),
            None
        );

        // Clean rollback keeps the original ConcurrencyConflict error intact.
        let clean = finalize_mysql_mutation_error(
            TableMutationError::ConcurrencyConflict,
            true,
            true,
            Some(MySqlRollbackOutcome::RolledBack),
        );
        assert!(matches!(clean, TableMutationError::ConcurrencyConflict));

        // Warning 1196 MUST NOT claim all changes were rolled back.
        let partial = finalize_mysql_mutation_error(
            TableMutationError::ConcurrencyConflict,
            true,
            true,
            Some(MySqlRollbackOutcome::IncompleteRollbackWarning(detected)),
        );
        assert!(matches!(
            partial,
            TableMutationError::PartialWritePossible(_)
        ));
        assert!(
            !partial
                .to_string()
                .contains("All changes in this batch were rolled back")
        );
        assert!(partial.to_string().contains("1196"));
        assert!(partial.to_string().contains("incomplete"));
        assert_eq!(
            partial.audit_message(),
            "Operation failed; rollback incomplete or unconfirmed (partial write possible)."
        );

        // Rollback failure after timeout MUST NOT claim all changes were rolled back.
        let failed_rb = finalize_mysql_mutation_error(
            TableMutationError::Timeout,
            true,
            true,
            Some(MySqlRollbackOutcome::RollbackFailed),
        );
        assert!(matches!(
            failed_rb,
            TableMutationError::PartialWritePossible(_)
        ));
        assert!(
            !failed_rb
                .to_string()
                .contains("all changes were rolled back")
        );
        assert!(
            failed_rb
                .to_string()
                .contains("partial changes may have persisted")
        );

        // Errors before any write ran stay intact even if rollback failed.
        let pre_write = finalize_mysql_mutation_error(
            TableMutationError::StaleSchema("dropped column".into()),
            true,
            false,
            Some(MySqlRollbackOutcome::RollbackFailed),
        );
        assert!(matches!(pre_write, TableMutationError::StaleSchema(_)));
    }
}
