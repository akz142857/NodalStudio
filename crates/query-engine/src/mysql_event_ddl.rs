//! Deterministic `MySQL` scheduled event DDL builder and non-prepared executor.
//!
//! `MySQL` rejects `CREATE EVENT`, `ALTER EVENT`, and `DROP EVENT` under the binary prepared
//! statement protocol (Error 1295 `ER_UNSUPPORTED_PS`), and `CREATE/ALTER EVENT` inherits the
//! executing session's `@@session.time_zone`. Every event mutation therefore runs over the
//! text protocol (`sqlx::raw_sql`) on a dedicated, immediately-detached connection with an
//! explicit `SET SESSION time_zone` whenever a time zone is specified.

use std::{fmt::Write as _, time::Duration};

use chrono::{NaiveDate, NaiveTime};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, Connection as _, MySqlPool};

use crate::{
    schema_ddl::{DdlError, WIRE_TIMEOUT, after_dispatch, database_error},
    sql_risk::{SqlDialectKind, split_sql_statements},
};

const MAX_IDENTIFIER_CHARS: usize = 64;
const MAX_DEFINER_USER_CHARS: usize = 80;
const MAX_DEFINER_HOST_CHARS: usize = 255;
const MAX_TIME_ZONE_CHARS: usize = 64;
const MAX_COMMENT_BYTES: usize = 4 * 1024;
const MAX_EVENT_BODY_BYTES: usize = 256 * 1024;
const SETUP_TIMEOUT: Duration = Duration::from_secs(5);
const SCHEDULER_STATUS_TIMEOUT: Duration = Duration::from_secs(5);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

const SIMPLE_INTERVAL_FIELDS: &[&str] = &[
    "MICROSECOND",
    "SECOND",
    "MINUTE",
    "HOUR",
    "DAY",
    "WEEK",
    "MONTH",
    "QUARTER",
    "YEAR",
];

const COMPOUND_INTERVAL_FIELDS: &[&str] = &[
    "SECOND_MICROSECOND",
    "MINUTE_MICROSECOND",
    "MINUTE_SECOND",
    "HOUR_MICROSECOND",
    "HOUR_SECOND",
    "HOUR_MINUTE",
    "DAY_MICROSECOND",
    "DAY_SECOND",
    "DAY_MINUTE",
    "DAY_HOUR",
    "YEAR_MONTH",
];

/// Target runtime status clause in `CREATE EVENT` / `ALTER EVENT`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MySqlEventTargetStatus {
    #[serde(rename = "ENABLE")]
    Enable,
    #[serde(rename = "DISABLE")]
    Disable,
    #[serde(rename = "DISABLE ON SLAVE")]
    DisableOnSlave,
}

impl MySqlEventTargetStatus {
    #[must_use]
    pub const fn as_sql(self) -> &'static str {
        match self {
            Self::Enable => "ENABLE",
            Self::Disable => "DISABLE",
            Self::DisableOnSlave => "DISABLE ON SLAVE",
        }
    }
}

/// Risk level assigned to a generated `MySQL` event DDL action.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MySqlEventRiskLevel {
    Medium,
    High,
}

/// Structured `ON SCHEDULE` specification for a `MySQL` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    from = "WireMySqlEventScheduleSpec",
    tag = "kind",
    rename_all = "camelCase"
)]
pub enum MySqlEventScheduleSpec {
    #[serde(rename_all = "camelCase")]
    At {
        at: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        interval_value: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        interval_field: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Every {
        interval_value: String,
        interval_field: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        starts: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        starts_interval_value: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        starts_interval_field: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ends: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ends_interval_value: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ends_interval_field: Option<String>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireIntervalOffset {
    value: String,
    unit: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum WireMySqlEventScheduleSpec {
    #[serde(rename_all = "camelCase")]
    At {
        #[serde(alias = "timestamp")]
        at: String,
        #[serde(default)]
        interval_value: Option<String>,
        #[serde(default)]
        interval_field: Option<String>,
        #[serde(default)]
        interval: Option<WireIntervalOffset>,
    },
    #[serde(rename_all = "camelCase")]
    Every {
        interval_value: String,
        interval_field: String,
        #[serde(default)]
        starts: Option<String>,
        #[serde(default)]
        starts_interval_value: Option<String>,
        #[serde(default)]
        starts_interval_field: Option<String>,
        #[serde(default)]
        starts_interval: Option<WireIntervalOffset>,
        #[serde(default)]
        ends: Option<String>,
        #[serde(default)]
        ends_interval_value: Option<String>,
        #[serde(default)]
        ends_interval_field: Option<String>,
        #[serde(default)]
        ends_interval: Option<WireIntervalOffset>,
    },
}

impl From<WireMySqlEventScheduleSpec> for MySqlEventScheduleSpec {
    fn from(wire: WireMySqlEventScheduleSpec) -> Self {
        match wire {
            WireMySqlEventScheduleSpec::At {
                at,
                interval_value,
                interval_field,
                interval,
            } => {
                let (interval_value, interval_field) =
                    match (interval_value, interval_field, interval) {
                        (None, None, Some(offset)) => (Some(offset.value), Some(offset.unit)),
                        (val, field, _) => (val, field),
                    };
                Self::At {
                    at,
                    interval_value,
                    interval_field,
                }
            }
            WireMySqlEventScheduleSpec::Every {
                interval_value,
                interval_field,
                starts,
                starts_interval_value,
                starts_interval_field,
                starts_interval,
                ends,
                ends_interval_value,
                ends_interval_field,
                ends_interval,
            } => {
                let (starts_interval_value, starts_interval_field) = match (
                    starts_interval_value,
                    starts_interval_field,
                    starts_interval,
                ) {
                    (None, None, Some(offset)) => (Some(offset.value), Some(offset.unit)),
                    (val, field, _) => (val, field),
                };
                let (ends_interval_value, ends_interval_field) =
                    match (ends_interval_value, ends_interval_field, ends_interval) {
                        (None, None, Some(offset)) => (Some(offset.value), Some(offset.unit)),
                        (val, field, _) => (val, field),
                    };
                Self::Every {
                    interval_value,
                    interval_field,
                    starts,
                    starts_interval_value,
                    starts_interval_field,
                    ends,
                    ends_interval_value,
                    ends_interval_field,
                }
            }
        }
    }
}

/// Complete structured specification for creating or altering a `MySQL` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MySqlEventSpec {
    pub schema: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definer: Option<String>,
    pub schedule: MySqlEventScheduleSpec,
    pub on_completion: String,
    pub status: MySqlEventTargetStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    pub body: String,
}

/// Supported `MySQL` event management actions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MySqlEventAction {
    #[serde(rename_all = "camelCase")]
    Create { spec: MySqlEventSpec },
    #[serde(rename_all = "camelCase")]
    Alter { spec: MySqlEventSpec },
    #[serde(rename_all = "camelCase")]
    SetStatus {
        schema: String,
        name: String,
        status: MySqlEventTargetStatus,
    },
    #[serde(rename_all = "camelCase")]
    Drop { schema: String, name: String },
}

/// Deterministically rendered `MySQL` event DDL ready for preview or execution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltMySqlEventDdl {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub set_time_zone_sql: Option<String>,
    pub ddl_sql: String,
    pub risk_level: MySqlEventRiskLevel,
    pub summary: String,
}

impl BuiltMySqlEventDdl {
    /// Formats a combined preview string showing both session time zone setup (when present)
    /// and the event DDL statement.
    #[must_use]
    pub fn combined_preview(&self) -> String {
        match &self.set_time_zone_sql {
            Some(tz_sql) => format!("{tz_sql};\n{}", self.ddl_sql),
            None => self.ddl_sql.clone(),
        }
    }
}

/// Validates a structured `MySQL` event action against `database` and renders deterministic DDL.
///
/// # Errors
/// Returns [`DdlError::Validation`] or [`DdlError::MySqlComment`] when any identifier, schema
/// target, schedule, definer, time zone, comment, or event body fails strict validation.
pub fn build_mysql_event_ddl(
    database: &str,
    action: &MySqlEventAction,
) -> Result<BuiltMySqlEventDdl, DdlError> {
    validate_identifier(database, "Target database")?;
    match action {
        MySqlEventAction::Create { spec } => build_create_or_alter(database, spec, true),
        MySqlEventAction::Alter { spec } => build_create_or_alter(database, spec, false),
        MySqlEventAction::SetStatus {
            schema,
            name,
            status,
        } => {
            validate_target_event(database, schema, name)?;
            let qualified = format!("{}.{}", quote_ident(schema), quote_ident(name));
            Ok(BuiltMySqlEventDdl {
                set_time_zone_sql: None,
                ddl_sql: format!("ALTER EVENT {qualified} {}", status.as_sql()),
                risk_level: MySqlEventRiskLevel::Medium,
                summary: format!(
                    "Set MySQL event {schema}.{name} status to {}",
                    status.as_sql()
                ),
            })
        }
        MySqlEventAction::Drop { schema, name } => {
            validate_target_event(database, schema, name)?;
            let qualified = format!("{}.{}", quote_ident(schema), quote_ident(name));
            Ok(BuiltMySqlEventDdl {
                set_time_zone_sql: None,
                ddl_sql: format!("DROP EVENT {qualified}"),
                risk_level: MySqlEventRiskLevel::High,
                summary: format!("Drop MySQL event {schema}.{name}"),
            })
        }
    }
}

/// Executes a structured `MySQL` event DDL action over the non-prepared text protocol on a
/// dedicated, immediately-detached connection.
///
/// # Errors
/// Returns validation, database, or unknown-outcome errors.
pub async fn execute_mysql_event_ddl(
    pool: &MySqlPool,
    database: &str,
    action: &MySqlEventAction,
) -> Result<BuiltMySqlEventDdl, DdlError> {
    let built = build_mysql_event_ddl(database, action)?;
    // Immediately detach so session-scoped sql_mode, lock timeouts, and time_zone never leak.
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
    if let Some(tz_sql) = &built.set_time_zone_sql {
        tokio::time::timeout(
            SETUP_TIMEOUT,
            sqlx::raw_sql(AssertSqlSafe(tz_sql.clone())).execute(&mut conn),
        )
        .await
        .map_err(|_| DdlError::Timeout)?
        .map_err(|error| database_error(&error))?;
    }
    // Use raw_sql (TEXT protocol), never prepared statements, to avoid MySQL Error 1295.
    let result = tokio::time::timeout(
        WIRE_TIMEOUT,
        sqlx::raw_sql(AssertSqlSafe(built.ddl_sql.clone())).execute(&mut conn),
    )
    .await;
    if result.is_ok() {
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, conn.close()).await;
    } else {
        drop(conn);
    }
    result
        .map_err(|_| DdlError::OutcomeUnknown)?
        .map(|_| built)
        .map_err(|error| after_dispatch(&error))
}

/// Queries the server's `@@GLOBAL.event_scheduler` status (`ON`, `OFF`, or `DISABLED`).
///
/// # Errors
/// Returns [`DdlError::Timeout`] or [`DdlError::Database`] if the server variable cannot be read.
pub async fn read_mysql_event_scheduler_status(pool: &MySqlPool) -> Result<String, DdlError> {
    let status: String = tokio::time::timeout(
        SCHEDULER_STATUS_TIMEOUT,
        sqlx::query_scalar("SELECT CAST(@@GLOBAL.event_scheduler AS CHAR)").fetch_one(pool),
    )
    .await
    .map_err(|_| DdlError::Timeout)?
    .map_err(|error| database_error(&error))?;
    Ok(status.trim().to_ascii_uppercase())
}

fn build_create_or_alter(
    database: &str,
    spec: &MySqlEventSpec,
    is_create: bool,
) -> Result<BuiltMySqlEventDdl, DdlError> {
    validate_target_event(database, &spec.schema, &spec.name)?;
    let definer_clause = format_definer(spec.definer.as_deref())?;
    let schedule_clause = format_schedule(&spec.schedule)?;
    let on_completion = validate_on_completion(&spec.on_completion)?;
    let set_time_zone_sql = format_time_zone_sql(spec.time_zone.as_deref())?;
    let comment_clause = format_comment(spec.comment.as_deref(), is_create)?;
    let body = validate_event_body(&spec.body)?;

    let verb = if is_create { "CREATE" } else { "ALTER" };
    let qualified = format!("{}.{}", quote_ident(&spec.schema), quote_ident(&spec.name));
    let mut ddl = String::new();
    if let Some(definer) = definer_clause {
        let _ = writeln!(ddl, "{verb} {definer} EVENT {qualified}");
    } else {
        let _ = writeln!(ddl, "{verb} EVENT {qualified}");
    }
    let _ = writeln!(ddl, "ON SCHEDULE {schedule_clause}");
    let _ = writeln!(ddl, "ON COMPLETION {on_completion}");
    let _ = writeln!(ddl, "{}", spec.status.as_sql());
    if let Some(comment) = comment_clause {
        let _ = writeln!(ddl, "{comment}");
    }
    let _ = write!(ddl, "DO\n{body}");

    let statements = split_sql_statements(SqlDialectKind::MySql, &ddl);
    if statements.len() != 1 {
        return Err(DdlError::Validation(
            "Event body must form exactly one MySQL statement; multiple statements are not allowed."
                .into(),
        ));
    }

    let summary = if is_create {
        format!("Create MySQL event {}.{}", spec.schema, spec.name)
    } else {
        format!("Alter MySQL event {}.{}", spec.schema, spec.name)
    };

    Ok(BuiltMySqlEventDdl {
        set_time_zone_sql,
        ddl_sql: ddl,
        risk_level: MySqlEventRiskLevel::Medium,
        summary,
    })
}

fn reject_nul_and_executable_comments(input: &str, label: &str) -> Result<(), DdlError> {
    if input.contains('\0') {
        return Err(DdlError::Validation(format!(
            "{label} cannot contain NUL bytes."
        )));
    }
    if ["/*!", "/*+", "/*M!", "/*m!"]
        .iter()
        .any(|marker| input.contains(marker))
    {
        return Err(DdlError::MySqlComment);
    }
    Ok(())
}

fn validate_identifier(value: &str, label: &str) -> Result<(), DdlError> {
    reject_nul_and_executable_comments(value, label)?;
    if value.trim().is_empty() {
        return Err(DdlError::Validation(format!("{label} cannot be empty.")));
    }
    if value.chars().count() > MAX_IDENTIFIER_CHARS {
        return Err(DdlError::Validation(format!(
            "{label} cannot exceed {MAX_IDENTIFIER_CHARS} characters."
        )));
    }
    if value.chars().any(char::is_control) {
        return Err(DdlError::Validation(format!(
            "{label} cannot contain control characters."
        )));
    }
    Ok(())
}

fn validate_target_event(database: &str, schema: &str, name: &str) -> Result<(), DdlError> {
    validate_identifier(schema, "Event schema")?;
    validate_identifier(name, "Event name")?;
    if schema != database {
        return Err(DdlError::Validation(format!(
            "Event schema `{schema}` does not match the selected database `{database}`."
        )));
    }
    Ok(())
}

fn quote_ident(ident: &str) -> String {
    format!("`{}`", ident.replace('`', "``"))
}

fn quote_sql_string(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len() + 2);
    escaped.push('\'');
    for ch in value.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '\'' => escaped.push_str("''"),
            '\r' => escaped.push_str("\\r"),
            '\n' => escaped.push_str("\\n"),
            _ => escaped.push(ch),
        }
    }
    escaped.push('\'');
    escaped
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

fn format_definer(definer: Option<&str>) -> Result<Option<String>, DdlError> {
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
    reject_nul_and_executable_comments(trimmed, "Definer")?;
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
        quote_ident(&user),
        quote_ident(&host)
    )))
}

fn validate_on_completion(raw: &str) -> Result<&'static str, DdlError> {
    let normalized = raw.trim().to_ascii_uppercase();
    match normalized.as_str() {
        "PRESERVE" => Ok("PRESERVE"),
        "NOT PRESERVE" => Ok("NOT PRESERVE"),
        _ => Err(DdlError::Validation(
            "ON COMPLETION must be PRESERVE or NOT PRESERVE.".into(),
        )),
    }
}

fn format_time_zone_sql(time_zone: Option<&str>) -> Result<Option<String>, DdlError> {
    let Some(raw) = time_zone else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    reject_nul_and_executable_comments(trimmed, "Time zone")?;
    if trimmed.chars().count() > MAX_TIME_ZONE_CHARS {
        return Err(DdlError::Validation(format!(
            "Time zone cannot exceed {MAX_TIME_ZONE_CHARS} characters."
        )));
    }
    let normalized = validate_time_zone_value(trimmed)?;
    Ok(Some(format!(
        "SET SESSION time_zone = {}",
        quote_sql_string(&normalized)
    )))
}

fn validate_time_zone_value(tz: &str) -> Result<String, DdlError> {
    if tz.eq_ignore_ascii_case("SYSTEM") {
        return Ok("SYSTEM".into());
    }
    if tz.eq_ignore_ascii_case("UTC") {
        return Ok("UTC".into());
    }
    if tz.starts_with('+') || tz.starts_with('-') {
        let bytes = tz.as_bytes();
        if bytes.len() == 6
            && bytes[3] == b':'
            && bytes[1].is_ascii_digit()
            && bytes[2].is_ascii_digit()
            && bytes[4].is_ascii_digit()
            && bytes[5].is_ascii_digit()
        {
            let hours: u8 = tz[1..3].parse().unwrap_or(99);
            let minutes: u8 = tz[4..6].parse().unwrap_or(99);
            if hours <= 14
                && minutes <= 59
                && !(hours == 14 && minutes > 0)
                && !(tz.starts_with('-') && hours == 14)
            {
                return Ok(tz.to_owned());
            }
        }
        return Err(DdlError::Validation(
            "Numeric time zone offset must be in ±HH:MM format between -13:59 and +14:00.".into(),
        ));
    }
    let valid_iana = tz.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && !tz.contains("--")
        && !tz.contains("/*")
        && !tz.contains("*/")
        && !tz.contains("..")
        && tz
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '/' | '+' | ':' | '-'));
    if valid_iana {
        Ok(tz.to_owned())
    } else {
        Err(DdlError::Validation(
            "Time zone must be SYSTEM, UTC, ±HH:MM, or a valid IANA time zone name.".into(),
        ))
    }
}

fn format_comment(comment: Option<&str>, is_create: bool) -> Result<Option<String>, DdlError> {
    let Some(raw) = comment else {
        return Ok(None);
    };
    reject_nul_and_executable_comments(raw, "Event comment")?;
    if raw.len() > MAX_COMMENT_BYTES {
        return Err(DdlError::Validation(format!(
            "Event comment cannot exceed {MAX_COMMENT_BYTES} bytes."
        )));
    }
    if is_create && raw.is_empty() {
        return Ok(None);
    }
    Ok(Some(format!("COMMENT {}", quote_sql_string(raw))))
}

fn validate_event_body(body: &str) -> Result<&str, DdlError> {
    reject_nul_and_executable_comments(body, "Event body")?;
    if body.len() > MAX_EVENT_BODY_BYTES {
        return Err(DdlError::Validation(
            "Event body exceeds the 256 KiB size limit.".into(),
        ));
    }
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Err(DdlError::Validation("Event body cannot be empty.".into()));
    }
    validate_compound_begin_end_body(trimmed)?;
    Ok(trimmed)
}

#[allow(clippy::too_many_lines)]
fn validate_compound_begin_end_body(body: &str) -> Result<(), DdlError> {
    let bytes = body.as_bytes();
    let len = bytes.len();
    let mut i = skip_mysql_ws_and_comments(bytes, 0)?;
    if i >= len || !is_mysql_ident_start(bytes[i]) {
        return Ok(());
    }
    let first_start = i;
    i += 1;
    while i < len && is_mysql_ident_continue(bytes[i]) {
        i += 1;
    }
    let first_word = &body[first_start..i];
    let outer_label = if first_word.eq_ignore_ascii_case("BEGIN") {
        None
    } else {
        let after_first = skip_mysql_ws_and_comments(bytes, i)?;
        if after_first >= len || bytes[after_first] != b':' {
            return Ok(());
        }
        let after_colon = skip_mysql_ws_and_comments(bytes, after_first + 1)?;
        if after_colon >= len || !is_mysql_ident_start(bytes[after_colon]) {
            return Ok(());
        }
        let mut kw_end = after_colon + 1;
        while kw_end < len && is_mysql_ident_continue(bytes[kw_end]) {
            kw_end += 1;
        }
        if !body[after_colon..kw_end].eq_ignore_ascii_case("BEGIN") {
            return Ok(());
        }
        i = kw_end;
        Some(first_word)
    };

    let mut begin_depth: usize = 1;
    let mut case_depth: usize = 0;

    while i < len && begin_depth > 0 {
        i = skip_mysql_ws_and_comments(bytes, i)?;
        if i >= len {
            break;
        }
        let ch = bytes[i];
        if ch == b'\'' || ch == b'"' {
            i = skip_mysql_quoted_checked(bytes, i, ch, true)?;
            continue;
        }
        if ch == b'`' {
            i = skip_mysql_quoted_checked(bytes, i, b'`', false)?;
            continue;
        }
        if is_mysql_ident_start(ch) {
            let word_start = i;
            i += 1;
            while i < len && is_mysql_ident_continue(bytes[i]) {
                i += 1;
            }
            let word = &body[word_start..i];
            if word.eq_ignore_ascii_case("BEGIN") {
                begin_depth += 1;
            } else if word.eq_ignore_ascii_case("CASE") {
                case_depth += 1;
            } else if word.eq_ignore_ascii_case("END") {
                if let Some((next_word, next_end)) = peek_mysql_word(body, i)? {
                    if next_word.eq_ignore_ascii_case("IF")
                        || next_word.eq_ignore_ascii_case("WHILE")
                        || next_word.eq_ignore_ascii_case("LOOP")
                        || next_word.eq_ignore_ascii_case("REPEAT")
                    {
                        i = next_end;
                    } else if next_word.eq_ignore_ascii_case("CASE") {
                        case_depth = case_depth.checked_sub(1).ok_or_else(|| {
                            DdlError::Validation(
                                "Event body contains an unmatched END CASE.".into(),
                            )
                        })?;
                        i = next_end;
                    } else if case_depth > 0 {
                        case_depth -= 1;
                    } else {
                        begin_depth -= 1;
                    }
                } else if case_depth > 0 {
                    case_depth -= 1;
                } else {
                    begin_depth -= 1;
                }
            }
            continue;
        }
        i += 1;
    }

    if begin_depth != 0 || case_depth != 0 {
        return Err(DdlError::Validation(
            "Event compound BEGIN ... END body has unbalanced blocks.".into(),
        ));
    }

    // After the matching outer END, allow only optional matching label, whitespace/comments,
    // and at most one optional trailing semicolon.
    i = skip_mysql_ws_and_comments(bytes, i)?;
    if let Some(label) = outer_label
        && let Some((next_word, next_end)) = peek_mysql_word(body, i)?
        && next_word.eq_ignore_ascii_case(label)
    {
        i = skip_mysql_ws_and_comments(bytes, next_end)?;
    }
    if i < len && bytes[i] == b';' {
        i = skip_mysql_ws_and_comments(bytes, i + 1)?;
    }
    if i < len {
        return Err(DdlError::Validation(
            "Event body contains unexpected trailing tokens after the closing END.".into(),
        ));
    }
    Ok(())
}

fn skip_mysql_ws_and_comments(bytes: &[u8], mut i: usize) -> Result<usize, DdlError> {
    let len = bytes.len();
    while i < len {
        if bytes[i].is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if bytes[i] == b'-'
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
        if bytes[i] == b'#' {
            i += 1;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            let mut closed = false;
            while i + 1 < len {
                if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                return Err(DdlError::Validation(
                    "Event body contains an unclosed block comment.".into(),
                ));
            }
            continue;
        }
        break;
    }
    Ok(i)
}

fn skip_mysql_quoted_checked(
    bytes: &[u8],
    start: usize,
    quote: u8,
    backslash_escape: bool,
) -> Result<usize, DdlError> {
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
            return Ok(i + 1);
        }
        i += 1;
    }
    Err(DdlError::Validation(
        "Event body contains an unclosed quoted literal or identifier.".into(),
    ))
}

fn peek_mysql_word(body: &str, pos: usize) -> Result<Option<(&str, usize)>, DdlError> {
    let bytes = body.as_bytes();
    let start = skip_mysql_ws_and_comments(bytes, pos)?;
    if start >= bytes.len() || !is_mysql_ident_start(bytes[start]) {
        return Ok(None);
    }
    let mut end = start + 1;
    while end < bytes.len() && is_mysql_ident_continue(bytes[end]) {
        end += 1;
    }
    Ok(Some((&body[start..end], end)))
}

const fn is_mysql_ident_start(ch: u8) -> bool {
    ch.is_ascii_alphabetic() || ch == b'_'
}

const fn is_mysql_ident_continue(ch: u8) -> bool {
    ch.is_ascii_alphanumeric() || ch == b'_'
}

fn format_schedule(schedule: &MySqlEventScheduleSpec) -> Result<String, DdlError> {
    match schedule {
        MySqlEventScheduleSpec::At {
            at,
            interval_value,
            interval_field,
        } => {
            let mut clause = format!("AT {}", format_timestamp_expr(at, "AT timestamp")?);
            if let Some(offset) = format_optional_interval(
                interval_value.as_deref(),
                interval_field.as_deref(),
                "AT interval",
            )? {
                let _ = write!(clause, " + INTERVAL {offset}");
            }
            Ok(clause)
        }
        MySqlEventScheduleSpec::Every {
            interval_value,
            interval_field,
            starts,
            starts_interval_value,
            starts_interval_field,
            ends,
            ends_interval_value,
            ends_interval_field,
        } => {
            let interval = format_interval_expr(interval_value, interval_field, "EVERY interval")?;
            let mut clause = format!("EVERY {interval}");
            append_bound_clause(
                &mut clause,
                "STARTS",
                starts.as_deref(),
                starts_interval_value.as_deref(),
                starts_interval_field.as_deref(),
            )?;
            append_bound_clause(
                &mut clause,
                "ENDS",
                ends.as_deref(),
                ends_interval_value.as_deref(),
                ends_interval_field.as_deref(),
            )?;
            Ok(clause)
        }
    }
}

fn append_bound_clause(
    clause: &mut String,
    keyword: &str,
    timestamp: Option<&str>,
    interval_value: Option<&str>,
    interval_field: Option<&str>,
) -> Result<(), DdlError> {
    let trimmed_ts = timestamp.map(str::trim).filter(|value| !value.is_empty());
    let has_offset = interval_value
        .map(str::trim)
        .is_some_and(|value| !value.is_empty())
        || interval_field
            .map(str::trim)
            .is_some_and(|value| !value.is_empty());
    let Some(ts) = trimmed_ts else {
        if has_offset {
            return Err(DdlError::Validation(format!(
                "{keyword} interval offset requires a {keyword} timestamp."
            )));
        }
        return Ok(());
    };
    let ts_sql = format_timestamp_expr(ts, &format!("{keyword} timestamp"))?;
    let _ = write!(clause, " {keyword} {ts_sql}");
    if let Some(offset) = format_optional_interval(
        interval_value,
        interval_field,
        &format!("{keyword} interval"),
    )? {
        let _ = write!(clause, " + INTERVAL {offset}");
    }
    Ok(())
}

fn format_optional_interval(
    value: Option<&str>,
    field: Option<&str>,
    label: &str,
) -> Result<Option<String>, DdlError> {
    let val = value.map(str::trim).filter(|v| !v.is_empty());
    let unit = field.map(str::trim).filter(|v| !v.is_empty());
    match (val, unit) {
        (None, None) => Ok(None),
        (Some(val), Some(unit)) => Ok(Some(format_interval_expr(val, unit, label)?)),
        _ => Err(DdlError::Validation(format!(
            "{label} requires both an interval value and an interval unit."
        ))),
    }
}

fn format_interval_expr(value: &str, field: &str, label: &str) -> Result<String, DdlError> {
    reject_nul_and_executable_comments(value, label)?;
    reject_nul_and_executable_comments(field, label)?;
    let unit = field.trim().to_ascii_uppercase();
    let trimmed_val = value.trim();
    if trimmed_val.is_empty() {
        return Err(DdlError::Validation(format!(
            "{label} value cannot be empty."
        )));
    }
    if SIMPLE_INTERVAL_FIELDS.contains(&unit.as_str()) {
        if !trimmed_val.bytes().all(|b| b.is_ascii_digit()) {
            return Err(DdlError::Validation(format!(
                "{label} value for {unit} must be a positive integer."
            )));
        }
        let parsed: u64 = trimmed_val.parse().map_err(|_| {
            DdlError::Validation(format!(
                "{label} value for {unit} must be a positive integer."
            ))
        })?;
        if parsed == 0 {
            return Err(DdlError::Validation(format!(
                "{label} value for {unit} must be greater than zero."
            )));
        }
        return Ok(format!("{parsed} {unit}"));
    }
    if COMPOUND_INTERVAL_FIELDS.contains(&unit.as_str()) {
        let inner = trimmed_val
            .strip_prefix('\'')
            .and_then(|rest| rest.strip_suffix('\''))
            .unwrap_or(trimmed_val)
            .trim();
        let valid_compound = !inner.is_empty()
            && inner.len() <= 64
            && !inner.contains("--")
            && inner.bytes().any(|b| b.is_ascii_digit())
            && inner
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'-' | b':' | b'.' | b' '));
        if !valid_compound {
            return Err(DdlError::Validation(format!(
                "{label} value for compound unit {unit} is invalid."
            )));
        }
        return Ok(format!("{} {unit}", quote_sql_string(inner)));
    }
    Err(DdlError::Validation(format!(
        "Unsupported MySQL interval unit `{unit}`."
    )))
}

fn format_timestamp_expr(raw: &str, label: &str) -> Result<String, DdlError> {
    reject_nul_and_executable_comments(raw, label)?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DdlError::Validation(format!("{label} cannot be empty.")));
    }
    if trimmed.eq_ignore_ascii_case("CURRENT_TIMESTAMP")
        || trimmed.eq_ignore_ascii_case("CURRENT_TIMESTAMP()")
    {
        return Ok("CURRENT_TIMESTAMP".into());
    }
    if trimmed.eq_ignore_ascii_case("NOW()") {
        return Ok("NOW()".into());
    }
    let inner = trimmed
        .strip_prefix('\'')
        .and_then(|rest| rest.strip_suffix('\''))
        .unwrap_or(trimmed)
        .trim();
    let normalized = normalize_and_validate_datetime(inner, label)?;
    Ok(quote_sql_string(&normalized))
}

fn normalize_and_validate_datetime(value: &str, label: &str) -> Result<String, DdlError> {
    let invalid = || {
        DdlError::Validation(format!(
            "{label} must be CURRENT_TIMESTAMP, NOW(), or a valid YYYY-MM-DD HH:MM:SS timestamp."
        ))
    };
    if value.len() == 10 {
        let date = NaiveDate::parse_from_str(value, "%Y-%m-%d").map_err(|_| invalid())?;
        return Ok(date.format("%Y-%m-%d").to_string());
    }
    let sep_index = value
        .find(' ')
        .or_else(|| value.find('T'))
        .ok_or_else(invalid)?;
    let (date_part, rest) = value.split_at(sep_index);
    let time_part = &rest[1..];
    if date_part.len() != 10 {
        return Err(invalid());
    }
    let date = NaiveDate::parse_from_str(date_part, "%Y-%m-%d").map_err(|_| invalid())?;
    let (hms_part, frac_part) = match time_part.split_once('.') {
        Some((hms, frac)) => {
            if frac.is_empty() || frac.len() > 6 || !frac.bytes().all(|b| b.is_ascii_digit()) {
                return Err(invalid());
            }
            (hms, Some(frac))
        }
        None => (time_part, None),
    };
    let time = if hms_part.len() == 5 && frac_part.is_none() {
        NaiveTime::parse_from_str(hms_part, "%H:%M").map_err(|_| invalid())?
    } else if hms_part.len() == 8 {
        NaiveTime::parse_from_str(hms_part, "%H:%M:%S").map_err(|_| invalid())?
    } else {
        return Err(invalid());
    };
    let formatted = format!("{} {}", date.format("%Y-%m-%d"), time.format("%H:%M:%S"));
    Ok(match frac_part {
        Some(frac) => format!("{formatted}.{frac}"),
        None => formatted,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn recurring_spec() -> MySqlEventSpec {
        MySqlEventSpec {
            schema: "app".into(),
            name: "nightly_cleanup".into(),
            definer: None,
            schedule: MySqlEventScheduleSpec::Every {
                interval_value: "1".into(),
                interval_field: "DAY".into(),
                starts: Some("2026-06-01 02:00:00".into()),
                starts_interval_value: None,
                starts_interval_field: None,
                ends: None,
                ends_interval_value: None,
                ends_interval_field: None,
            },
            on_completion: "PRESERVE".into(),
            status: MySqlEventTargetStatus::Enable,
            comment: Some("Clean expired sessions".into()),
            time_zone: Some("+08:00".into()),
            body: "DELETE FROM `app`.`sessions` WHERE expired = 1".into(),
        }
    }

    #[test]
    fn builds_create_and_alter_event_with_time_zone_and_omits_definer_for_current_user() {
        for definer in [
            None,
            Some(String::new()),
            Some("CURRENT_USER".into()),
            Some("current_user()".into()),
        ] {
            let mut spec = recurring_spec();
            spec.definer = definer;
            let built = build_mysql_event_ddl("app", &MySqlEventAction::Create { spec }).unwrap();
            assert_eq!(
                built.set_time_zone_sql.as_deref(),
                Some("SET SESSION time_zone = '+08:00'")
            );
            assert_eq!(built.risk_level, MySqlEventRiskLevel::Medium);
            assert!(!built.ddl_sql.contains("DEFINER"));
            assert!(
                built
                    .ddl_sql
                    .starts_with("CREATE EVENT `app`.`nightly_cleanup`\n")
            );
            assert!(
                built
                    .ddl_sql
                    .contains("ON SCHEDULE EVERY 1 DAY STARTS '2026-06-01 02:00:00'")
            );
            assert!(built.ddl_sql.contains("ON COMPLETION PRESERVE"));
            assert!(built.ddl_sql.contains("COMMENT 'Clean expired sessions'"));
            assert!(
                built
                    .ddl_sql
                    .ends_with("DO\nDELETE FROM `app`.`sessions` WHERE expired = 1")
            );
        }

        let mut alter_spec = recurring_spec();
        alter_spec.comment = Some(String::new());
        alter_spec.on_completion = "NOT PRESERVE".into();
        alter_spec.status = MySqlEventTargetStatus::DisableOnSlave;
        let altered =
            build_mysql_event_ddl("app", &MySqlEventAction::Alter { spec: alter_spec }).unwrap();
        assert!(
            altered
                .ddl_sql
                .starts_with("ALTER EVENT `app`.`nightly_cleanup`\n")
        );
        assert!(altered.ddl_sql.contains("ON COMPLETION NOT PRESERVE"));
        assert!(altered.ddl_sql.contains("DISABLE ON SLAVE"));
        assert!(altered.ddl_sql.contains("COMMENT ''"));
    }

    #[test]
    fn quotes_explicit_user_at_host_definer_and_identifiers_safely() {
        let mut spec = recurring_spec();
        spec.name = "ev`weird".into();
        spec.definer = Some("ops_admin@10.0.%".into());
        let built = build_mysql_event_ddl("app", &MySqlEventAction::Create { spec }).unwrap();
        assert!(
            built
                .ddl_sql
                .starts_with("CREATE DEFINER = `ops_admin`@`10.0.%` EVENT `app`.`ev``weird`\n")
        );

        let mut quoted_definer = recurring_spec();
        quoted_definer.definer = Some("'root'@'localhost'".into());
        let built_quoted = build_mysql_event_ddl(
            "app",
            &MySqlEventAction::Create {
                spec: quoted_definer,
            },
        )
        .unwrap();
        assert!(
            built_quoted
                .ddl_sql
                .starts_with("CREATE DEFINER = `root`@`localhost` EVENT `app`.`nightly_cleanup`\n")
        );
    }

    #[test]
    fn builds_set_status_and_drop_actions() {
        let status_built = build_mysql_event_ddl(
            "app",
            &MySqlEventAction::SetStatus {
                schema: "app".into(),
                name: "nightly_cleanup".into(),
                status: MySqlEventTargetStatus::Disable,
            },
        )
        .unwrap();
        assert_eq!(status_built.set_time_zone_sql, None);
        assert_eq!(
            status_built.ddl_sql,
            "ALTER EVENT `app`.`nightly_cleanup` DISABLE"
        );
        assert_eq!(status_built.risk_level, MySqlEventRiskLevel::Medium);

        let drop_built = build_mysql_event_ddl(
            "app",
            &MySqlEventAction::Drop {
                schema: "app".into(),
                name: "nightly_cleanup".into(),
            },
        )
        .unwrap();
        assert_eq!(drop_built.set_time_zone_sql, None);
        assert_eq!(drop_built.ddl_sql, "DROP EVENT `app`.`nightly_cleanup`");
        assert_eq!(drop_built.risk_level, MySqlEventRiskLevel::High);
    }

    #[test]
    fn preserves_compound_begin_end_bodies_without_splitting_semicolons() {
        let mut spec = recurring_spec();
        spec.body = "BEGIN\n  DECLARE v_count INT DEFAULT 0;\n  SELECT COUNT(*) INTO v_count FROM `app`.`sessions`;\n  IF v_count > 0 THEN\n    DELETE FROM `app`.`sessions` WHERE expired = 1;\n  END IF;\nEND".into();
        let built = build_mysql_event_ddl("app", &MySqlEventAction::Create { spec }).unwrap();
        assert!(built.ddl_sql.contains("DECLARE v_count INT DEFAULT 0;"));
        assert!(built.ddl_sql.ends_with("  END IF;\nEND"));
    }

    #[test]
    fn supports_at_schedule_with_interval_and_every_with_starts_ends_and_compound_units() {
        let mut at_spec = recurring_spec();
        at_spec.schedule = MySqlEventScheduleSpec::At {
            at: "CURRENT_TIMESTAMP".into(),
            interval_value: Some("15".into()),
            interval_field: Some("MINUTE".into()),
        };
        let at_built =
            build_mysql_event_ddl("app", &MySqlEventAction::Create { spec: at_spec }).unwrap();
        assert!(
            at_built
                .ddl_sql
                .contains("ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 15 MINUTE")
        );

        let mut every_spec = recurring_spec();
        every_spec.schedule = MySqlEventScheduleSpec::Every {
            interval_value: "1 12:30:00".into(),
            interval_field: "DAY_SECOND".into(),
            starts: Some("2026-07-01T09:15".into()),
            starts_interval_value: Some("2".into()),
            starts_interval_field: Some("HOUR".into()),
            ends: Some("2026-12-31 23:59:59".into()),
            ends_interval_value: Some("1-6".into()),
            ends_interval_field: Some("YEAR_MONTH".into()),
        };
        let every_built =
            build_mysql_event_ddl("app", &MySqlEventAction::Create { spec: every_spec }).unwrap();
        assert!(every_built.ddl_sql.contains(
            "ON SCHEDULE EVERY '1 12:30:00' DAY_SECOND STARTS '2026-07-01 09:15:00' + INTERVAL 2 HOUR ENDS '2026-12-31 23:59:59' + INTERVAL '1-6' YEAR_MONTH"
        ));
    }

    #[test]
    fn escapes_comment_quotes_and_backslashes() {
        let mut spec = recurring_spec();
        spec.comment = Some("Bob's \\path\\ cleanup\nline2".into());
        let built = build_mysql_event_ddl("app", &MySqlEventAction::Create { spec }).unwrap();
        assert!(
            built
                .ddl_sql
                .contains("COMMENT 'Bob''s \\\\path\\\\ cleanup\\nline2'")
        );
    }

    #[test]
    fn validates_time_zones_and_rejects_injection_attempts() {
        for valid_tz in [
            "SYSTEM",
            "UTC",
            "+08:00",
            "-05:30",
            "-13:59",
            "+14:00",
            "Asia/Shanghai",
            "Etc/GMT+8",
        ] {
            let mut spec = recurring_spec();
            spec.time_zone = Some(valid_tz.into());
            let built = build_mysql_event_ddl("app", &MySqlEventAction::Create { spec }).unwrap();
            assert_eq!(
                built.set_time_zone_sql,
                Some(format!("SET SESSION time_zone = '{valid_tz}'"))
            );
        }

        for bad_tz in [
            "+08:00'; DROP EVENT x; --",
            "+25:00",
            "+14:30",
            "-14:00",
            "Asia/Shanghai; SELECT 1",
            "UTC--comment",
            "../etc/passwd",
            "Asia/Shanghai/*!50000*/",
        ] {
            let mut spec = recurring_spec();
            spec.time_zone = Some(bad_tz.into());
            assert!(
                build_mysql_event_ddl("app", &MySqlEventAction::Create { spec }).is_err(),
                "expected time_zone `{bad_tz}` to be rejected"
            );
        }
    }

    #[test]
    fn rejects_schema_mismatch_executable_comments_invalid_intervals_and_empty_body() {
        let mut wrong_schema = recurring_spec();
        wrong_schema.schema = "other_db".into();
        assert!(matches!(
            build_mysql_event_ddl("app", &MySqlEventAction::Create { spec: wrong_schema }),
            Err(DdlError::Validation(_))
        ));

        let mut exec_comment_body = recurring_spec();
        exec_comment_body.body = "SELECT /*!50000 1 */".into();
        assert!(matches!(
            build_mysql_event_ddl(
                "app",
                &MySqlEventAction::Create {
                    spec: exec_comment_body
                }
            ),
            Err(DdlError::MySqlComment)
        ));

        let mut exec_comment_hint = recurring_spec();
        exec_comment_hint.comment = Some("/*+ MAX_EXECUTION_TIME(1) */".into());
        assert!(matches!(
            build_mysql_event_ddl(
                "app",
                &MySqlEventAction::Create {
                    spec: exec_comment_hint
                }
            ),
            Err(DdlError::MySqlComment)
        ));

        let mut mariadb_comment = recurring_spec();
        mariadb_comment.body = "/*M!100301 SELECT 1 */".into();
        assert!(matches!(
            build_mysql_event_ddl(
                "app",
                &MySqlEventAction::Create {
                    spec: mariadb_comment
                }
            ),
            Err(DdlError::MySqlComment)
        ));

        let mut empty_body = recurring_spec();
        empty_body.body = "   ".into();
        assert!(matches!(
            build_mysql_event_ddl("app", &MySqlEventAction::Create { spec: empty_body }),
            Err(DdlError::Validation(_))
        ));

        let mut bad_unit = recurring_spec();
        bad_unit.schedule = MySqlEventScheduleSpec::Every {
            interval_value: "1".into(),
            interval_field: "CENTURY".into(),
            starts: None,
            starts_interval_value: None,
            starts_interval_field: None,
            ends: None,
            ends_interval_value: None,
            ends_interval_field: None,
        };
        assert!(matches!(
            build_mysql_event_ddl("app", &MySqlEventAction::Create { spec: bad_unit }),
            Err(DdlError::Validation(_))
        ));

        let mut bad_timestamp = recurring_spec();
        bad_timestamp.schedule = MySqlEventScheduleSpec::At {
            at: "2026-02-30 10:00:00".into(),
            interval_value: None,
            interval_field: None,
        };
        assert!(matches!(
            build_mysql_event_ddl(
                "app",
                &MySqlEventAction::Create {
                    spec: bad_timestamp
                }
            ),
            Err(DdlError::Validation(_))
        ));

        let mut nul_name = recurring_spec();
        nul_name.name = "bad\0name".into();
        assert!(matches!(
            build_mysql_event_ddl("app", &MySqlEventAction::Create { spec: nul_name }),
            Err(DdlError::Validation(_))
        ));

        let mut bad_completion = recurring_spec();
        bad_completion.on_completion = "DROP".into();
        assert!(matches!(
            build_mysql_event_ddl(
                "app",
                &MySqlEventAction::Create {
                    spec: bad_completion
                }
            ),
            Err(DdlError::Validation(_))
        ));
    }

    #[test]
    fn serde_round_trips_camel_case_action_payloads() {
        let json = serde_json::json!({
            "kind": "create",
            "spec": {
                "schema": "app",
                "name": "hourly_sync",
                "definer": "CURRENT_USER",
                "schedule": {
                    "kind": "every",
                    "intervalValue": "1",
                    "intervalField": "HOUR",
                    "starts": "2026-06-01 00:00:00"
                },
                "onCompletion": "PRESERVE",
                "status": "DISABLE ON SLAVE",
                "comment": "Hourly job",
                "timeZone": "+08:00",
                "body": "CALL sync_now()"
            }
        });
        let action: MySqlEventAction = serde_json::from_value(json).unwrap();
        let built = build_mysql_event_ddl("app", &action).unwrap();
        assert!(built.ddl_sql.contains("DISABLE ON SLAVE"));
        assert!(built.ddl_sql.contains("EVERY 1 HOUR"));

        let frontend_at = serde_json::json!({
            "kind": "create",
            "spec": {
                "schema": "app",
                "name": "once_cleanup",
                "definer": null,
                "schedule": {
                    "kind": "at",
                    "timestamp": "CURRENT_TIMESTAMP",
                    "interval": { "value": "10", "unit": "MINUTE" }
                },
                "onCompletion": "NOT PRESERVE",
                "status": "ENABLE",
                "comment": null,
                "timeZone": "+08:00",
                "body": "DELETE FROM app.logs WHERE id = 1"
            }
        });
        let at_action: MySqlEventAction = serde_json::from_value(frontend_at).unwrap();
        let at_built = build_mysql_event_ddl("app", &at_action).unwrap();
        assert!(
            at_built
                .ddl_sql
                .contains("ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 10 MINUTE")
        );

        let frontend_every = serde_json::json!({
            "kind": "alter",
            "spec": {
                "schema": "app",
                "name": "hourly_sync",
                "schedule": {
                    "kind": "every",
                    "intervalValue": "2",
                    "intervalField": "HOUR",
                    "starts": "2026-06-01 00:00:00",
                    "startsInterval": { "value": "30", "unit": "MINUTE" },
                    "ends": "2026-12-31 23:59:59",
                    "endsInterval": { "value": "1", "unit": "DAY" }
                },
                "onCompletion": "PRESERVE",
                "status": "ENABLE",
                "body": "CALL sync_now()"
            }
        });
        let every_action: MySqlEventAction = serde_json::from_value(frontend_every).unwrap();
        let every_built = build_mysql_event_ddl("app", &every_action).unwrap();
        assert!(every_built.ddl_sql.contains(
            "ON SCHEDULE EVERY 2 HOUR STARTS '2026-06-01 00:00:00' + INTERVAL 30 MINUTE ENDS '2026-12-31 23:59:59' + INTERVAL 1 DAY"
        ));
    }

    #[test]
    fn rejects_multi_statement_and_unbalanced_event_body_injections() {
        for malicious_body in [
            "SELECT 1; DROP DATABASE other_prod_db; --",
            "BEGIN SELECT 1; END; DELETE FROM other_prod_db.users",
            "BEGIN SELECT 1; END DELETE FROM other_prod_db.users",
            "BEGIN SELECT 1; END; ;",
            "BEGIN SELECT 1; END; END",
            "BEGIN SELECT 1;",
            "BEGIN BEGIN SELECT 1; END",
            "my_ev: BEGIN SELECT 1; END my_ev; DROP TABLE other_prod_db.users",
            "BEGIN SELECT 'unclosed; END",
            "BEGIN /* unclosed comment END",
        ] {
            let mut spec = recurring_spec();
            spec.body = malicious_body.into();
            let err = build_mysql_event_ddl("app", &MySqlEventAction::Create { spec });
            assert!(
                matches!(err, Err(DdlError::Validation(_))),
                "expected malicious event body `{malicious_body}` to be rejected, got {err:?}"
            );
        }

        // Valid compound bodies with optional trailing semicolon/comment or label still pass.
        for valid_body in [
            "BEGIN SELECT 1; END;",
            "BEGIN SELECT 1; END; -- trailing comment",
            "my_ev: BEGIN SELECT 1; END my_ev;",
            "BEGIN SELECT CASE WHEN 1 = 1 THEN 'END' ELSE 'x' END; END",
        ] {
            let mut spec = recurring_spec();
            spec.body = valid_body.into();
            assert!(
                build_mysql_event_ddl("app", &MySqlEventAction::Create { spec }).is_ok(),
                "expected valid event body `{valid_body}` to be accepted"
            );
        }
    }
}
