//! Deterministic View (`PostgreSQL`, `MySQL`, `SQLite`) and Routine (`PostgreSQL`, `MySQL`)
//! DDL validation, rendering, and execution.
//!
//! All network DDL runs with explicit database-identity checks (`SELECT current_database()` /
//! `SELECT DATABASE()`), bounded timeouts, single-statement injection guards, and non-prepared
//! text protocol (`sqlx::raw_sql`) where required to avoid `MySQL` Error 1295 (`ER_UNSUPPORTED_PS`).

use std::{fmt::Write as _, time::Duration};

use serde::{Deserialize, Serialize};
use sqlparser::{
    ast::Statement,
    dialect::{MySqlDialect, PostgreSqlDialect, SQLiteDialect},
    parser::Parser,
};
use sqlx::{AssertSqlSafe, Connection as _, MySqlPool, PgPool, Row as _};

use crate::{
    guard::{validate_read_only_mysql, validate_read_only_postgres, validate_read_only_sqlite},
    schema_ddl::{DdlError, WIRE_TIMEOUT, after_dispatch, database_error},
    sql_risk::{SqlDialectKind, contains_mysql_executable_comment, split_sql_statements},
};

const MAX_DDL_SQL_BYTES: usize = 256 * 1024;
const MAX_MYSQL_IDENTIFIER_CHARS: usize = 64;
const MAX_GENERIC_IDENTIFIER_CHARS: usize = 128;
const MAX_DEFINER_USER_CHARS: usize = 80;
const MAX_DEFINER_HOST_CHARS: usize = 255;
const MAX_COMMENT_BYTES: usize = 4 * 1024;
const MAX_SIGNATURE_BYTES: usize = 4 * 1024;
const SETUP_TIMEOUT: Duration = Duration::from_secs(5);
const COMMIT_TIMEOUT: Duration = Duration::from_secs(5);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

const fn default_true() -> bool {
    true
}

fn deserialize_bool_default_true<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<bool>::deserialize(deserializer).map(|value| value.unwrap_or(true))
}

/// Risk level assigned to a generated object DDL action.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ObjectDdlRiskLevel {
    Medium,
    High,
}

/// Deterministically rendered DDL ready for preview or execution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltObjectDdl {
    pub statements: Vec<String>,
    pub risk_level: ObjectDdlRiskLevel,
    pub summary: String,
    /// When true, the single statement must execute outside an explicit transaction block
    /// (e.g., `PostgreSQL` `REFRESH MATERIALIZED VIEW CONCURRENTLY`).
    #[serde(default)]
    pub outside_transaction: bool,
    /// Non-fatal post-execution warnings (e.g., `MySQL` routine-level grant loss reminders).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

impl BuiltObjectDdl {
    /// Joins statements into a deterministic preview string for confirmation and audit logs.
    #[must_use]
    pub fn combined_preview(&self) -> String {
        self.statements.join(";\n")
    }
}

/// Structured specification for creating or replacing a database view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewSpec {
    pub schema: String,
    pub name: String,
    #[serde(alias = "query")]
    pub select_sql: String,
    #[serde(default)]
    pub materialized: bool,
    #[serde(
        default = "default_true",
        deserialize_with = "deserialize_bool_default_true"
    )]
    pub with_data: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub algorithm: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definer: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "securityType"
    )]
    pub sql_security: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_option: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub security_invoker: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub security_barrier: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

/// Supported view DDL actions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ViewDdlAction {
    #[serde(rename_all = "camelCase")]
    Create { spec: ViewSpec },
    #[serde(rename_all = "camelCase")]
    Replace { spec: ViewSpec },
    #[serde(rename_all = "camelCase")]
    Drop {
        schema: String,
        name: String,
        #[serde(default)]
        materialized: bool,
        #[serde(default)]
        cascade: bool,
    },
    #[serde(rename_all = "camelCase")]
    RefreshMaterialized {
        schema: String,
        name: String,
        #[serde(default)]
        concurrently: bool,
    },
}

/// Stored routine category (`FUNCTION` or `PROCEDURE`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RoutineKind {
    Function,
    Procedure,
}

impl RoutineKind {
    #[must_use]
    pub const fn as_sql(self) -> &'static str {
        match self {
            Self::Function => "FUNCTION",
            Self::Procedure => "PROCEDURE",
        }
    }

    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Function => "function",
            Self::Procedure => "procedure",
        }
    }
}

/// Supported stored routine DDL actions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RoutineDdlAction {
    #[serde(rename_all = "camelCase")]
    Create {
        routine_kind: RoutineKind,
        schema: String,
        name: String,
        #[serde(alias = "sql")]
        ddl_sql: String,
    },
    #[serde(rename_all = "camelCase")]
    Replace {
        routine_kind: RoutineKind,
        schema: String,
        name: String,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            alias = "identityArguments"
        )]
        existing_signature: Option<String>,
        #[serde(alias = "sql")]
        ddl_sql: String,
    },
    /// Metadata-only `MySQL` `ALTER PROCEDURE` / `ALTER FUNCTION` that updates characteristics
    /// (`SQL SECURITY`, data access, `COMMENT`) atomically while preserving routine-level grants.
    #[serde(rename_all = "camelCase")]
    AlterCharacteristics {
        routine_kind: RoutineKind,
        schema: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sql_security: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sql_data_access: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        comment: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Drop {
        routine_kind: RoutineKind,
        schema: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        identity_arguments: Option<String>,
        #[serde(default)]
        cascade: bool,
    },
}

// ---------------------------------------------------------------------------
// View DDL builders
// ---------------------------------------------------------------------------

/// Validates and deterministically renders `PostgreSQL` view or materialized view DDL.
///
/// # Errors
/// Returns [`DdlError::Validation`] if identifiers, options, or the `SELECT` body are invalid.
pub fn build_postgres_view_ddl(action: &ViewDdlAction) -> Result<BuiltObjectDdl, DdlError> {
    match action {
        ViewDdlAction::Create { spec } => build_pg_create_or_replace_view(spec, false),
        ViewDdlAction::Replace { spec } => build_pg_create_or_replace_view(spec, true),
        ViewDdlAction::Drop {
            schema,
            name,
            materialized,
            cascade,
        } => {
            validate_identifier(schema, "View schema", MAX_GENERIC_IDENTIFIER_CHARS)?;
            validate_identifier(name, "View name", MAX_GENERIC_IDENTIFIER_CHARS)?;
            let qualified = format!(
                "{}.{}",
                quote_double_ident(schema),
                quote_double_ident(name)
            );
            let kind = if *materialized {
                "MATERIALIZED VIEW"
            } else {
                "VIEW"
            };
            let cascade_sql = if *cascade { " CASCADE" } else { "" };
            Ok(BuiltObjectDdl {
                statements: vec![format!("DROP {kind} {qualified}{cascade_sql}")],
                risk_level: ObjectDdlRiskLevel::High,
                summary: format!(
                    "Drop PostgreSQL {} {schema}.{name}",
                    if *materialized {
                        "materialized view"
                    } else {
                        "view"
                    }
                ),
                outside_transaction: false,
                warnings: Vec::new(),
            })
        }
        ViewDdlAction::RefreshMaterialized {
            schema,
            name,
            concurrently,
        } => {
            validate_identifier(schema, "View schema", MAX_GENERIC_IDENTIFIER_CHARS)?;
            validate_identifier(name, "View name", MAX_GENERIC_IDENTIFIER_CHARS)?;
            let qualified = format!(
                "{}.{}",
                quote_double_ident(schema),
                quote_double_ident(name)
            );
            let mode = if *concurrently { "CONCURRENTLY " } else { "" };
            Ok(BuiltObjectDdl {
                statements: vec![format!("REFRESH MATERIALIZED VIEW {mode}{qualified}")],
                risk_level: ObjectDdlRiskLevel::Medium,
                summary: format!(
                    "Refresh PostgreSQL materialized view {schema}.{name}{}",
                    if *concurrently { " concurrently" } else { "" }
                ),
                outside_transaction: *concurrently,
                warnings: Vec::new(),
            })
        }
    }
}

fn build_pg_create_or_replace_view(
    spec: &ViewSpec,
    is_replace: bool,
) -> Result<BuiltObjectDdl, DdlError> {
    validate_identifier(&spec.schema, "View schema", MAX_GENERIC_IDENTIFIER_CHARS)?;
    validate_identifier(&spec.name, "View name", MAX_GENERIC_IDENTIFIER_CHARS)?;
    let select_sql = validate_postgres_view_select(&spec.select_sql)?;
    let qualified = format!(
        "{}.{}",
        quote_double_ident(&spec.schema),
        quote_double_ident(&spec.name)
    );

    let mut statements = Vec::new();
    if spec.materialized {
        if is_replace {
            return Err(DdlError::Validation(
                "PostgreSQL does not support CREATE OR REPLACE MATERIALIZED VIEW. Drop and recreate the materialized view, or refresh its data instead."
                    .into(),
            ));
        }
        if spec.security_invoker.is_some() || spec.security_barrier.is_some() {
            return Err(DdlError::Validation(
                "PostgreSQL materialized views do not support security_invoker or security_barrier options."
                    .into(),
            ));
        }
        if normalize_check_option(spec.check_option.as_deref())?.is_some() {
            return Err(DdlError::Validation(
                "PostgreSQL materialized views do not support WITH CHECK OPTION.".into(),
            ));
        }
        let data_clause = if spec.with_data {
            "WITH DATA"
        } else {
            "WITH NO DATA"
        };
        statements.push(format!(
            "CREATE MATERIALIZED VIEW {qualified} AS\n{select_sql}\n{data_clause}"
        ));
    } else {
        let mut with_opts = Vec::new();
        if let Some(invoker) = spec.security_invoker {
            with_opts.push(format!("security_invoker = {invoker}"));
        }
        if let Some(barrier) = spec.security_barrier {
            with_opts.push(format!("security_barrier = {barrier}"));
        }
        let check_clause = normalize_check_option(spec.check_option.as_deref())?;
        let verb = if is_replace {
            "CREATE OR REPLACE VIEW"
        } else {
            "CREATE VIEW"
        };
        let mut ddl = format!("{verb} {qualified}");
        if !with_opts.is_empty() {
            let _ = write!(ddl, " WITH ({})", with_opts.join(", "));
        }
        let _ = write!(ddl, " AS\n{select_sql}");
        if let Some(check) = check_clause {
            let _ = write!(ddl, "\nWITH {check} CHECK OPTION");
        }
        statements.push(ddl);
    }

    if let Some(comment) = spec.comment.as_deref() {
        validate_comment_text(comment, "View comment")?;
        let target_kind = if spec.materialized {
            "MATERIALIZED VIEW"
        } else {
            "VIEW"
        };
        if comment.is_empty() {
            if is_replace {
                statements.push(format!("COMMENT ON {target_kind} {qualified} IS NULL"));
            }
        } else {
            statements.push(format!(
                "COMMENT ON {target_kind} {qualified} IS {}",
                quote_pg_string(comment)
            ));
        }
    }

    let summary = format!(
        "{} PostgreSQL {} {}.{}",
        if is_replace { "Replace" } else { "Create" },
        if spec.materialized {
            "materialized view"
        } else {
            "view"
        },
        spec.schema,
        spec.name
    );

    Ok(BuiltObjectDdl {
        statements,
        risk_level: ObjectDdlRiskLevel::Medium,
        summary,
        outside_transaction: false,
        warnings: Vec::new(),
    })
}

/// Validates and deterministically renders `MySQL` view DDL.
///
/// # Errors
/// Returns [`DdlError::Validation`] or [`DdlError::MySqlComment`] on invalid identifiers,
/// cross-database targets, unsupported options, or unsafe `SELECT` bodies.
pub fn build_mysql_view_ddl(
    database: &str,
    action: &ViewDdlAction,
) -> Result<BuiltObjectDdl, DdlError> {
    validate_mysql_identifier(database, "Target database")?;
    match action {
        ViewDdlAction::Create { spec } => build_mysql_create_or_replace_view(database, spec, false),
        ViewDdlAction::Replace { spec } => build_mysql_create_or_replace_view(database, spec, true),
        ViewDdlAction::Drop {
            schema,
            name,
            materialized,
            ..
        } => {
            if *materialized {
                return Err(DdlError::Validation(
                    "MySQL does not support materialized views.".into(),
                ));
            }
            validate_mysql_target_object(database, schema, name, "View")?;
            let qualified = format!(
                "{}.{}",
                quote_backtick_ident(schema),
                quote_backtick_ident(name)
            );
            Ok(BuiltObjectDdl {
                statements: vec![format!("DROP VIEW {qualified}")],
                risk_level: ObjectDdlRiskLevel::High,
                summary: format!("Drop MySQL view {schema}.{name}"),
                outside_transaction: false,
                warnings: Vec::new(),
            })
        }
        ViewDdlAction::RefreshMaterialized { .. } => Err(DdlError::Validation(
            "MySQL does not support materialized views.".into(),
        )),
    }
}

fn build_mysql_create_or_replace_view(
    database: &str,
    spec: &ViewSpec,
    is_replace: bool,
) -> Result<BuiltObjectDdl, DdlError> {
    if spec.materialized {
        return Err(DdlError::Validation(
            "MySQL does not support materialized views.".into(),
        ));
    }
    validate_mysql_target_object(database, &spec.schema, &spec.name, "View")?;
    let select_sql = validate_mysql_view_select(&spec.select_sql)?;
    let algorithm = normalize_mysql_view_algorithm(spec.algorithm.as_deref())?;
    let definer = format_mysql_definer(spec.definer.as_deref())?;
    let sql_security = normalize_mysql_sql_security(spec.sql_security.as_deref())?;
    let check_option = normalize_check_option(spec.check_option.as_deref())?;

    let mut ddl = String::from(if is_replace {
        "CREATE OR REPLACE"
    } else {
        "CREATE"
    });
    if let Some(alg) = algorithm {
        let _ = write!(ddl, " ALGORITHM = {alg}");
    }
    if let Some(def) = definer {
        let _ = write!(ddl, " {def}");
    }
    if let Some(sec) = sql_security {
        let _ = write!(ddl, " SQL SECURITY {sec}");
    }
    let qualified = format!(
        "{}.{}",
        quote_backtick_ident(&spec.schema),
        quote_backtick_ident(&spec.name)
    );
    let _ = write!(ddl, " VIEW {qualified} AS\n{select_sql}");
    if let Some(check) = check_option {
        let _ = write!(ddl, "\nWITH {check} CHECK OPTION");
    }

    if split_sql_statements(SqlDialectKind::MySql, &ddl).len() != 1 {
        return Err(DdlError::Validation(
            "View definition must form exactly one MySQL statement.".into(),
        ));
    }

    Ok(BuiltObjectDdl {
        statements: vec![ddl],
        risk_level: ObjectDdlRiskLevel::Medium,
        summary: format!(
            "{} MySQL view {}.{}",
            if is_replace { "Replace" } else { "Create" },
            spec.schema,
            spec.name
        ),
        outside_transaction: false,
        warnings: Vec::new(),
    })
}

/// Validates and deterministically renders `SQLite` view DDL.
///
/// # Errors
/// Returns [`DdlError::Validation`] if schema is not `main`, identifiers are invalid,
/// materialized views are requested, or the `SELECT` body is not a single read-only query.
pub fn build_sqlite_view_ddl(action: &ViewDdlAction) -> Result<BuiltObjectDdl, DdlError> {
    match action {
        ViewDdlAction::Create { spec } => build_sqlite_create_or_replace_view(spec, false),
        ViewDdlAction::Replace { spec } => build_sqlite_create_or_replace_view(spec, true),
        ViewDdlAction::Drop {
            schema,
            name,
            materialized,
            ..
        } => {
            if *materialized {
                return Err(DdlError::Validation(
                    "SQLite does not support materialized views.".into(),
                ));
            }
            validate_sqlite_view_target(schema, name)?;
            Ok(BuiltObjectDdl {
                statements: vec![format!("DROP VIEW \"main\".{}", quote_double_ident(name))],
                risk_level: ObjectDdlRiskLevel::High,
                summary: format!("Drop SQLite view main.{name}"),
                outside_transaction: false,
                warnings: Vec::new(),
            })
        }
        ViewDdlAction::RefreshMaterialized { .. } => Err(DdlError::Validation(
            "SQLite does not support materialized views.".into(),
        )),
    }
}

fn build_sqlite_create_or_replace_view(
    spec: &ViewSpec,
    is_replace: bool,
) -> Result<BuiltObjectDdl, DdlError> {
    if spec.materialized {
        return Err(DdlError::Validation(
            "SQLite does not support materialized views.".into(),
        ));
    }
    validate_sqlite_view_target(&spec.schema, &spec.name)?;
    let select_sql = validate_sqlite_view_select(&spec.select_sql)?;
    let qualified = format!("\"main\".{}", quote_double_ident(&spec.name));
    let mut statements = Vec::new();
    if is_replace {
        statements.push(format!("DROP VIEW IF EXISTS {qualified}"));
    }
    statements.push(format!("CREATE VIEW {qualified} AS\n{select_sql}"));
    Ok(BuiltObjectDdl {
        statements,
        risk_level: ObjectDdlRiskLevel::Medium,
        summary: format!(
            "{} SQLite view main.{}",
            if is_replace { "Replace" } else { "Create" },
            spec.name
        ),
        outside_transaction: false,
        warnings: Vec::new(),
    })
}

// ---------------------------------------------------------------------------
// Routine DDL builders
// ---------------------------------------------------------------------------

/// Validates and renders `PostgreSQL` stored function or procedure DDL.
///
/// # Errors
/// Returns [`DdlError::Validation`] if the SQL is not a single valid `CREATE [OR REPLACE] FUNCTION|PROCEDURE`
/// statement or if a `DROP` signature fails validation.
pub fn build_postgres_routine_ddl(action: &RoutineDdlAction) -> Result<BuiltObjectDdl, DdlError> {
    match action {
        RoutineDdlAction::Create {
            routine_kind,
            schema,
            name,
            ddl_sql,
        }
        | RoutineDdlAction::Replace {
            routine_kind,
            schema,
            name,
            ddl_sql,
            ..
        } => {
            let is_replace = matches!(action, RoutineDdlAction::Replace { .. });
            validate_identifier(schema, "Routine schema", MAX_GENERIC_IDENTIFIER_CHARS)?;
            let expected_bare_name = strip_routine_args(name);
            validate_identifier(
                expected_bare_name,
                "Routine name",
                MAX_GENERIC_IDENTIFIER_CHARS,
            )?;
            let (statement, (parsed_schema, _parsed_name)) =
                validate_postgres_routine_create_sql(*routine_kind, expected_bare_name, ddl_sql)?;
            if let Some(sql_schema) = parsed_schema
                && !sql_schema.eq_ignore_ascii_case(schema)
            {
                return Err(DdlError::Validation(format!(
                    "Routine DDL targets schema `{sql_schema}`, which does not match the selected schema `{schema}`."
                )));
            }
            Ok(BuiltObjectDdl {
                statements: vec![statement],
                risk_level: ObjectDdlRiskLevel::Medium,
                summary: format!(
                    "{} PostgreSQL {} {schema}.{name}",
                    if is_replace { "Replace" } else { "Create" },
                    routine_kind.label()
                ),
                outside_transaction: false,
                warnings: Vec::new(),
            })
        }
        RoutineDdlAction::AlterCharacteristics { .. } => Err(DdlError::Validation(
            "PostgreSQL routines update atomically via CREATE OR REPLACE and do not use MySQL AlterCharacteristics."
                .into(),
        )),
        RoutineDdlAction::Drop {
            routine_kind,
            schema,
            name,
            signature,
            identity_arguments,
            cascade,
        } => {
            validate_identifier(schema, "Routine schema", MAX_GENERIC_IDENTIFIER_CHARS)?;
            let (validated_sig, display_sig) = resolve_pg_drop_signature(
                name,
                signature.as_deref(),
                identity_arguments.as_deref(),
            )?;
            let cascade_sql = if *cascade { " CASCADE" } else { "" };
            let ddl = format!(
                "DROP {} {}.{validated_sig}{cascade_sql}",
                routine_kind.as_sql(),
                quote_double_ident(schema)
            );
            if split_sql_statements(SqlDialectKind::PostgreSql, &ddl).len() != 1 {
                return Err(DdlError::Validation(
                    "Routine DROP signature must form exactly one PostgreSQL statement.".into(),
                ));
            }
            Ok(BuiltObjectDdl {
                statements: vec![ddl],
                risk_level: ObjectDdlRiskLevel::High,
                summary: format!(
                    "Drop PostgreSQL {} {schema}.{display_sig}",
                    routine_kind.label()
                ),
                outside_transaction: false,
                warnings: Vec::new(),
            })
        }
    }
}

/// Validates and renders `MySQL` stored function or procedure DDL.
///
/// # Errors
/// Returns [`DdlError::Validation`] or [`DdlError::MySqlComment`] on invalid SQL, unbalanced
/// compound blocks, multiple statements, executable comments, or cross-database targets.
#[allow(clippy::too_many_lines)]
pub fn build_mysql_routine_ddl(
    database: &str,
    action: &RoutineDdlAction,
) -> Result<BuiltObjectDdl, DdlError> {
    validate_mysql_identifier(database, "Target database")?;
    match action {
        RoutineDdlAction::Create {
            routine_kind,
            schema,
            name,
            ddl_sql,
        } => {
            let expected_bare_name = strip_routine_args(name);
            validate_mysql_target_object(database, schema, expected_bare_name, "Routine")?;
            let (statement, _parsed_target) = validate_mysql_routine_create_sql(
                database,
                *routine_kind,
                expected_bare_name,
                ddl_sql,
            )?;
            Ok(BuiltObjectDdl {
                statements: vec![statement],
                risk_level: ObjectDdlRiskLevel::Medium,
                summary: format!(
                    "Create MySQL {} {schema}.{expected_bare_name}",
                    routine_kind.label()
                ),
                outside_transaction: false,
                warnings: Vec::new(),
            })
        }
        RoutineDdlAction::Replace {
            routine_kind,
            schema,
            name,
            ddl_sql,
            ..
        } => {
            let expected_bare_name = strip_routine_args(name);
            validate_mysql_target_object(database, schema, expected_bare_name, "Routine")?;
            let (statement, _parsed_target) = validate_mysql_routine_create_sql(
                database,
                *routine_kind,
                expected_bare_name,
                ddl_sql,
            )?;
            let drop_stmt = format!(
                "DROP {} IF EXISTS {}.{}",
                routine_kind.as_sql(),
                quote_backtick_ident(schema),
                quote_backtick_ident(expected_bare_name)
            );
            Ok(BuiltObjectDdl {
                statements: vec![drop_stmt, statement],
                // Rebuilding a MySQL routine requires DROP + CREATE with implicit commit and
                // revokes routine-level EXECUTE / ALTER ROUTINE grants, so escalate to High.
                risk_level: ObjectDdlRiskLevel::High,
                summary: format!(
                    "Replace MySQL {} {schema}.{expected_bare_name}",
                    routine_kind.label()
                ),
                outside_transaction: false,
                warnings: Vec::new(),
            })
        }
        RoutineDdlAction::AlterCharacteristics {
            routine_kind,
            schema,
            name,
            sql_security,
            sql_data_access,
            comment,
        } => {
            let expected_bare_name = strip_routine_args(name);
            validate_mysql_target_object(database, schema, expected_bare_name, "Routine")?;
            let mut clauses = Vec::new();
            if let Some(access) = normalize_mysql_routine_data_access(sql_data_access.as_deref())? {
                clauses.push(access.to_owned());
            }
            if let Some(sec) = normalize_mysql_sql_security(sql_security.as_deref())? {
                clauses.push(format!("SQL SECURITY {sec}"));
            }
            if let Some(comment_text) = comment.as_deref() {
                validate_comment_text(comment_text, "Routine comment")?;
                reject_nul_and_mysql_exec_comments(comment_text, "Routine comment")?;
                clauses.push(format!("COMMENT {}", quote_mysql_string(comment_text)));
            }
            if clauses.is_empty() {
                return Err(DdlError::Validation(
                    "At least one routine characteristic (SQL SECURITY, data access, or COMMENT) must be provided for ALTER."
                        .into(),
                ));
            }
            let alter_stmt = format!(
                "ALTER {} {}.{} {}",
                routine_kind.as_sql(),
                quote_backtick_ident(schema),
                quote_backtick_ident(expected_bare_name),
                clauses.join(" ")
            );
            if split_sql_statements(SqlDialectKind::MySql, &alter_stmt).len() != 1 {
                return Err(DdlError::Validation(
                    "Routine ALTER statement must form exactly one MySQL statement.".into(),
                ));
            }
            Ok(BuiltObjectDdl {
                statements: vec![alter_stmt],
                risk_level: ObjectDdlRiskLevel::Medium,
                summary: format!(
                    "Alter MySQL {} {schema}.{expected_bare_name} characteristics",
                    routine_kind.label()
                ),
                outside_transaction: false,
                warnings: Vec::new(),
            })
        }
        RoutineDdlAction::Drop {
            routine_kind,
            schema,
            name,
            ..
        } => {
            validate_mysql_target_object(database, schema, name, "Routine")?;
            let drop_stmt = format!(
                "DROP {} {}.{}",
                routine_kind.as_sql(),
                quote_backtick_ident(schema),
                quote_backtick_ident(name)
            );
            Ok(BuiltObjectDdl {
                statements: vec![drop_stmt],
                risk_level: ObjectDdlRiskLevel::High,
                summary: format!("Drop MySQL {} {schema}.{name}", routine_kind.label()),
                outside_transaction: false,
                warnings: Vec::new(),
            })
        }
    }
}

// ---------------------------------------------------------------------------
// Network executors
// ---------------------------------------------------------------------------

/// Executes a `PostgreSQL` view or materialized view DDL action.
///
/// Ordinary view create/replace/drop and non-concurrent materialized view refresh run inside one
/// explicit `BEGIN ... COMMIT` transaction after verifying `SELECT current_database()`.
/// `REFRESH MATERIALIZED VIEW CONCURRENTLY` runs on a detached connection outside a transaction.
///
/// # Errors
/// Returns validation, database, timeout, or unknown-outcome errors.
pub async fn execute_postgres_view_ddl(
    pool: &PgPool,
    database: &str,
    action: &ViewDdlAction,
) -> Result<BuiltObjectDdl, DdlError> {
    let built = build_postgres_view_ddl(action)?;
    execute_postgres_built_ddl(pool, database, &built).await?;
    Ok(built)
}

/// Executes a `MySQL` view DDL action over the non-prepared text protocol on a detached connection.
///
/// # Errors
/// Returns validation, database, timeout, or unknown-outcome errors.
pub async fn execute_mysql_view_ddl(
    pool: &MySqlPool,
    database: &str,
    action: &ViewDdlAction,
) -> Result<BuiltObjectDdl, DdlError> {
    let built = build_mysql_view_ddl(database, action)?;
    execute_mysql_built_ddl(pool, database, &built).await?;
    Ok(built)
}

/// Executes a `PostgreSQL` routine DDL action inside one explicit `BEGIN ... COMMIT` transaction
/// after verifying `SELECT current_database()`.
///
/// # Errors
/// Returns validation, database, timeout, or unknown-outcome errors.
pub async fn execute_postgres_routine_ddl(
    pool: &PgPool,
    database: &str,
    action: &RoutineDdlAction,
) -> Result<BuiltObjectDdl, DdlError> {
    let built = build_postgres_routine_ddl(action)?;
    execute_postgres_built_ddl(pool, database, &built).await?;
    Ok(built)
}

/// Executes a `MySQL` routine DDL action over the non-prepared text protocol on a detached
/// connection (avoiding `MySQL` Error 1295 `ER_UNSUPPORTED_PS`).
///
/// For `RoutineDdlAction::Replace`, captures a live `SHOW CREATE` backup and inspects
/// `mysql.procs_priv` (best-effort) before running `DROP`, attempts best-effort restoration if
/// `CREATE` fails, and populates `BuiltObjectDdl::warnings` if routine-level grants existed or
/// could not be verified.
///
/// # Errors
/// Returns validation, database, timeout, or unknown-outcome errors.
pub async fn execute_mysql_routine_ddl(
    pool: &MySqlPool,
    database: &str,
    action: &RoutineDdlAction,
) -> Result<BuiltObjectDdl, DdlError> {
    let mut built = build_mysql_routine_ddl(database, action)?;
    if let RoutineDdlAction::Replace {
        routine_kind,
        schema,
        name,
        ..
    } = action
    {
        execute_mysql_routine_replace(
            pool,
            database,
            *routine_kind,
            schema,
            strip_routine_args(name),
            &mut built,
        )
        .await?;
    } else {
        execute_mysql_built_ddl(pool, database, &built).await?;
    }
    Ok(built)
}

async fn execute_postgres_built_ddl(
    pool: &PgPool,
    database: &str,
    built: &BuiltObjectDdl,
) -> Result<(), DdlError> {
    if built.outside_transaction {
        let mut conn = tokio::time::timeout(SETUP_TIMEOUT, pool.acquire())
            .await
            .map_err(|_| DdlError::Timeout)?
            .map_err(|error| database_error(&error))?
            .detach();
        let actual_database: Option<String> = tokio::time::timeout(
            SETUP_TIMEOUT,
            sqlx::query_scalar("SELECT current_database()").fetch_one(&mut conn),
        )
        .await
        .map_err(|_| DdlError::Timeout)?
        .map_err(|error| database_error(&error))?;
        if actual_database.as_deref() != Some(database) {
            drop(conn);
            return Err(DdlError::Validation(
                "The PostgreSQL session is connected to a different database.".into(),
            ));
        }
        tokio::time::timeout(
            SETUP_TIMEOUT,
            sqlx::raw_sql("SET lock_timeout = '5s'; SET statement_timeout = '30s'")
                .execute(&mut conn),
        )
        .await
        .map_err(|_| DdlError::Timeout)?
        .map_err(|error| database_error(&error))?;
        let mut final_result = Ok(());
        for statement in &built.statements {
            let outcome = tokio::time::timeout(
                WIRE_TIMEOUT,
                sqlx::raw_sql(AssertSqlSafe(statement.clone())).execute(&mut conn),
            )
            .await;
            match outcome {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => {
                    final_result = Err(after_dispatch(&error));
                    break;
                }
                Err(_) => {
                    final_result = Err(DdlError::OutcomeUnknown);
                    break;
                }
            }
        }
        if final_result.is_ok() {
            let _ = tokio::time::timeout(CLOSE_TIMEOUT, conn.close()).await;
        } else {
            drop(conn);
        }
        return final_result;
    }

    let mut tx = tokio::time::timeout(SETUP_TIMEOUT, pool.begin())
        .await
        .map_err(|_| DdlError::Timeout)?
        .map_err(|error| database_error(&error))?;
    let actual_database: Option<String> = tokio::time::timeout(
        SETUP_TIMEOUT,
        sqlx::query_scalar("SELECT current_database()").fetch_one(&mut *tx),
    )
    .await
    .map_err(|_| DdlError::Timeout)?
    .map_err(|error| database_error(&error))?;
    if actual_database.as_deref() != Some(database) {
        return Err(DdlError::Validation(
            "The PostgreSQL session is connected to a different database.".into(),
        ));
    }
    tokio::time::timeout(
        SETUP_TIMEOUT,
        sqlx::query("SET LOCAL lock_timeout = '5s'").execute(&mut *tx),
    )
    .await
    .map_err(|_| DdlError::Timeout)?
    .map_err(|error| database_error(&error))?;
    tokio::time::timeout(
        SETUP_TIMEOUT,
        sqlx::query("SET LOCAL statement_timeout = '30s'").execute(&mut *tx),
    )
    .await
    .map_err(|_| DdlError::Timeout)?
    .map_err(|error| database_error(&error))?;

    for statement in &built.statements {
        tokio::time::timeout(
            WIRE_TIMEOUT,
            sqlx::raw_sql(AssertSqlSafe(statement.clone())).execute(&mut *tx),
        )
        .await
        .map_err(|_| DdlError::Timeout)?
        .map_err(|error| database_error(&error))?;
    }

    tokio::time::timeout(COMMIT_TIMEOUT, tx.commit())
        .await
        .map_err(|_| DdlError::OutcomeUnknown)?
        .map_err(|error| after_dispatch(&error))
}

async fn execute_mysql_built_ddl(
    pool: &MySqlPool,
    database: &str,
    built: &BuiltObjectDdl,
) -> Result<(), DdlError> {
    let mut conn = tokio::time::timeout(SETUP_TIMEOUT, pool.acquire())
        .await
        .map_err(|_| DdlError::Timeout)?
        .map_err(|error| database_error(&error))?
        .detach();
    let actual_database: Option<String> = tokio::time::timeout(
        SETUP_TIMEOUT,
        sqlx::query_scalar("SELECT DATABASE()").fetch_one(&mut conn),
    )
    .await
    .map_err(|_| DdlError::Timeout)?
    .map_err(|error| database_error(&error))?;
    if actual_database.as_deref() != Some(database) {
        drop(conn);
        return Err(DdlError::Validation(
            "The MySQL session is connected to a different database.".into(),
        ));
    }
    tokio::time::timeout(
        SETUP_TIMEOUT,
        sqlx::raw_sql(
            "SET SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(REPLACE(CONCAT(',', @@SESSION.sql_mode, ','), ',ANSI_QUOTES,', ','), ',NO_BACKSLASH_ESCAPES,', ',')), lock_wait_timeout = 5, innodb_lock_wait_timeout = 5",
        )
        .execute(&mut conn),
    )
    .await
    .map_err(|_| DdlError::Timeout)?
    .map_err(|error| database_error(&error))?;

    let mut final_result = Ok(());
    for statement in &built.statements {
        // Use raw_sql (TEXT protocol), never prepared statements, to avoid MySQL Error 1295.
        let outcome = tokio::time::timeout(
            WIRE_TIMEOUT,
            sqlx::raw_sql(AssertSqlSafe(statement.clone())).execute(&mut conn),
        )
        .await;
        match outcome {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => {
                final_result = Err(after_dispatch(&error));
                break;
            }
            Err(_) => {
                final_result = Err(DdlError::OutcomeUnknown);
                break;
            }
        }
    }
    if final_result.is_ok() {
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, conn.close()).await;
    } else {
        drop(conn);
    }
    final_result
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum MysqlRoutineGrantsInspection {
    NoneFound,
    ExistingGrants(Vec<String>),
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum MysqlRestoreOutcome {
    Restored,
    RestoreFailed {
        restore_error: String,
        backup_sql: String,
    },
    NoBackupAvailable,
}

fn build_mysql_replace_grants_warning(
    routine_kind: RoutineKind,
    schema: &str,
    bare_name: &str,
    inspection: &MysqlRoutineGrantsInspection,
) -> Option<String> {
    let label = routine_kind.label();
    match inspection {
        MysqlRoutineGrantsInspection::NoneFound => None,
        MysqlRoutineGrantsInspection::ExistingGrants(grantees) => Some(format!(
            "MySQL rebuilt {label} `{schema}`.`{bare_name}` via DROP + CREATE, which revokes routine-level grants. Previous grants existed for: {}. Re-apply EXECUTE / ALTER ROUTINE privileges as needed.",
            grantees.join(", ")
        )),
        MysqlRoutineGrantsInspection::Unavailable => Some(format!(
            "MySQL rebuilt {label} `{schema}`.`{bare_name}` via DROP + CREATE, which revokes routine-level grants. Could not read mysql.procs_priv to verify existing privileges; review and re-apply EXECUTE / ALTER ROUTINE grants if callers depend on them."
        )),
    }
}

fn format_mysql_replace_create_failure(
    create_err: &DdlError,
    restore_outcome: MysqlRestoreOutcome,
) -> DdlError {
    let create_msg = create_err.to_string();
    match restore_outcome {
        MysqlRestoreOutcome::Restored => DdlError::Database(format!(
            "{create_msg} The original routine was restored from the pre-drop SHOW CREATE backup, but routine-level EXECUTE / ALTER ROUTINE grants may need to be re-applied."
        )),
        MysqlRestoreOutcome::RestoreFailed {
            restore_error,
            backup_sql,
        } => DdlError::Database(format!(
            "{create_msg} The previous routine was dropped and automatic restoration from backup also failed ({restore_error}). Backup definition captured before DROP:\n{backup_sql}"
        )),
        MysqlRestoreOutcome::NoBackupAvailable => DdlError::Database(format!(
            "{create_msg} The previous routine was dropped and no SHOW CREATE backup was available to restore it."
        )),
    }
}

async fn open_verified_mysql_ddl_connection(
    pool: &MySqlPool,
    database: &str,
) -> Result<sqlx::MySqlConnection, DdlError> {
    let mut conn = tokio::time::timeout(SETUP_TIMEOUT, pool.acquire())
        .await
        .map_err(|_| DdlError::Timeout)?
        .map_err(|error| database_error(&error))?
        .detach();
    let actual_database: Option<String> = tokio::time::timeout(
        SETUP_TIMEOUT,
        sqlx::query_scalar("SELECT DATABASE()").fetch_one(&mut conn),
    )
    .await
    .map_err(|_| DdlError::Timeout)?
    .map_err(|error| database_error(&error))?;
    if actual_database.as_deref() != Some(database) {
        drop(conn);
        return Err(DdlError::Validation(
            "The MySQL session is connected to a different database.".into(),
        ));
    }
    tokio::time::timeout(
        SETUP_TIMEOUT,
        sqlx::raw_sql(
            "SET SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(REPLACE(CONCAT(',', @@SESSION.sql_mode, ','), ',ANSI_QUOTES,', ','), ',NO_BACKSLASH_ESCAPES,', ',')), lock_wait_timeout = 5, innodb_lock_wait_timeout = 5",
        )
        .execute(&mut conn),
    )
    .await
    .map_err(|_| DdlError::Timeout)?
    .map_err(|error| database_error(&error))?;
    Ok(conn)
}

async fn fetch_mysql_routine_show_create(
    conn: &mut sqlx::MySqlConnection,
    routine_kind: RoutineKind,
    schema: &str,
    bare_name: &str,
) -> Option<String> {
    let show_sql = format!(
        "SHOW CREATE {} {}.{}",
        routine_kind.as_sql(),
        quote_backtick_ident(schema),
        quote_backtick_ident(bare_name)
    );
    let row = tokio::time::timeout(
        SETUP_TIMEOUT,
        sqlx::raw_sql(AssertSqlSafe(show_sql)).fetch_optional(conn),
    )
    .await
    .ok()?
    .ok()??;
    row.try_get::<Option<String>, _>(2)
        .ok()
        .flatten()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

async fn inspect_mysql_routine_grants(
    conn: &mut sqlx::MySqlConnection,
    routine_kind: RoutineKind,
    schema: &str,
    bare_name: &str,
) -> MysqlRoutineGrantsInspection {
    let query = sqlx::query(
        "SELECT User, Host, CAST(Proc_priv AS CHAR) \
         FROM mysql.procs_priv \
         WHERE Db = ? AND Routine_name = ? AND Routine_type = ?",
    )
    .bind(schema)
    .bind(bare_name)
    .bind(routine_kind.as_sql());
    let Ok(Ok(rows)) = tokio::time::timeout(SETUP_TIMEOUT, query.fetch_all(conn)).await else {
        return MysqlRoutineGrantsInspection::Unavailable;
    };
    if rows.is_empty() {
        return MysqlRoutineGrantsInspection::NoneFound;
    }
    let grantees: Vec<String> = rows
        .into_iter()
        .filter_map(|row| {
            let user = row.try_get::<String, _>(0).ok()?;
            let host = row.try_get::<String, _>(1).ok()?;
            let privs = row.try_get::<String, _>(2).unwrap_or_default();
            if privs.is_empty() {
                Some(format!("'{user}'@'{host}'"))
            } else {
                Some(format!("'{user}'@'{host}' ({privs})"))
            }
        })
        .collect();
    if grantees.is_empty() {
        MysqlRoutineGrantsInspection::NoneFound
    } else {
        MysqlRoutineGrantsInspection::ExistingGrants(grantees)
    }
}

#[allow(clippy::too_many_lines)]
async fn execute_mysql_routine_replace(
    pool: &MySqlPool,
    database: &str,
    routine_kind: RoutineKind,
    schema: &str,
    bare_name: &str,
    built: &mut BuiltObjectDdl,
) -> Result<(), DdlError> {
    let [drop_stmt, create_stmt] = built.statements.as_slice() else {
        return execute_mysql_built_ddl(pool, database, built).await;
    };

    let mut conn = open_verified_mysql_ddl_connection(pool, database).await?;

    // 1. Capture live SHOW CREATE backup and best-effort routine-level grant inventory BEFORE DROP.
    let backup_create_sql =
        fetch_mysql_routine_show_create(&mut conn, routine_kind, schema, bare_name).await;
    let grants_inspection =
        inspect_mysql_routine_grants(&mut conn, routine_kind, schema, bare_name).await;

    // 2. Execute DROP ... IF EXISTS ...
    let drop_outcome = tokio::time::timeout(
        WIRE_TIMEOUT,
        sqlx::raw_sql(AssertSqlSafe(drop_stmt.clone())).execute(&mut conn),
    )
    .await;
    match drop_outcome {
        Ok(Ok(_)) => {}
        Ok(Err(error)) => {
            drop(conn);
            return Err(after_dispatch(&error));
        }
        Err(_) => {
            drop(conn);
            return Err(DdlError::OutcomeUnknown);
        }
    }

    // 3. Execute CREATE ...
    let create_outcome = tokio::time::timeout(
        WIRE_TIMEOUT,
        sqlx::raw_sql(AssertSqlSafe(create_stmt.clone())).execute(&mut conn),
    )
    .await;

    match create_outcome {
        Ok(Ok(_)) => {
            if let Some(warning) = build_mysql_replace_grants_warning(
                routine_kind,
                schema,
                bare_name,
                &grants_inspection,
            ) {
                built.warnings.push(warning);
            }
            let _ = tokio::time::timeout(CLOSE_TIMEOUT, conn.close()).await;
            Ok(())
        }
        Ok(Err(error)) => {
            let create_err = after_dispatch(&error);
            let restore_outcome = if let Some(backup_sql) = backup_create_sql {
                match tokio::time::timeout(
                    WIRE_TIMEOUT,
                    sqlx::raw_sql(AssertSqlSafe(backup_sql.clone())).execute(&mut conn),
                )
                .await
                {
                    Ok(Ok(_)) => MysqlRestoreOutcome::Restored,
                    Ok(Err(restore_err)) => MysqlRestoreOutcome::RestoreFailed {
                        restore_error: database_error(&restore_err).to_string(),
                        backup_sql,
                    },
                    Err(_) => MysqlRestoreOutcome::RestoreFailed {
                        restore_error: "restore timed out".into(),
                        backup_sql,
                    },
                }
            } else {
                MysqlRestoreOutcome::NoBackupAvailable
            };
            drop(conn);
            Err(format_mysql_replace_create_failure(
                &create_err,
                restore_outcome,
            ))
        }
        Err(_) => {
            drop(conn);
            let restore_outcome = if let Some(backup_sql) = backup_create_sql {
                match open_verified_mysql_ddl_connection(pool, database).await {
                    Ok(mut restore_conn) => {
                        let res = tokio::time::timeout(
                            WIRE_TIMEOUT,
                            sqlx::raw_sql(AssertSqlSafe(backup_sql.clone()))
                                .execute(&mut restore_conn),
                        )
                        .await;
                        drop(restore_conn);
                        match res {
                            Ok(Ok(_)) => MysqlRestoreOutcome::Restored,
                            Ok(Err(restore_err)) => MysqlRestoreOutcome::RestoreFailed {
                                restore_error: database_error(&restore_err).to_string(),
                                backup_sql,
                            },
                            Err(_) => MysqlRestoreOutcome::RestoreFailed {
                                restore_error: "restore timed out".into(),
                                backup_sql,
                            },
                        }
                    }
                    Err(conn_err) => MysqlRestoreOutcome::RestoreFailed {
                        restore_error: conn_err.to_string(),
                        backup_sql,
                    },
                }
            } else {
                MysqlRestoreOutcome::NoBackupAvailable
            };
            Err(format_mysql_replace_create_failure(
                &DdlError::OutcomeUnknown,
                restore_outcome,
            ))
        }
    }
}

// ---------------------------------------------------------------------------
// Shared validation helpers
// ---------------------------------------------------------------------------

fn reject_nul_and_mysql_exec_comments(input: &str, label: &str) -> Result<(), DdlError> {
    if input.contains('\0') {
        return Err(DdlError::Validation(format!(
            "{label} cannot contain NUL bytes."
        )));
    }
    if contains_mysql_executable_comment(input)
        || ["/*!", "/*+", "/*M!", "/*m!"]
            .iter()
            .any(|marker| input.contains(marker))
    {
        return Err(DdlError::MySqlComment);
    }
    Ok(())
}

fn validate_identifier(value: &str, label: &str, max_chars: usize) -> Result<(), DdlError> {
    if value.contains('\0') {
        return Err(DdlError::Validation(format!(
            "{label} cannot contain NUL bytes."
        )));
    }
    if value.trim().is_empty() {
        return Err(DdlError::Validation(format!("{label} cannot be empty.")));
    }
    if value.chars().count() > max_chars {
        return Err(DdlError::Validation(format!(
            "{label} cannot exceed {max_chars} characters."
        )));
    }
    if value.chars().any(char::is_control) {
        return Err(DdlError::Validation(format!(
            "{label} cannot contain control characters."
        )));
    }
    Ok(())
}

fn validate_mysql_identifier(value: &str, label: &str) -> Result<(), DdlError> {
    reject_nul_and_mysql_exec_comments(value, label)?;
    validate_identifier(value, label, MAX_MYSQL_IDENTIFIER_CHARS)
}

fn validate_mysql_target_object(
    database: &str,
    schema: &str,
    name: &str,
    object_label: &str,
) -> Result<(), DdlError> {
    validate_mysql_identifier(schema, &format!("{object_label} schema"))?;
    validate_mysql_identifier(name, &format!("{object_label} name"))?;
    if schema != database {
        return Err(DdlError::Validation(format!(
            "{object_label} schema `{schema}` does not match the selected database `{database}`."
        )));
    }
    Ok(())
}

fn validate_sqlite_view_target(schema: &str, name: &str) -> Result<(), DdlError> {
    validate_identifier(schema, "View schema", MAX_GENERIC_IDENTIFIER_CHARS)?;
    validate_identifier(name, "View name", MAX_GENERIC_IDENTIFIER_CHARS)?;
    if schema != "main" {
        return Err(DdlError::Validation(format!(
            "SQLite views must target the `main` schema (got `{schema}`)."
        )));
    }
    if name.to_ascii_lowercase().starts_with("sqlite_") {
        return Err(DdlError::Validation(
            "SQLite view names cannot start with the reserved `sqlite_` prefix.".into(),
        ));
    }
    Ok(())
}

fn validate_comment_text(comment: &str, label: &str) -> Result<(), DdlError> {
    if comment.contains('\0') {
        return Err(DdlError::Validation(format!(
            "{label} cannot contain NUL bytes."
        )));
    }
    if comment.len() > MAX_COMMENT_BYTES {
        return Err(DdlError::Validation(format!(
            "{label} cannot exceed {MAX_COMMENT_BYTES} bytes."
        )));
    }
    Ok(())
}

fn quote_double_ident(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

fn quote_backtick_ident(ident: &str) -> String {
    format!("`{}`", ident.replace('`', "``"))
}

fn quote_pg_string(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn quote_mysql_string(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "''"))
}

fn normalize_mysql_routine_data_access(
    raw: Option<&str>,
) -> Result<Option<&'static str>, DdlError> {
    let Some(value) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    let normalized = value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_uppercase();
    match normalized.as_str() {
        "CONTAINS SQL" => Ok(Some("CONTAINS SQL")),
        "NO SQL" => Ok(Some("NO SQL")),
        "READS SQL DATA" => Ok(Some("READS SQL DATA")),
        "MODIFIES SQL DATA" => Ok(Some("MODIFIES SQL DATA")),
        _ => Err(DdlError::Validation(
            "MySQL routine data access must be CONTAINS SQL, NO SQL, READS SQL DATA, or MODIFIES SQL DATA."
                .into(),
        )),
    }
}

fn normalize_check_option(raw: Option<&str>) -> Result<Option<&'static str>, DdlError> {
    let Some(value) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    match value.to_ascii_uppercase().as_str() {
        "NONE" => Ok(None),
        "LOCAL" => Ok(Some("LOCAL")),
        "CASCADED" => Ok(Some("CASCADED")),
        _ => Err(DdlError::Validation(
            "CHECK OPTION must be NONE, LOCAL, or CASCADED.".into(),
        )),
    }
}

fn normalize_mysql_view_algorithm(raw: Option<&str>) -> Result<Option<&'static str>, DdlError> {
    let Some(value) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    match value.to_ascii_uppercase().as_str() {
        "UNDEFINED" => Ok(Some("UNDEFINED")),
        "MERGE" => Ok(Some("MERGE")),
        "TEMPTABLE" => Ok(Some("TEMPTABLE")),
        _ => Err(DdlError::Validation(
            "MySQL view ALGORITHM must be UNDEFINED, MERGE, or TEMPTABLE.".into(),
        )),
    }
}

fn normalize_mysql_sql_security(raw: Option<&str>) -> Result<Option<&'static str>, DdlError> {
    let Some(value) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    match value.to_ascii_uppercase().as_str() {
        "DEFINER" => Ok(Some("DEFINER")),
        "INVOKER" => Ok(Some("INVOKER")),
        _ => Err(DdlError::Validation(
            "MySQL SQL SECURITY must be DEFINER or INVOKER.".into(),
        )),
    }
}

fn unwrap_definer_part(raw: &str, label: &str) -> Result<String, DdlError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DdlError::Validation(format!(
            "Definer {label} cannot be empty."
        )));
    }
    if let Some(inner) = trimmed
        .strip_prefix('`')
        .and_then(|rest| rest.strip_suffix('`'))
    {
        if inner.is_empty() {
            return Err(DdlError::Validation(format!(
                "Definer {label} cannot be empty."
            )));
        }
        return Ok(inner.replace("``", "`"));
    }
    if let Some(inner) = trimmed
        .strip_prefix('\'')
        .and_then(|rest| rest.strip_suffix('\''))
    {
        if inner.is_empty() {
            return Err(DdlError::Validation(format!(
                "Definer {label} cannot be empty."
            )));
        }
        return Ok(inner.replace("''", "'"));
    }
    if trimmed.starts_with('`')
        || trimmed.ends_with('`')
        || trimmed.starts_with('\'')
        || trimmed.ends_with('\'')
    {
        return Err(DdlError::Validation(format!(
            "Definer {label} has mismatched quotes."
        )));
    }
    Ok(trimmed.to_owned())
}

fn format_mysql_definer(definer: Option<&str>) -> Result<Option<String>, DdlError> {
    let Some(raw) = definer else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("CURRENT_USER")
        || trimmed.eq_ignore_ascii_case("CURRENT_USER()")
    {
        // Omit DEFINER so cloud RDS accounts without SUPER/SET_USER_ID succeed.
        return Ok(None);
    }
    reject_nul_and_mysql_exec_comments(trimmed, "Definer")?;
    if trimmed.chars().any(char::is_control) {
        return Err(DdlError::Validation(
            "Definer cannot contain control characters.".into(),
        ));
    }
    let Some((raw_user, raw_host)) = trimmed.rsplit_once('@') else {
        return Err(DdlError::Validation(
            "Definer must be CURRENT_USER or in user@host format.".into(),
        ));
    };
    let user = unwrap_definer_part(raw_user, "user")?;
    let host = unwrap_definer_part(raw_host, "host")?;
    if user.chars().count() > MAX_DEFINER_USER_CHARS {
        return Err(DdlError::Validation(format!(
            "Definer user cannot exceed {MAX_DEFINER_USER_CHARS} characters."
        )));
    }
    if host.chars().count() > MAX_DEFINER_HOST_CHARS {
        return Err(DdlError::Validation(format!(
            "Definer host cannot exceed {MAX_DEFINER_HOST_CHARS} characters."
        )));
    }
    Ok(Some(format!(
        "DEFINER = {}@{}",
        quote_backtick_ident(&user),
        quote_backtick_ident(&host)
    )))
}

// ---------------------------------------------------------------------------
// View SELECT query validation
// ---------------------------------------------------------------------------

fn validate_select_sql_bounds(raw: &str) -> Result<(), DdlError> {
    if raw.trim().is_empty() {
        return Err(DdlError::Validation(
            "View SELECT query cannot be empty.".into(),
        ));
    }
    if raw.len() > MAX_DDL_SQL_BYTES {
        return Err(DdlError::Validation(
            "View SELECT query exceeds the 256 KiB limit.".into(),
        ));
    }
    if raw.contains('\0') {
        return Err(DdlError::Validation(
            "View SELECT query cannot contain NUL bytes.".into(),
        ));
    }
    Ok(())
}

fn validate_postgres_view_select(raw: &str) -> Result<String, DdlError> {
    validate_select_sql_bounds(raw)?;
    verify_balanced_lexical_delimiters(SqlDialectKind::PostgreSql, raw)?;
    let parts = split_sql_statements(SqlDialectKind::PostgreSql, raw);
    if parts.len() != 1 {
        return Err(DdlError::Validation(
            "View query must be a single read-only SELECT or WITH statement.".into(),
        ));
    }
    let clean = parts[0].clone();
    validate_read_only_postgres(&clean)
        .map_err(|error| DdlError::Validation(error.public_message()))?;
    let parsed = Parser::parse_sql(&PostgreSqlDialect {}, &clean)
        .map_err(|error| DdlError::Parse(error.to_string().chars().take(400).collect()))?;
    if !matches!(parsed.as_slice(), [Statement::Query(_)]) {
        return Err(DdlError::Validation(
            "View query must be a single read-only SELECT or WITH statement.".into(),
        ));
    }
    Ok(clean)
}

fn validate_mysql_view_select(raw: &str) -> Result<String, DdlError> {
    validate_select_sql_bounds(raw)?;
    reject_nul_and_mysql_exec_comments(raw, "View SELECT query")?;
    verify_balanced_lexical_delimiters(SqlDialectKind::MySql, raw)?;
    let parts = split_sql_statements(SqlDialectKind::MySql, raw);
    if parts.len() != 1 {
        return Err(DdlError::Validation(
            "View query must be a single read-only SELECT or WITH statement.".into(),
        ));
    }
    let clean = parts[0].clone();
    validate_read_only_mysql(&clean)
        .map_err(|error| DdlError::Validation(error.public_message()))?;
    let parsed = Parser::parse_sql(&MySqlDialect {}, &clean)
        .map_err(|error| DdlError::Parse(error.to_string().chars().take(400).collect()))?;
    if !matches!(parsed.as_slice(), [Statement::Query(_)]) {
        return Err(DdlError::Validation(
            "View query must be a single read-only SELECT or WITH statement.".into(),
        ));
    }
    Ok(clean)
}

fn validate_sqlite_view_select(raw: &str) -> Result<String, DdlError> {
    validate_select_sql_bounds(raw)?;
    let clean = extract_single_sqlite_statement(raw)?;
    validate_read_only_sqlite(&clean)
        .map_err(|error| DdlError::Validation(error.public_message()))?;
    let parsed = Parser::parse_sql(&SQLiteDialect {}, &clean)
        .map_err(|error| DdlError::Parse(error.to_string().chars().take(400).collect()))?;
    if !matches!(parsed.as_slice(), [Statement::Query(_)]) {
        return Err(DdlError::Validation(
            "View query must be a single read-only SELECT or WITH statement.".into(),
        ));
    }
    Ok(clean)
}

fn extract_single_sqlite_statement(sql: &str) -> Result<String, DdlError> {
    let bytes = sql.as_bytes();
    let mut i = 0usize;
    let mut content = false;
    let mut terminated_at: Option<usize> = None;

    while i < bytes.len() {
        let ch = bytes[i];
        if ch.is_ascii_whitespace() {
            i += 1;
        } else if ch == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
        } else if ch == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            let mut closed = false;
            while i + 1 < bytes.len() {
                if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                return Err(DdlError::Validation(
                    "View query contains an unclosed block comment.".into(),
                ));
            }
        } else if ch == b';' {
            if content && terminated_at.is_none() {
                terminated_at = Some(i);
            }
            i += 1;
        } else if terminated_at.is_some() {
            return Err(DdlError::Validation(
                "View query must be a single read-only SELECT or WITH statement.".into(),
            ));
        } else {
            content = true;
            match ch {
                b'\'' | b'"' | b'`' => {
                    i += 1;
                    let mut closed = false;
                    while i < bytes.len() {
                        if bytes[i] == ch {
                            if i + 1 < bytes.len() && bytes[i + 1] == ch {
                                i += 2;
                            } else {
                                i += 1;
                                closed = true;
                                break;
                            }
                        } else {
                            i += 1;
                        }
                    }
                    if !closed {
                        return Err(DdlError::Validation(
                            "View query contains an unclosed quoted literal or identifier.".into(),
                        ));
                    }
                }
                b'[' => {
                    i += 1;
                    let mut closed = false;
                    while i < bytes.len() {
                        if bytes[i] == b']' {
                            i += 1;
                            closed = true;
                            break;
                        }
                        i += 1;
                    }
                    if !closed {
                        return Err(DdlError::Validation(
                            "View query contains an unclosed bracketed identifier.".into(),
                        ));
                    }
                }
                _ => i += 1,
            }
        }
    }

    if !content {
        return Err(DdlError::Validation(
            "View SELECT query cannot be empty.".into(),
        ));
    }
    let slice = terminated_at.map_or(sql, |end| &sql[..end]);
    Ok(slice.trim().to_owned())
}

// ---------------------------------------------------------------------------
// Routine DDL validation & header analysis
// ---------------------------------------------------------------------------

fn strip_routine_args(name: &str) -> &str {
    let trimmed = name.trim();
    trimmed
        .split_once('(')
        .map_or(trimmed, |(prefix, _)| prefix.trim())
}

fn validate_postgres_routine_create_sql(
    routine_kind: RoutineKind,
    expected_bare_name: &str,
    ddl_sql: &str,
) -> Result<(String, (Option<String>, String)), DdlError> {
    if ddl_sql.trim().is_empty() {
        return Err(DdlError::Validation("Routine DDL cannot be empty.".into()));
    }
    if ddl_sql.len() > MAX_DDL_SQL_BYTES {
        return Err(DdlError::Validation(
            "Routine DDL exceeds the 256 KiB limit.".into(),
        ));
    }
    if ddl_sql.contains('\0') {
        return Err(DdlError::Validation(
            "Routine DDL cannot contain NUL bytes.".into(),
        ));
    }
    verify_balanced_lexical_delimiters(SqlDialectKind::PostgreSql, ddl_sql)?;
    let parts = split_sql_statements(SqlDialectKind::PostgreSql, ddl_sql);
    if parts.len() != 1 {
        return Err(DdlError::Validation(
            "Routine DDL must contain exactly one CREATE FUNCTION or CREATE PROCEDURE statement."
                .into(),
        ));
    }
    let statement = parts[0].clone();
    let target = validate_routine_header(
        SqlDialectKind::PostgreSql,
        None,
        routine_kind,
        expected_bare_name,
        &statement,
    )?;
    Ok((statement, target))
}

fn validate_mysql_routine_create_sql(
    database: &str,
    routine_kind: RoutineKind,
    expected_bare_name: &str,
    ddl_sql: &str,
) -> Result<(String, (Option<String>, String)), DdlError> {
    if ddl_sql.trim().is_empty() {
        return Err(DdlError::Validation("Routine DDL cannot be empty.".into()));
    }
    if ddl_sql.len() > MAX_DDL_SQL_BYTES {
        return Err(DdlError::Validation(
            "Routine DDL exceeds the 256 KiB limit.".into(),
        ));
    }
    reject_nul_and_mysql_exec_comments(ddl_sql, "Routine DDL")?;
    verify_balanced_lexical_delimiters(SqlDialectKind::MySql, ddl_sql)?;
    let parts = split_sql_statements(SqlDialectKind::MySql, ddl_sql);
    if parts.len() != 1 {
        return Err(DdlError::Validation(
            "Routine DDL must contain exactly one CREATE FUNCTION or CREATE PROCEDURE statement."
                .into(),
        ));
    }
    let statement = parts[0].clone();
    verify_mysql_balanced_compound_blocks(&statement)?;
    let target = validate_routine_header(
        SqlDialectKind::MySql,
        Some(database),
        routine_kind,
        expected_bare_name,
        &statement,
    )?;
    Ok((statement, target))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum HeaderToken {
    Word(String),
    Quoted(String),
    Punct(char),
}

#[allow(clippy::too_many_lines)]
fn tokenize_header(dialect: SqlDialectKind, sql: &str, max_tokens: usize) -> Vec<HeaderToken> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut tokens = Vec::new();

    while i < len && tokens.len() < max_tokens {
        let ch = bytes[i];
        if ch.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // `--` comment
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
        // MySQL `#` comment
        if dialect == SqlDialectKind::MySql && ch == b'#' {
            i += 1;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Block comment `/* ... */`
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
        // Quoted identifier/string
        if matches!(ch, b'"' | b'`' | b'\'') {
            let quote = ch;
            i += 1;
            let mut value = String::new();
            while i < len {
                let c = bytes[i];
                if dialect == SqlDialectKind::MySql && quote != b'`' && c == b'\\' && i + 1 < len {
                    value.push(bytes[i + 1] as char);
                    i += 2;
                    continue;
                }
                if c == quote {
                    if i + 1 < len && bytes[i + 1] == quote {
                        value.push(quote as char);
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                if let Some(ch_decoded) = sql[i..].chars().next() {
                    value.push(ch_decoded);
                    i += ch_decoded.len_utf8();
                } else {
                    break;
                }
            }
            tokens.push(HeaderToken::Quoted(value));
            continue;
        }
        // Unquoted word/identifier
        if ch.is_ascii_alphabetic() || ch == b'_' || ch >= 0x80 {
            let start = i;
            if let Some(first) = sql[i..].chars().next() {
                i += first.len_utf8();
            }
            while i < len {
                let b = bytes[i];
                if b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 0x80 {
                    if let Some(c) = sql[i..].chars().next() {
                        i += c.len_utf8();
                    } else {
                        break;
                    }
                } else {
                    break;
                }
            }
            tokens.push(HeaderToken::Word(sql[start..i].to_owned()));
            continue;
        }
        tokens.push(HeaderToken::Punct(ch as char));
        i += 1;
    }

    tokens
}

fn token_is_word(token: Option<&HeaderToken>, expected: &str) -> bool {
    matches!(token, Some(HeaderToken::Word(word)) if word.eq_ignore_ascii_case(expected))
}

fn token_ident_value(token: Option<&HeaderToken>) -> Option<&str> {
    match token {
        Some(HeaderToken::Word(s) | HeaderToken::Quoted(s)) => Some(s.as_str()),
        _ => None,
    }
}

fn token_ident_with_quoting(token: Option<&HeaderToken>) -> Option<(&str, bool)> {
    match token {
        Some(HeaderToken::Word(s)) => Some((s.as_str(), false)),
        Some(HeaderToken::Quoted(s)) => Some((s.as_str(), true)),
        _ => None,
    }
}

fn routine_name_matches(
    dialect: SqlDialectKind,
    expected_bare_name: &str,
    parsed_name: &str,
    name_is_quoted: bool,
) -> bool {
    match dialect {
        SqlDialectKind::MySql => parsed_name.eq_ignore_ascii_case(expected_bare_name),
        SqlDialectKind::PostgreSql => {
            if name_is_quoted {
                parsed_name == expected_bare_name
            } else {
                parsed_name.eq_ignore_ascii_case(expected_bare_name)
            }
        }
    }
}

#[allow(clippy::too_many_lines)]
fn validate_routine_header(
    dialect: SqlDialectKind,
    mysql_database: Option<&str>,
    expected_kind: RoutineKind,
    expected_bare_name: &str,
    sql: &str,
) -> Result<(Option<String>, String), DdlError> {
    let tokens = tokenize_header(dialect, sql, 32);
    let mut idx = 0usize;

    if !token_is_word(tokens.get(idx), "CREATE") {
        return Err(DdlError::Validation(format!(
            "Routine DDL must begin with CREATE {} (or CREATE OR REPLACE {}).",
            expected_kind.as_sql(),
            expected_kind.as_sql()
        )));
    }
    idx += 1;

    // Optional `OR REPLACE`
    if token_is_word(tokens.get(idx), "OR") {
        if !token_is_word(tokens.get(idx + 1), "REPLACE") {
            return Err(DdlError::Validation(
                "Expected REPLACE after CREATE OR in routine DDL.".into(),
            ));
        }
        idx += 2;
    }

    // Optional `DEFINER = user@host | CURRENT_USER[()]` (MySQL only)
    if token_is_word(tokens.get(idx), "DEFINER") {
        if dialect != SqlDialectKind::MySql {
            return Err(DdlError::Validation(
                "PostgreSQL routines do not accept CREATE DEFINER syntax; use SECURITY DEFINER instead."
                    .into(),
            ));
        }
        idx += 1;
        if tokens.get(idx) != Some(&HeaderToken::Punct('=')) {
            return Err(DdlError::Validation(
                "Expected '=' after DEFINER in MySQL routine DDL.".into(),
            ));
        }
        idx += 1;
        if token_is_word(tokens.get(idx), "CURRENT_USER") {
            idx += 1;
            if tokens.get(idx) == Some(&HeaderToken::Punct('('))
                && tokens.get(idx + 1) == Some(&HeaderToken::Punct(')'))
            {
                idx += 2;
            }
        } else {
            if token_ident_value(tokens.get(idx)).is_none() {
                return Err(DdlError::Validation(
                    "Invalid DEFINER user in MySQL routine DDL.".into(),
                ));
            }
            idx += 1;
            if tokens.get(idx) != Some(&HeaderToken::Punct('@')) {
                return Err(DdlError::Validation(
                    "Expected '@' in DEFINER user@host clause.".into(),
                ));
            }
            idx += 1;
            if token_ident_value(tokens.get(idx)).is_none() {
                return Err(DdlError::Validation(
                    "Invalid DEFINER host in MySQL routine DDL.".into(),
                ));
            }
            idx += 1;
        }
    }

    // Required `FUNCTION` or `PROCEDURE` matching `expected_kind`
    if !token_is_word(tokens.get(idx), expected_kind.as_sql()) {
        return Err(DdlError::Validation(format!(
            "Routine DDL must create a {} matching the requested routine kind.",
            expected_kind.as_sql()
        )));
    }
    idx += 1;

    // Optional `IF NOT EXISTS` (MySQL/MariaDB)
    if dialect == SqlDialectKind::MySql
        && token_is_word(tokens.get(idx), "IF")
        && token_is_word(tokens.get(idx + 1), "NOT")
        && token_is_word(tokens.get(idx + 2), "EXISTS")
    {
        idx += 3;
    }

    // Target routine name: `name` or `schema.name`
    let Some((first_ident, first_quoted)) = token_ident_with_quoting(tokens.get(idx)) else {
        return Err(DdlError::Validation(
            "Routine DDL is missing a valid routine name.".into(),
        ));
    };
    idx += 1;

    let (target_schema, target_name, target_name_quoted) = if tokens.get(idx)
        == Some(&HeaderToken::Punct('.'))
    {
        idx += 1;
        let Some((second_ident, second_quoted)) = token_ident_with_quoting(tokens.get(idx)) else {
            return Err(DdlError::Validation(
                "Routine DDL is missing a routine name after schema qualifier.".into(),
            ));
        };
        idx += 1;
        if tokens.get(idx) == Some(&HeaderToken::Punct('.')) {
            return Err(DdlError::Validation(
                "Cross-catalog three-part routine names are not allowed.".into(),
            ));
        }
        (
            Some(first_ident.to_owned()),
            second_ident.to_owned(),
            second_quoted,
        )
    } else {
        (None, first_ident.to_owned(), first_quoted)
    };

    if tokens.get(idx) != Some(&HeaderToken::Punct('(')) {
        return Err(DdlError::Validation(
            "Routine DDL must include a parameter list '()' after the routine name.".into(),
        ));
    }

    if let (Some(database), Some(sql_schema)) = (mysql_database, target_schema.as_deref())
        && sql_schema != database
    {
        return Err(DdlError::Validation(format!(
            "Routine DDL targets database `{sql_schema}`, which does not match the selected database `{database}`."
        )));
    }

    if !routine_name_matches(
        dialect,
        expected_bare_name,
        &target_name,
        target_name_quoted,
    ) {
        return Err(DdlError::Validation(format!(
            "Routine DDL targets `{target_name}`, which does not match the selected {} `{expected_bare_name}`.",
            expected_kind.label()
        )));
    }

    Ok((target_schema, target_name))
}

#[allow(clippy::too_many_lines)]
fn verify_balanced_lexical_delimiters(dialect: SqlDialectKind, sql: &str) -> Result<(), DdlError> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    while i < len {
        let ch = bytes[i];
        // `--` comment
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
        if dialect == SqlDialectKind::MySql && ch == b'#' {
            i += 1;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Block comment `/* ... */`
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
            if depth != 0 {
                return Err(DdlError::Validation(
                    "SQL contains an unclosed block comment.".into(),
                ));
            }
            continue;
        }
        // PostgreSQL escape string `E'...'`
        if dialect == SqlDialectKind::PostgreSql
            && (ch == b'E' || ch == b'e')
            && i + 1 < len
            && bytes[i + 1] == b'\''
            && (i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_'))
        {
            i = scan_quoted_strict(bytes, i + 1, b'\'', true)?;
            continue;
        }
        if ch == b'\'' {
            i = scan_quoted_strict(bytes, i, b'\'', dialect == SqlDialectKind::MySql)?;
            continue;
        }
        if ch == b'"' {
            i = scan_quoted_strict(bytes, i, b'"', dialect == SqlDialectKind::MySql)?;
            continue;
        }
        if dialect == SqlDialectKind::MySql && ch == b'`' {
            i = scan_quoted_strict(bytes, i, b'`', false)?;
            continue;
        }
        // PostgreSQL dollar-quoted block
        if dialect == SqlDialectKind::PostgreSql
            && ch == b'$'
            && let Some(tag_end) = match_pg_dollar_tag(bytes, i)
        {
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
                return Err(DdlError::Validation(
                    "SQL contains an unclosed PostgreSQL dollar-quoted block.".into(),
                ));
            }
            continue;
        }
        i += 1;
    }

    Ok(())
}

fn scan_quoted_strict(
    bytes: &[u8],
    open_pos: usize,
    quote: u8,
    backslash_escape: bool,
) -> Result<usize, DdlError> {
    let len = bytes.len();
    let mut i = open_pos + 1;
    while i < len {
        let ch = bytes[i];
        if backslash_escape && ch == b'\\' {
            if i + 1 >= len {
                return Err(DdlError::Validation(
                    "SQL contains an unclosed quoted literal or identifier.".into(),
                ));
            }
            i += 2;
            continue;
        }
        if ch == quote {
            if i + 1 < len && bytes[i + 1] == quote {
                i += 2;
                continue;
            }
            return Ok(i + 1);
        }
        i += 1;
    }
    Err(DdlError::Validation(
        "SQL contains an unclosed quoted literal or identifier.".into(),
    ))
}

fn match_pg_dollar_tag(bytes: &[u8], start: usize) -> Option<usize> {
    let len = bytes.len();
    if start >= len || bytes[start] != b'$' {
        return None;
    }
    if start + 1 < len && bytes[start + 1] == b'$' {
        return Some(start + 1);
    }
    let mut i = start + 1;
    if i >= len || !(bytes[i].is_ascii_alphabetic() || bytes[i] == b'_') {
        return None;
    }
    i += 1;
    while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        i += 1;
    }
    if i < len && bytes[i] == b'$' {
        Some(i)
    } else {
        None
    }
}

#[allow(clippy::too_many_lines)]
fn verify_mysql_balanced_compound_blocks(sql: &str) -> Result<(), DdlError> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut compound_begin_depth: usize = 0;
    let mut compound_case_depth: usize = 0;
    let mut seen_code = false;
    let mut stmt_is_routine = false;
    let mut paren_depth: usize = 0;
    let mut seen_routine_params = false;
    let mut prev_allows_begin = false;

    while i < len {
        let ch = bytes[i];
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
        if ch == b'#' {
            i += 1;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if ch == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < len {
                if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    i += 2;
                    break;
                }
                i += 1;
            }
            continue;
        }
        if ch == b'\'' {
            i = scan_quoted_strict(bytes, i, b'\'', true)?;
            seen_code = true;
            prev_allows_begin = false;
            continue;
        }
        if ch == b'"' {
            i = scan_quoted_strict(bytes, i, b'"', true)?;
            seen_code = true;
            prev_allows_begin = false;
            continue;
        }
        if ch == b'`' {
            i = scan_quoted_strict(bytes, i, b'`', false)?;
            seen_code = true;
            prev_allows_begin = false;
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == b'_' {
            let word_start = i;
            i += 1;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let word = &sql[word_start..i];
            if !stmt_is_routine
                && (word.eq_ignore_ascii_case("FUNCTION") || word.eq_ignore_ascii_case("PROCEDURE"))
            {
                stmt_is_routine = true;
            } else if word.eq_ignore_ascii_case("BEGIN") {
                let routine_body = stmt_is_routine && seen_routine_params && paren_depth == 0;
                if compound_begin_depth > 0 || prev_allows_begin || routine_body {
                    compound_begin_depth += 1;
                }
                prev_allows_begin = false;
            } else if compound_begin_depth > 0 {
                if word.eq_ignore_ascii_case("CASE") {
                    compound_case_depth += 1;
                    prev_allows_begin = false;
                } else if word.eq_ignore_ascii_case("END") {
                    if let Some((next_word, next_end)) = peek_next_ascii_word(sql, i) {
                        if next_word.eq_ignore_ascii_case("IF")
                            || next_word.eq_ignore_ascii_case("WHILE")
                            || next_word.eq_ignore_ascii_case("LOOP")
                            || next_word.eq_ignore_ascii_case("REPEAT")
                        {
                            i = next_end;
                        } else if next_word.eq_ignore_ascii_case("CASE") {
                            if compound_case_depth == 0 {
                                return Err(DdlError::Validation(
                                    "MySQL routine DDL has an unmatched END CASE.".into(),
                                ));
                            }
                            compound_case_depth -= 1;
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
                    prev_allows_begin = false;
                } else {
                    prev_allows_begin = word.eq_ignore_ascii_case("DO")
                        || word.eq_ignore_ascii_case("THEN")
                        || word.eq_ignore_ascii_case("ELSE");
                }
            } else if word.eq_ignore_ascii_case("END") && seen_code {
                return Err(DdlError::Validation(
                    "MySQL routine DDL has an unmatched END without a matching BEGIN.".into(),
                ));
            } else {
                prev_allows_begin = word.eq_ignore_ascii_case("DO")
                    || word.eq_ignore_ascii_case("THEN")
                    || word.eq_ignore_ascii_case("ELSE");
            }
            seen_code = true;
            continue;
        }
        if !ch.is_ascii_whitespace() {
            seen_code = true;
            if stmt_is_routine && !seen_routine_params {
                if ch == b'(' {
                    paren_depth += 1;
                } else if ch == b')' && paren_depth > 0 {
                    paren_depth -= 1;
                    if paren_depth == 0 {
                        seen_routine_params = true;
                    }
                }
            }
            prev_allows_begin = ch == b':' || ch == b')';
        }
        i += 1;
    }

    if compound_begin_depth != 0 || compound_case_depth != 0 {
        return Err(DdlError::Validation(
            "MySQL routine DDL has an unbalanced BEGIN ... END compound block.".into(),
        ));
    }
    Ok(())
}

fn peek_next_ascii_word(sql: &str, mut pos: usize) -> Option<(&str, usize)> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    while pos < len && bytes[pos].is_ascii_whitespace() {
        pos += 1;
    }
    if pos < len && (bytes[pos].is_ascii_alphabetic() || bytes[pos] == b'_') {
        let start = pos;
        pos += 1;
        while pos < len && (bytes[pos].is_ascii_alphanumeric() || bytes[pos] == b'_') {
            pos += 1;
        }
        Some((&sql[start..pos], pos))
    } else {
        None
    }
}

fn resolve_pg_drop_signature(
    name: &str,
    signature: Option<&str>,
    identity_arguments: Option<&str>,
) -> Result<(String, String), DdlError> {
    if let Some(sig) = signature.map(str::trim).filter(|value| !value.is_empty()) {
        return Ok((format_pg_drop_signature(sig)?, sig.to_owned()));
    }
    if let Some(args) = identity_arguments {
        let base_name = name
            .trim()
            .split_once('(')
            .map_or(name.trim(), |(prefix, _)| prefix.trim());
        let combined = format!("{base_name}({})", args.trim());
        return Ok((format_pg_drop_signature(&combined)?, combined));
    }
    let trimmed_name = name.trim();
    Ok((
        format_pg_drop_signature(trimmed_name)?,
        trimmed_name.to_owned(),
    ))
}

fn format_pg_drop_signature(raw_sig: &str) -> Result<String, DdlError> {
    let trimmed = raw_sig.trim();
    if trimmed.is_empty() {
        return Err(DdlError::Validation(
            "Routine signature cannot be empty.".into(),
        ));
    }
    if trimmed.len() > MAX_SIGNATURE_BYTES {
        return Err(DdlError::Validation(
            "Routine signature exceeds the maximum allowed length.".into(),
        ));
    }
    if trimmed.contains('\0') || trimmed.chars().any(char::is_control) {
        return Err(DdlError::Validation(
            "Routine signature cannot contain NUL or control characters.".into(),
        ));
    }
    if trimmed.contains(';')
        || trimmed.contains("--")
        || trimmed.contains("/*")
        || trimmed.contains("*/")
        || trimmed.contains('\'')
        || trimmed.contains('$')
    {
        return Err(DdlError::Validation(
            "Routine signature contains disallowed characters.".into(),
        ));
    }

    if let Some(open_paren) = trimmed.find('(') {
        if !trimmed.ends_with(')') {
            return Err(DdlError::Validation(
                "Routine signature with arguments must end with ')'.".into(),
            ));
        }
        let raw_name = trimmed[..open_paren].trim();
        let fn_name = unwrap_pg_ident(raw_name)?;
        let args = &trimmed[open_paren + 1..trimmed.len() - 1];
        validate_pg_signature_args(args)?;
        Ok(format!("{}({args})", quote_double_ident(&fn_name)))
    } else {
        let fn_name = unwrap_pg_ident(trimmed)?;
        Ok(quote_double_ident(&fn_name))
    }
}

fn unwrap_pg_ident(raw: &str) -> Result<String, DdlError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DdlError::Validation("Routine name cannot be empty.".into()));
    }
    let unquoted = if let Some(inner) = trimmed
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
    {
        if inner.is_empty() {
            return Err(DdlError::Validation("Routine name cannot be empty.".into()));
        }
        inner.replace("\"\"", "\"")
    } else {
        if trimmed.contains('"') || trimmed.contains('.') {
            return Err(DdlError::Validation(
                "Routine name must be a single unqualified identifier.".into(),
            ));
        }
        trimmed.to_owned()
    };
    validate_identifier(&unquoted, "Routine name", MAX_GENERIC_IDENTIFIER_CHARS)?;
    Ok(unquoted)
}

fn validate_pg_signature_args(args: &str) -> Result<(), DdlError> {
    let mut paren_depth: usize = 0;
    let mut bracket_depth: usize = 0;
    let mut in_double_quotes = false;
    let bytes = args.as_bytes();
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if in_double_quotes {
            if b == b'"' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'"' {
                    i += 2;
                    continue;
                }
                in_double_quotes = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' => in_double_quotes = true,
            b'(' => paren_depth += 1,
            b')' => {
                if paren_depth == 0 {
                    return Err(DdlError::Validation(
                        "Routine signature has unbalanced parentheses.".into(),
                    ));
                }
                paren_depth -= 1;
            }
            b'[' => bracket_depth += 1,
            b']' => {
                if bracket_depth == 0 {
                    return Err(DdlError::Validation(
                        "Routine signature has unbalanced brackets.".into(),
                    ));
                }
                bracket_depth -= 1;
            }
            b',' | b'.' | b' ' | b'\t' => {}
            _ if b.is_ascii_alphanumeric() || b == b'_' => {}
            _ => {
                return Err(DdlError::Validation(
                    "Routine signature argument list contains invalid syntax.".into(),
                ));
            }
        }
        i += 1;
    }

    if in_double_quotes || paren_depth != 0 || bracket_depth != 0 {
        return Err(DdlError::Validation(
            "Routine signature has unclosed quotes or brackets.".into(),
        ));
    }

    // Reject dangerous top-level SQL command keywords outside double quotes.
    for token in tokenize_header(SqlDialectKind::PostgreSql, args, 256) {
        if let HeaderToken::Word(word) = token {
            let upper = word.to_ascii_uppercase();
            if matches!(
                upper.as_str(),
                "DROP"
                    | "DELETE"
                    | "INSERT"
                    | "UPDATE"
                    | "CREATE"
                    | "ALTER"
                    | "TRUNCATE"
                    | "GRANT"
                    | "REVOKE"
                    | "COPY"
                    | "EXECUTE"
                    | "CALL"
                    | "CASCADE"
                    | "RESTRICT"
            ) {
                return Err(DdlError::Validation(format!(
                    "Disallowed keyword `{word}` in routine signature."
                )));
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_view_spec(schema: &str, name: &str, select_sql: &str) -> ViewSpec {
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

    #[test]
    fn builds_postgres_ordinary_and_materialized_view_ddl() {
        let mut spec = sample_view_spec("public", "active_users", "SELECT id, email FROM users;");
        spec.security_invoker = Some(true);
        spec.security_barrier = Some(true);
        spec.check_option = Some("local".into());
        spec.comment = Some("Active user's view".into());

        let created =
            build_postgres_view_ddl(&ViewDdlAction::Create { spec: spec.clone() }).unwrap();
        assert_eq!(created.risk_level, ObjectDdlRiskLevel::Medium);
        assert!(!created.outside_transaction);
        assert_eq!(created.statements.len(), 2);
        assert_eq!(
            created.statements[0],
            "CREATE VIEW \"public\".\"active_users\" WITH (security_invoker = true, security_barrier = true) AS\nSELECT id, email FROM users\nWITH LOCAL CHECK OPTION"
        );
        assert_eq!(
            created.statements[1],
            "COMMENT ON VIEW \"public\".\"active_users\" IS 'Active user''s view'"
        );

        let replaced = build_postgres_view_ddl(&ViewDdlAction::Replace { spec }).unwrap();
        assert!(
            replaced.statements[0]
                .starts_with("CREATE OR REPLACE VIEW \"public\".\"active_users\"")
        );

        // Materialized view create & refresh
        let mut mat = sample_view_spec(
            "analytics",
            "daily_totals",
            "SELECT day, sum(total) FROM orders GROUP BY day",
        );
        mat.materialized = true;
        mat.with_data = false;
        let mat_created =
            build_postgres_view_ddl(&ViewDdlAction::Create { spec: mat.clone() }).unwrap();
        assert_eq!(
            mat_created.statements,
            vec![
                "CREATE MATERIALIZED VIEW \"analytics\".\"daily_totals\" AS\nSELECT day, sum(total) FROM orders GROUP BY day\nWITH NO DATA"
            ]
        );

        // Replace unsupported on PG materialized view
        let mat_replace_err =
            build_postgres_view_ddl(&ViewDdlAction::Replace { spec: mat }).unwrap_err();
        assert!(
            mat_replace_err
                .to_string()
                .contains("CREATE OR REPLACE MATERIALIZED VIEW")
        );

        // Refresh concurrently must run outside transaction
        let refresh_conc = build_postgres_view_ddl(&ViewDdlAction::RefreshMaterialized {
            schema: "analytics".into(),
            name: "daily_totals".into(),
            concurrently: true,
        })
        .unwrap();
        assert!(refresh_conc.outside_transaction);
        assert_eq!(
            refresh_conc.statements,
            vec!["REFRESH MATERIALIZED VIEW CONCURRENTLY \"analytics\".\"daily_totals\""]
        );

        let refresh_blocking = build_postgres_view_ddl(&ViewDdlAction::RefreshMaterialized {
            schema: "analytics".into(),
            name: "daily_totals".into(),
            concurrently: false,
        })
        .unwrap();
        assert!(!refresh_blocking.outside_transaction);

        // Drop materialized view with CASCADE
        let dropped = build_postgres_view_ddl(&ViewDdlAction::Drop {
            schema: "analytics".into(),
            name: "daily_totals".into(),
            materialized: true,
            cascade: true,
        })
        .unwrap();
        assert_eq!(dropped.risk_level, ObjectDdlRiskLevel::High);
        assert_eq!(
            dropped.statements,
            vec!["DROP MATERIALIZED VIEW \"analytics\".\"daily_totals\" CASCADE"]
        );
    }

    #[test]
    fn builds_mysql_view_ddl_and_omits_current_user_definer_for_rds() {
        let mut spec = sample_view_spec(
            "orders",
            "open_orders",
            "SELECT id FROM orders WHERE status = 'open'",
        );
        spec.algorithm = Some("merge".into());
        spec.definer = Some("CURRENT_USER()".into());
        spec.sql_security = Some("invoker".into());
        spec.check_option = Some("cascaded".into());

        let built = build_mysql_view_ddl("orders", &ViewDdlAction::Replace { spec }).unwrap();
        assert_eq!(built.risk_level, ObjectDdlRiskLevel::Medium);
        assert_eq!(
            built.statements[0],
            "CREATE OR REPLACE ALGORITHM = MERGE SQL SECURITY INVOKER VIEW `orders`.`open_orders` AS\nSELECT id FROM orders WHERE status = 'open'\nWITH CASCADED CHECK OPTION"
        );
        assert!(!built.statements[0].contains("DEFINER"));

        // Explicit user@host definer is quoted safely
        let mut explicit = sample_view_spec("orders", "v_admin", "SELECT 1");
        explicit.definer = Some("admin@%".into());
        let built_explicit =
            build_mysql_view_ddl("orders", &ViewDdlAction::Create { spec: explicit }).unwrap();
        assert!(built_explicit.statements[0].contains("DEFINER = `admin`@`%`"));

        // Cross-database target is rejected
        let cross_db = sample_view_spec("other_db", "v_cross", "SELECT 1");
        assert!(build_mysql_view_ddl("orders", &ViewDdlAction::Create { spec: cross_db }).is_err());

        // Materialized view rejected on MySQL
        let mut mat = sample_view_spec("orders", "mv", "SELECT 1");
        mat.materialized = true;
        assert!(build_mysql_view_ddl("orders", &ViewDdlAction::Create { spec: mat }).is_err());
    }

    #[test]
    fn builds_sqlite_view_ddl_and_enforces_main_schema() {
        let spec = sample_view_spec(
            "main",
            "active_items",
            "SELECT id, label FROM items WHERE active = 1;",
        );
        let created = build_sqlite_view_ddl(&ViewDdlAction::Create { spec: spec.clone() }).unwrap();
        assert_eq!(
            created.statements,
            vec![
                "CREATE VIEW \"main\".\"active_items\" AS\nSELECT id, label FROM items WHERE active = 1"
            ]
        );

        let replaced = build_sqlite_view_ddl(&ViewDdlAction::Replace { spec }).unwrap();
        assert_eq!(
            replaced.statements,
            vec![
                "DROP VIEW IF EXISTS \"main\".\"active_items\"",
                "CREATE VIEW \"main\".\"active_items\" AS\nSELECT id, label FROM items WHERE active = 1"
            ]
        );

        let dropped = build_sqlite_view_ddl(&ViewDdlAction::Drop {
            schema: "main".into(),
            name: "active_items".into(),
            materialized: false,
            cascade: false,
        })
        .unwrap();
        assert_eq!(dropped.risk_level, ObjectDdlRiskLevel::High);
        assert_eq!(
            dropped.statements,
            vec!["DROP VIEW \"main\".\"active_items\""]
        );

        // Non-main schema or reserved sqlite_ prefix rejected
        let non_main = sample_view_spec("temp", "bad_view", "SELECT 1");
        assert!(build_sqlite_view_ddl(&ViewDdlAction::Create { spec: non_main }).is_err());
        let reserved = sample_view_spec("main", "sqlite_bad", "SELECT 1");
        assert!(build_sqlite_view_ddl(&ViewDdlAction::Create { spec: reserved }).is_err());
    }

    #[test]
    fn rejects_multistatement_and_non_select_injection_in_view_bodies() {
        let attacks = [
            "SELECT 1; DROP TABLE users",
            "DELETE FROM users",
            "INSERT INTO users VALUES (1)",
            "SHOW TABLES",
            "EXPLAIN SELECT 1",
            "SELECT * FROM users FOR UPDATE",
            "SELECT 1\0",
        ];
        for attack in attacks {
            assert!(
                build_postgres_view_ddl(&ViewDdlAction::Create {
                    spec: sample_view_spec("public", "v", attack),
                })
                .is_err(),
                "PG accepted {attack}"
            );
            assert!(
                build_mysql_view_ddl(
                    "app",
                    &ViewDdlAction::Create {
                        spec: sample_view_spec("app", "v", attack),
                    }
                )
                .is_err(),
                "MySQL accepted {attack}"
            );
            assert!(
                build_sqlite_view_ddl(&ViewDdlAction::Create {
                    spec: sample_view_spec("main", "v", attack),
                })
                .is_err(),
                "SQLite accepted {attack}"
            );
        }

        // MySQL executable comment rejected
        assert!(matches!(
            build_mysql_view_ddl(
                "app",
                &ViewDdlAction::Create {
                    spec: sample_view_spec("app", "v", "SELECT /*!50000 1 */"),
                }
            ),
            Err(DdlError::MySqlComment)
        ));
    }

    #[test]
    fn validates_postgres_routine_create_replace_and_drop_signatures() {
        let fn_sql = r"
            CREATE OR REPLACE FUNCTION public.add_numbers(a integer, b integer)
            RETURNS integer
            LANGUAGE plpgsql
            AS $$
            BEGIN
                RETURN a + b;
            END;
            $$;
        ";
        let built = build_postgres_routine_ddl(&RoutineDdlAction::Replace {
            routine_kind: RoutineKind::Function,
            schema: "public".into(),
            name: "add_numbers".into(),
            existing_signature: Some("add_numbers(integer, integer)".into()),
            ddl_sql: fn_sql.into(),
        })
        .unwrap();
        assert_eq!(built.statements.len(), 1);
        assert_eq!(built.risk_level, ObjectDdlRiskLevel::Medium);

        // Wrong routine kind rejected
        assert!(
            build_postgres_routine_ddl(&RoutineDdlAction::Create {
                routine_kind: RoutineKind::Procedure,
                schema: "public".into(),
                name: "add_numbers".into(),
                ddl_sql: fn_sql.into(),
            })
            .is_err()
        );

        // Multi-statement injection rejected
        let injected = format!("{fn_sql}\nDROP TABLE users;");
        assert!(
            build_postgres_routine_ddl(&RoutineDdlAction::Create {
                routine_kind: RoutineKind::Function,
                schema: "public".into(),
                name: "add_numbers".into(),
                ddl_sql: injected,
            })
            .is_err()
        );

        // Valid DROP with signature
        let drop_sig = build_postgres_routine_ddl(&RoutineDdlAction::Drop {
            routine_kind: RoutineKind::Function,
            schema: "public".into(),
            name: "add_numbers".into(),
            signature: Some("add_numbers(integer, text)".into()),
            identity_arguments: None,
            cascade: true,
        })
        .unwrap();
        assert_eq!(drop_sig.risk_level, ObjectDdlRiskLevel::High);
        assert_eq!(
            drop_sig.statements,
            vec!["DROP FUNCTION \"public\".\"add_numbers\"(integer, text) CASCADE"]
        );

        // Valid DROP with bare name
        let drop_bare = build_postgres_routine_ddl(&RoutineDdlAction::Drop {
            routine_kind: RoutineKind::Procedure,
            schema: "public".into(),
            name: "archive_old".into(),
            signature: None,
            identity_arguments: None,
            cascade: false,
        })
        .unwrap();
        assert_eq!(
            drop_bare.statements,
            vec!["DROP PROCEDURE \"public\".\"archive_old\""]
        );

        // Valid DROP with identityArguments (e.g., from PG ProgramDefinition.key.name + args)
        let drop_identity = build_postgres_routine_ddl(&RoutineDdlAction::Drop {
            routine_kind: RoutineKind::Function,
            schema: "public".into(),
            name: "add_numbers(integer, integer)".into(),
            signature: None,
            identity_arguments: Some("integer, integer".into()),
            cascade: false,
        })
        .unwrap();
        assert_eq!(
            drop_identity.statements,
            vec!["DROP FUNCTION \"public\".\"add_numbers\"(integer, integer)"]
        );

        // Signature injection rejected
        for bad_sig in [
            "add_numbers(integer); DROP TABLE users",
            "add_numbers(integer) CASCADE",
            "add_numbers(integer /* comment */)",
            "add_numbers('x')",
            "add_numbers(integer",
        ] {
            assert!(
                build_postgres_routine_ddl(&RoutineDdlAction::Drop {
                    routine_kind: RoutineKind::Function,
                    schema: "public".into(),
                    name: "add_numbers".into(),
                    signature: Some(bad_sig.into()),
                    identity_arguments: None,
                    cascade: false,
                })
                .is_err(),
                "accepted bad PG drop signature: {bad_sig}"
            );
        }
    }

    #[test]
    fn validates_mysql_compound_routines_and_rejects_injections() {
        let compound_fn = r"
            CREATE DEFINER = CURRENT_USER() FUNCTION `app`.`calc_tax`(amount DECIMAL(10,2))
            RETURNS DECIMAL(10,2)
            DETERMINISTIC
            READS SQL DATA
            COMMENT 'Calculates 10% tax'
            BEGIN
                DECLARE tax DECIMAL(10,2);
                SET tax = amount * 0.10;
                RETURN tax;
            END
        ";
        let created = build_mysql_routine_ddl(
            "app",
            &RoutineDdlAction::Create {
                routine_kind: RoutineKind::Function,
                schema: "app".into(),
                name: "calc_tax".into(),
                ddl_sql: compound_fn.into(),
            },
        )
        .unwrap();
        assert_eq!(created.statements.len(), 1);
        assert_eq!(created.risk_level, ObjectDdlRiskLevel::Medium);

        let replaced = build_mysql_routine_ddl(
            "app",
            &RoutineDdlAction::Replace {
                routine_kind: RoutineKind::Function,
                schema: "app".into(),
                name: "calc_tax".into(),
                existing_signature: None,
                ddl_sql: compound_fn.into(),
            },
        )
        .unwrap();
        assert_eq!(replaced.statements.len(), 2);
        assert_eq!(replaced.risk_level, ObjectDdlRiskLevel::High);
        assert_eq!(
            replaced.statements[0],
            "DROP FUNCTION IF EXISTS `app`.`calc_tax`"
        );

        // Compound procedure with IF / CASE / nested BEGIN
        let compound_proc = r"
            CREATE PROCEDURE `app`.`sync_orders`(IN target_id INT)
            SQL SECURITY INVOKER
            BEGIN
                IF target_id > 0 THEN
                    UPDATE orders SET synced = 1 WHERE id = target_id;
                END IF;
                INSERT INTO sync_log(order_id) VALUES (target_id);
            END;
        ";
        assert!(
            build_mysql_routine_ddl(
                "app",
                &RoutineDdlAction::Create {
                    routine_kind: RoutineKind::Procedure,
                    schema: "app".into(),
                    name: "sync_orders".into(),
                    ddl_sql: compound_proc.into(),
                },
            )
            .is_ok()
        );

        // Drop procedure
        let dropped = build_mysql_routine_ddl(
            "app",
            &RoutineDdlAction::Drop {
                routine_kind: RoutineKind::Procedure,
                schema: "app".into(),
                name: "sync_orders".into(),
                signature: None,
                identity_arguments: None,
                cascade: false,
            },
        )
        .unwrap();
        assert_eq!(dropped.risk_level, ObjectDdlRiskLevel::High);
        assert_eq!(
            dropped.statements,
            vec!["DROP PROCEDURE `app`.`sync_orders`"]
        );
    }

    #[test]
    fn accepts_frontend_wire_aliases_for_view_and_routine_actions() {
        let view_json = serde_json::json!({
            "kind": "create",
            "spec": {
                "schema": "orders",
                "name": "open_orders",
                "query": "SELECT 1",
                "securityType": "INVOKER",
                "withData": null
            }
        });
        let view_action: ViewDdlAction = serde_json::from_value(view_json).unwrap();
        let built_view = build_mysql_view_ddl("orders", &view_action).unwrap();
        assert!(built_view.statements[0].contains("SQL SECURITY INVOKER"));

        let routine_json = serde_json::json!({
            "kind": "create",
            "routineKind": "function",
            "schema": "orders",
            "name": "fn_one",
            "sql": "CREATE FUNCTION `orders`.`fn_one`() RETURNS INT DETERMINISTIC RETURN 1"
        });
        let routine_action: RoutineDdlAction = serde_json::from_value(routine_json).unwrap();
        assert!(build_mysql_routine_ddl("orders", &routine_action).is_ok());
    }

    #[test]
    fn rejects_mysql_routine_injections_unbalanced_blocks_and_cross_db_targets() {
        let compound_fn =
            "CREATE FUNCTION `app`.`calc_tax`(a INT) RETURNS INT DETERMINISTIC BEGIN RETURN a; END";

        // Trailing injected statement after END; rejected
        let injected = format!("{compound_fn}; DROP TABLE users;");
        assert!(
            build_mysql_routine_ddl(
                "app",
                &RoutineDdlAction::Create {
                    routine_kind: RoutineKind::Function,
                    schema: "app".into(),
                    name: "calc_tax".into(),
                    ddl_sql: injected,
                },
            )
            .is_err()
        );

        // Unbalanced BEGIN ... (no END) rejected
        let unbalanced = "CREATE FUNCTION `app`.`bad`() RETURNS INT DETERMINISTIC BEGIN RETURN 1;";
        assert!(
            build_mysql_routine_ddl(
                "app",
                &RoutineDdlAction::Create {
                    routine_kind: RoutineKind::Function,
                    schema: "app".into(),
                    name: "bad".into(),
                    ddl_sql: unbalanced.into(),
                },
            )
            .is_err()
        );

        // Cross-database target inside SQL header rejected
        let cross_db = "CREATE FUNCTION `other_db`.`calc_tax`() RETURNS INT DETERMINISTIC RETURN 1";
        assert!(
            build_mysql_routine_ddl(
                "app",
                &RoutineDdlAction::Create {
                    routine_kind: RoutineKind::Function,
                    schema: "app".into(),
                    name: "calc_tax".into(),
                    ddl_sql: cross_db.into(),
                },
            )
            .is_err()
        );

        // Executable comment rejected
        let exec_comment = "CREATE /*!50000 DEFINER=root@localhost */ FUNCTION `app`.`f`() RETURNS INT DETERMINISTIC RETURN 1";
        assert!(matches!(
            build_mysql_routine_ddl(
                "app",
                &RoutineDdlAction::Create {
                    routine_kind: RoutineKind::Function,
                    schema: "app".into(),
                    name: "f".into(),
                    ddl_sql: exec_comment.into(),
                },
            ),
            Err(DdlError::MySqlComment)
        ));
    }

    #[test]
    fn rejects_routine_name_mismatch_on_mysql_create_and_replace() {
        // MySQL Replace: renaming inside SQL editor would drop old_name and create new_name.
        let replace_err = build_mysql_routine_ddl(
            "app",
            &RoutineDdlAction::Replace {
                routine_kind: RoutineKind::Function,
                schema: "app".into(),
                name: "old_fn".into(),
                existing_signature: None,
                ddl_sql: "CREATE FUNCTION `app`.`new_fn`() RETURNS INT DETERMINISTIC RETURN 1"
                    .into(),
            },
        )
        .unwrap_err();
        assert!(replace_err.to_string().contains("does not match"));

        // MySQL Create: header name disagrees with action.name.
        let create_err = build_mysql_routine_ddl(
            "app",
            &RoutineDdlAction::Create {
                routine_kind: RoutineKind::Procedure,
                schema: "app".into(),
                name: "expected_proc".into(),
                ddl_sql: "CREATE PROCEDURE `app`.`other_proc`() BEGIN SELECT 1; END".into(),
            },
        )
        .unwrap_err();
        assert!(create_err.to_string().contains("does not match"));

        // MySQL matches routine names case-insensitively.
        assert!(
            build_mysql_routine_ddl(
                "app",
                &RoutineDdlAction::Create {
                    routine_kind: RoutineKind::Function,
                    schema: "app".into(),
                    name: "calc_tax".into(),
                    ddl_sql:
                        "CREATE FUNCTION `app`.`CALC_TAX`() RETURNS INT DETERMINISTIC RETURN 1"
                            .into(),
                },
            )
            .is_ok()
        );
    }

    #[test]
    fn rejects_routine_name_mismatch_on_postgres_create_and_replace() {
        // Strips `(args...)` from action.name and allows case-insensitive unquoted match.
        assert!(
            build_postgres_routine_ddl(&RoutineDdlAction::Replace {
                routine_kind: RoutineKind::Function,
                schema: "public".into(),
                name: "add_numbers(integer, integer)".into(),
                existing_signature: Some("add_numbers(integer, integer)".into()),
                ddl_sql:
                    "CREATE OR REPLACE FUNCTION public.ADD_NUMBERS(a int, b int) RETURNS int LANGUAGE sql AS $$ SELECT a + b $$"
                        .into(),
            })
            .is_ok()
        );

        let replace_err = build_postgres_routine_ddl(&RoutineDdlAction::Replace {
            routine_kind: RoutineKind::Function,
            schema: "public".into(),
            name: "add_numbers(integer, integer)".into(),
            existing_signature: Some("add_numbers(integer, integer)".into()),
            ddl_sql:
                "CREATE OR REPLACE FUNCTION public.renamed_numbers(a int, b int) RETURNS int LANGUAGE sql AS $$ SELECT a + b $$"
                    .into(),
        })
        .unwrap_err();
        assert!(replace_err.to_string().contains("does not match"));

        let create_err = build_postgres_routine_ddl(&RoutineDdlAction::Create {
            routine_kind: RoutineKind::Procedure,
            schema: "public".into(),
            name: "run_job".into(),
            ddl_sql: "CREATE PROCEDURE public.other_job() LANGUAGE sql AS $$ SELECT 1 $$".into(),
        })
        .unwrap_err();
        assert!(create_err.to_string().contains("does not match"));

        // Quoted PG routine names require exact case match.
        assert!(
            build_postgres_routine_ddl(&RoutineDdlAction::Create {
                routine_kind: RoutineKind::Function,
                schema: "public".into(),
                name: "MyFunc(integer)".into(),
                ddl_sql:
                    "CREATE FUNCTION public.\"MyFunc\"(a int) RETURNS int LANGUAGE sql AS $$ SELECT a $$"
                        .into(),
            })
            .is_ok()
        );
        assert!(
            build_postgres_routine_ddl(&RoutineDdlAction::Create {
                routine_kind: RoutineKind::Function,
                schema: "public".into(),
                name: "MyFunc(integer)".into(),
                ddl_sql:
                    "CREATE FUNCTION public.\"myfunc\"(a int) RETURNS int LANGUAGE sql AS $$ SELECT a $$"
                        .into(),
            })
            .is_err()
        );
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn builds_mysql_alter_characteristics_and_formats_grant_warnings_and_restore_errors() {
        let alter = build_mysql_routine_ddl(
            "shop",
            &RoutineDdlAction::AlterCharacteristics {
                routine_kind: RoutineKind::Procedure,
                schema: "shop".into(),
                name: "reconcile_orders".into(),
                sql_security: Some("INVOKER".into()),
                sql_data_access: Some("READS SQL DATA".into()),
                comment: Some("Updated 'nightly' job".into()),
            },
        )
        .unwrap();
        assert_eq!(alter.risk_level, ObjectDdlRiskLevel::Medium);
        assert_eq!(
            alter.statements,
            vec![
                "ALTER PROCEDURE `shop`.`reconcile_orders` READS SQL DATA SQL SECURITY INVOKER COMMENT 'Updated ''nightly'' job'"
            ]
        );
        assert!(alter.warnings.is_empty());

        // Clearing comment to empty string is valid.
        let clear_comment = build_mysql_routine_ddl(
            "shop",
            &RoutineDdlAction::AlterCharacteristics {
                routine_kind: RoutineKind::Function,
                schema: "shop".into(),
                name: "calc_tax".into(),
                sql_security: None,
                sql_data_access: None,
                comment: Some(String::new()),
            },
        )
        .unwrap();
        assert_eq!(
            clear_comment.statements,
            vec!["ALTER FUNCTION `shop`.`calc_tax` COMMENT ''"]
        );

        // Reject empty characteristic set, invalid access, executable comment, and PostgreSQL.
        assert!(
            build_mysql_routine_ddl(
                "shop",
                &RoutineDdlAction::AlterCharacteristics {
                    routine_kind: RoutineKind::Procedure,
                    schema: "shop".into(),
                    name: "reconcile_orders".into(),
                    sql_security: None,
                    sql_data_access: None,
                    comment: None,
                },
            )
            .is_err()
        );
        assert!(
            build_mysql_routine_ddl(
                "shop",
                &RoutineDdlAction::AlterCharacteristics {
                    routine_kind: RoutineKind::Procedure,
                    schema: "shop".into(),
                    name: "reconcile_orders".into(),
                    sql_security: None,
                    sql_data_access: Some("INVALID".into()),
                    comment: None,
                },
            )
            .is_err()
        );
        assert!(matches!(
            build_mysql_routine_ddl(
                "shop",
                &RoutineDdlAction::AlterCharacteristics {
                    routine_kind: RoutineKind::Procedure,
                    schema: "shop".into(),
                    name: "reconcile_orders".into(),
                    sql_security: None,
                    sql_data_access: None,
                    comment: Some("/*!50000 bad */".into()),
                },
            ),
            Err(DdlError::MySqlComment)
        ));
        assert!(
            build_postgres_routine_ddl(&RoutineDdlAction::AlterCharacteristics {
                routine_kind: RoutineKind::Procedure,
                schema: "public".into(),
                name: "p".into(),
                sql_security: Some("INVOKER".into()),
                sql_data_access: None,
                comment: None,
            })
            .is_err()
        );

        // Grant warnings
        assert_eq!(
            build_mysql_replace_grants_warning(
                RoutineKind::Procedure,
                "shop",
                "reconcile_orders",
                &MysqlRoutineGrantsInspection::NoneFound,
            ),
            None
        );
        let existing_warn = build_mysql_replace_grants_warning(
            RoutineKind::Procedure,
            "shop",
            "reconcile_orders",
            &MysqlRoutineGrantsInspection::ExistingGrants(vec![
                "'app_caller'@'%' (Execute)".into(),
            ]),
        )
        .unwrap();
        assert!(existing_warn.contains("'app_caller'@'%' (Execute)"));
        assert!(existing_warn.contains("EXECUTE"));

        let unavail_warn = build_mysql_replace_grants_warning(
            RoutineKind::Function,
            "shop",
            "calc_tax",
            &MysqlRoutineGrantsInspection::Unavailable,
        )
        .unwrap();
        assert!(unavail_warn.contains("mysql.procs_priv"));
        assert!(unavail_warn.contains("EXECUTE"));

        // Restore outcomes after CREATE failure
        let restored = format_mysql_replace_create_failure(
            &DdlError::Database("syntax error near END".into()),
            MysqlRestoreOutcome::Restored,
        );
        assert!(
            restored
                .to_string()
                .contains("restored from the pre-drop SHOW CREATE backup")
        );
        assert_eq!(restored.audit_message(), "Database error");

        let backup_sql = "CREATE PROCEDURE `shop`.`reconcile_orders`() BEGIN SELECT 1; END";
        let failed_restore = format_mysql_replace_create_failure(
            &DdlError::Database("Access denied for DEFINER".into()),
            MysqlRestoreOutcome::RestoreFailed {
                restore_error: "connection closed".into(),
                backup_sql: backup_sql.into(),
            },
        );
        assert!(failed_restore.to_string().contains(backup_sql));
        assert!(failed_restore.to_string().contains("connection closed"));
        assert_eq!(failed_restore.audit_message(), "Database error");
    }
}
