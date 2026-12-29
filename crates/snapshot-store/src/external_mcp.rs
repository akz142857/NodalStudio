//! Purely local `SQLite` persistence for external MCP profiles and redacted audit logs.
//!
//! Credentials/tokens are NEVER stored in this table — only non-sensitive profile metadata
//! and `token_rotated_at` timestamps live in `SQLite`. Audit entries intentionally omit
//! prompts, arguments, table names, tokens, and filesystem paths.

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use settings_model::AiContextScope;
use sqlx::{Row, Sqlite, Transaction};
use uuid::Uuid;

use crate::{LocalSnapshotStore, SnapshotStoreError};

/// Maximum number of audit entries retained per profile in `external_mcp_audit_log`, so one
/// noisy client cannot evict another profile's history.
pub const MAX_EXTERNAL_MCP_AUDIT_ENTRIES: i64 = 500;
/// Hard backstop on total audit rows across all profiles.
pub const MAX_EXTERNAL_MCP_AUDIT_ENTRIES_TOTAL: i64 = 5_000;

/// Closed outcome taxonomy for external MCP tool invocations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExternalMcpAuditStatus {
    Ok,
    PolicyBlocked,
    OfflineBlocked,
    BudgetExceeded,
    RateLimited,
    ProjectUnbound,
    Error,
}

impl ExternalMcpAuditStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::PolicyBlocked => "policy_blocked",
            Self::OfflineBlocked => "offline_blocked",
            Self::BudgetExceeded => "budget_exceeded",
            Self::RateLimited => "rate_limited",
            Self::ProjectUnbound => "project_unbound",
            Self::Error => "error",
        }
    }
}

/// Normalizes an external MCP tool name against the closed allowlist of 9 read-only
/// database, code-graph, and context MCP tools.
///
/// Any unknown or untrusted value is collapsed to `"unknown"` so arbitrary caller strings
/// are never persisted in the audit log.
#[must_use]
pub fn normalize_external_mcp_audit_tool_name(raw: &str) -> &'static str {
    match raw {
        "nodal_db_find_tables" => "nodal_db_find_tables",
        "nodal_db_inspect_table" => "nodal_db_inspect_table",
        "nodal_db_find_relationships" => "nodal_db_find_relationships",
        "nodal_db_table_code_refs" => "nodal_db_table_code_refs",
        "nodal_db_schema_diff_impact" => "nodal_db_schema_diff_impact",
        "nodal_db_context_hints" => "nodal_db_context_hints",
        "nodal_code_callers" => "nodal_code_callers",
        "nodal_code_blast_radius" => "nodal_code_blast_radius",
        "nodal_context_census" => "nodal_context_census",
        _ => "unknown",
    }
}

/// Returns `true` when `raw` matches one of the 9 closed read-only graph MCP tools.
#[must_use]
pub fn is_known_graph_mcp_tool(raw: &str) -> bool {
    normalize_external_mcp_audit_tool_name(raw) != "unknown"
}

/// Non-sensitive metadata for a local external MCP profile.
#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMcpProfileRecord {
    pub id: Uuid,
    pub name: String,
    pub source_id: Uuid,
    pub project_id: Option<Uuid>,
    pub context_scope: AiContextScope,
    pub allow_full_schema: bool,
    pub selected_table_keys: Vec<String>,
    pub include_comments: bool,
    pub include_confirmed_semantics: bool,
    pub allow_local_adaptation: bool,
    pub enabled: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub token_rotated_at: DateTime<Utc>,
}

/// Strictly redacted audit entry for an external MCP tool invocation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMcpAuditEntry {
    pub id: Uuid,
    pub profile_id: Uuid,
    pub tool_name: String,
    pub table_count: u32,
    pub status: ExternalMcpAuditStatus,
    pub created_at: DateTime<Utc>,
}

const fn context_scope_as_str(scope: AiContextScope) -> &'static str {
    match scope {
        AiContextScope::CurrentTable => "currentTable",
        AiContextScope::OneHop => "oneHop",
        AiContextScope::Domain => "domain",
    }
}

fn format_timestamp(ts: DateTime<Utc>) -> String {
    ts.to_rfc3339_opts(SecondsFormat::Nanos, true)
}

fn parse_timestamp(raw: String) -> Result<DateTime<Utc>, SnapshotStoreError> {
    serde_json::from_value(serde_json::Value::String(raw)).map_err(Into::into)
}

fn parse_profile_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ExternalMcpProfileRecord, SnapshotStoreError> {
    let id = Uuid::parse_str(row.get::<String, _>("id").as_str())?;
    let source_id = Uuid::parse_str(row.get::<String, _>("source_id").as_str())?;
    let project_id = row
        .get::<Option<String>, _>("project_id")
        .map(|value| Uuid::parse_str(&value))
        .transpose()?;
    let context_scope: AiContextScope = serde_json::from_value(serde_json::Value::String(
        row.get::<String, _>("context_scope"),
    ))?;
    let selected_table_keys: Vec<String> =
        serde_json::from_str(row.get::<String, _>("selected_table_keys_json").as_str())?;
    let created_at = parse_timestamp(row.get::<String, _>("created_at"))?;
    let updated_at = parse_timestamp(row.get::<String, _>("updated_at"))?;
    let token_rotated_at = parse_timestamp(row.get::<String, _>("token_rotated_at"))?;
    Ok(ExternalMcpProfileRecord {
        id,
        name: row.get("name"),
        source_id,
        project_id,
        context_scope,
        allow_full_schema: row.get::<i64, _>("allow_full_schema") != 0,
        selected_table_keys,
        include_comments: row.get::<i64, _>("include_comments") != 0,
        include_confirmed_semantics: row.get::<i64, _>("include_confirmed_semantics") != 0,
        allow_local_adaptation: row.get::<i64, _>("allow_local_adaptation") != 0,
        enabled: row.get::<i64, _>("enabled") != 0,
        created_at,
        updated_at,
        token_rotated_at,
    })
}

fn parse_audit_row(
    row: &sqlx::sqlite::SqliteRow,
) -> Result<ExternalMcpAuditEntry, SnapshotStoreError> {
    let id = Uuid::parse_str(row.get::<String, _>("id").as_str())?;
    let profile_id = Uuid::parse_str(row.get::<String, _>("profile_id").as_str())?;
    let status: ExternalMcpAuditStatus =
        serde_json::from_value(serde_json::Value::String(row.get::<String, _>("status")))?;
    let table_count = u32::try_from(row.get::<i64, _>("table_count")).unwrap_or(0);
    let created_at = parse_timestamp(row.get::<String, _>("created_at"))?;
    Ok(ExternalMcpAuditEntry {
        id,
        profile_id,
        tool_name: row.get("tool_name"),
        table_count,
        status,
        created_at,
    })
}

pub(crate) async fn ensure_tables_in(
    tx: &mut Transaction<'_, Sqlite>,
) -> Result<(), SnapshotStoreError> {
    sqlx::query(
        r"
        CREATE TABLE IF NOT EXISTS external_mcp_profiles (
            id TEXT PRIMARY KEY NOT NULL,
            name TEXT NOT NULL,
            source_id TEXT NOT NULL,
            project_id TEXT,
            context_scope TEXT NOT NULL,
            allow_full_schema INTEGER NOT NULL DEFAULT 0,
            selected_table_keys_json TEXT NOT NULL DEFAULT '[]',
            include_comments INTEGER NOT NULL DEFAULT 1,
            include_confirmed_semantics INTEGER NOT NULL DEFAULT 1,
            allow_local_adaptation INTEGER NOT NULL DEFAULT 1,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            token_rotated_at TEXT NOT NULL
        )
        ",
    )
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        r"
        CREATE INDEX IF NOT EXISTS external_mcp_profiles_source_idx
            ON external_mcp_profiles (source_id)
        ",
    )
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        r"
        CREATE TABLE IF NOT EXISTS external_mcp_pending_token_deletions (
            profile_id TEXT PRIMARY KEY NOT NULL
        )
        ",
    )
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        r"
        CREATE TABLE IF NOT EXISTS external_mcp_service_state (
            id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
            paused INTEGER NOT NULL DEFAULT 0
        )
        ",
    )
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        r"
        CREATE TABLE IF NOT EXISTS external_mcp_audit_log (
            id TEXT PRIMARY KEY NOT NULL,
            profile_id TEXT NOT NULL,
            tool_name TEXT NOT NULL,
            table_count INTEGER NOT NULL,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
        ",
    )
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        r"
        CREATE INDEX IF NOT EXISTS external_mcp_audit_log_created_idx
            ON external_mcp_audit_log (created_at DESC)
        ",
    )
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        r"
        CREATE INDEX IF NOT EXISTS external_mcp_audit_log_profile_created_idx
            ON external_mcp_audit_log (profile_id, created_at DESC)
        ",
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

// The system credential store cannot participate in this transaction. Retain
// only the account IDs until the desktop confirms each deletion, even across
// a crash after commit or a second reset while the keychain is unavailable.
pub(crate) async fn queue_reset_token_deletions_in(
    tx: &mut Transaction<'_, Sqlite>,
) -> Result<(), SnapshotStoreError> {
    sqlx::query(
        "INSERT OR IGNORE INTO external_mcp_pending_token_deletions (profile_id) SELECT id FROM external_mcp_profiles",
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(crate) async fn delete_for_source_in(
    tx: &mut Transaction<'_, Sqlite>,
    source_id: &str,
    delete_connection: bool,
    delete_history: bool,
) -> Result<u64, SnapshotStoreError> {
    let mut affected = 0_u64;
    if delete_connection || delete_history {
        affected += sqlx::query(
            "DELETE FROM external_mcp_audit_log WHERE profile_id IN (SELECT id FROM external_mcp_profiles WHERE source_id = ?)",
        )
        .bind(source_id)
        .execute(&mut **tx)
        .await?
        .rows_affected();
    }
    if delete_connection {
        affected += sqlx::query("DELETE FROM external_mcp_profiles WHERE source_id = ?")
            .bind(source_id)
            .execute(&mut **tx)
            .await?
            .rows_affected();
    }
    Ok(affected)
}

impl LocalSnapshotStore {
    /// Accounts retired by a committed reset. Never target a live profile.
    ///
    /// # Errors
    /// Returns an error if the queue cannot be read or an account ID is invalid.
    pub async fn pending_external_mcp_token_deletions(
        &self,
    ) -> Result<Vec<Uuid>, SnapshotStoreError> {
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT profile_id FROM external_mcp_pending_token_deletions AS pending
             WHERE NOT EXISTS (SELECT 1 FROM external_mcp_profiles WHERE id = pending.profile_id)
             ORDER BY profile_id",
        )
        .fetch_all(&self.pool)
        .await?;
        ids.into_iter()
            .map(|id| Ok(Uuid::parse_str(&id)?))
            .collect()
    }

    /// Acknowledge one successful (including already absent) credential deletion.
    ///
    /// # Errors
    /// Returns an error if the queue cannot be updated.
    pub async fn acknowledge_external_mcp_token_deletion(
        &self,
        profile_id: Uuid,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query("DELETE FROM external_mcp_pending_token_deletions WHERE profile_id = ?")
            .bind(profile_id.to_string())
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Lists all external MCP profiles ordered by name and creation timestamp.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails or stored profile data is invalid.
    pub async fn list_external_mcp_profiles(
        &self,
    ) -> Result<Vec<ExternalMcpProfileRecord>, SnapshotStoreError> {
        let rows = sqlx::query(
            r"
            SELECT
                id,
                name,
                source_id,
                project_id,
                context_scope,
                allow_full_schema,
                selected_table_keys_json,
                include_comments,
                include_confirmed_semantics,
                allow_local_adaptation,
                enabled,
                created_at,
                updated_at,
                token_rotated_at
            FROM external_mcp_profiles
            ORDER BY name ASC, created_at ASC, id ASC
            ",
        )
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(parse_profile_row).collect()
    }

    /// Lists external MCP profiles bound to a specific data source.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails or stored profile data is invalid.
    pub async fn list_external_mcp_profiles_for_source(
        &self,
        source_id: Uuid,
    ) -> Result<Vec<ExternalMcpProfileRecord>, SnapshotStoreError> {
        let rows = sqlx::query(
            r"
            SELECT
                id,
                name,
                source_id,
                project_id,
                context_scope,
                allow_full_schema,
                selected_table_keys_json,
                include_comments,
                include_confirmed_semantics,
                allow_local_adaptation,
                enabled,
                created_at,
                updated_at,
                token_rotated_at
            FROM external_mcp_profiles
            WHERE source_id = ?
            ORDER BY name ASC, created_at ASC, id ASC
            ",
        )
        .bind(source_id.to_string())
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(parse_profile_row).collect()
    }

    /// Loads one external MCP profile by its identifier.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails or stored profile data is invalid.
    pub async fn get_external_mcp_profile(
        &self,
        id: Uuid,
    ) -> Result<Option<ExternalMcpProfileRecord>, SnapshotStoreError> {
        let row = sqlx::query(
            r"
            SELECT
                id,
                name,
                source_id,
                project_id,
                context_scope,
                allow_full_schema,
                selected_table_keys_json,
                include_comments,
                include_confirmed_semantics,
                allow_local_adaptation,
                enabled,
                created_at,
                updated_at,
                token_rotated_at
            FROM external_mcp_profiles
            WHERE id = ?
            ",
        )
        .bind(id.to_string())
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref().map(parse_profile_row).transpose()
    }

    /// Creates or updates a non-sensitive external MCP profile record.
    ///
    /// # Errors
    /// Returns an error when serialization or `SQLite` persistence fails.
    pub async fn upsert_external_mcp_profile(
        &self,
        record: &ExternalMcpProfileRecord,
    ) -> Result<(), SnapshotStoreError> {
        let selected_table_keys_json = serde_json::to_string(&record.selected_table_keys)?;
        let mut tx = self.pool.begin().await?;
        // A restored profile owns this account again and cancels any old cleanup.
        sqlx::query("DELETE FROM external_mcp_pending_token_deletions WHERE profile_id = ?")
            .bind(record.id.to_string())
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            r"
            INSERT INTO external_mcp_profiles (
                id,
                name,
                source_id,
                project_id,
                context_scope,
                allow_full_schema,
                selected_table_keys_json,
                include_comments,
                include_confirmed_semantics,
                allow_local_adaptation,
                enabled,
                created_at,
                updated_at,
                token_rotated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                source_id = excluded.source_id,
                project_id = excluded.project_id,
                context_scope = excluded.context_scope,
                allow_full_schema = excluded.allow_full_schema,
                selected_table_keys_json = excluded.selected_table_keys_json,
                include_comments = excluded.include_comments,
                include_confirmed_semantics = excluded.include_confirmed_semantics,
                allow_local_adaptation = excluded.allow_local_adaptation,
                enabled = excluded.enabled,
                updated_at = excluded.updated_at
            ",
        )
        .bind(record.id.to_string())
        .bind(&record.name)
        .bind(record.source_id.to_string())
        .bind(record.project_id.map(|project_id| project_id.to_string()))
        .bind(context_scope_as_str(record.context_scope))
        .bind(i64::from(record.allow_full_schema))
        .bind(selected_table_keys_json)
        .bind(i64::from(record.include_comments))
        .bind(i64::from(record.include_confirmed_semantics))
        .bind(i64::from(record.allow_local_adaptation))
        .bind(i64::from(record.enabled))
        .bind(format_timestamp(record.created_at))
        .bind(format_timestamp(record.updated_at))
        .bind(format_timestamp(record.token_rotated_at))
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Returns whether the user paused the external MCP service (persisted across restarts).
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails.
    pub async fn get_external_mcp_paused(&self) -> Result<bool, SnapshotStoreError> {
        let paused: Option<i64> =
            sqlx::query_scalar("SELECT paused FROM external_mcp_service_state WHERE id = 1")
                .fetch_optional(&self.pool)
                .await?;
        Ok(paused.is_some_and(|value| value != 0))
    }

    /// Persists the external MCP service pause flag.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails.
    pub async fn set_external_mcp_paused(&self, paused: bool) -> Result<(), SnapshotStoreError> {
        sqlx::query(
            r"
            INSERT INTO external_mcp_service_state (id, paused) VALUES (1, ?)
            ON CONFLICT(id) DO UPDATE SET paused = excluded.paused
            ",
        )
        .bind(i64::from(paused))
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Updates `token_rotated_at` (and `updated_at`) for an existing external MCP profile.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails.
    pub async fn update_external_mcp_token_rotated_at(
        &self,
        id: Uuid,
        rotated_at: DateTime<Utc>,
    ) -> Result<bool, SnapshotStoreError> {
        let formatted = format_timestamp(rotated_at);
        let result = sqlx::query(
            r"
            UPDATE external_mcp_profiles
            SET token_rotated_at = ?, updated_at = ?
            WHERE id = ?
            ",
        )
        .bind(&formatted)
        .bind(&formatted)
        .bind(id.to_string())
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    /// Deletes an external MCP profile and all associated audit entries in one transaction.
    ///
    /// # Errors
    /// Returns an error when the `SQLite` transaction fails.
    pub async fn delete_external_mcp_profile(&self, id: Uuid) -> Result<bool, SnapshotStoreError> {
        let id_str = id.to_string();
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM external_mcp_audit_log WHERE profile_id = ?")
            .bind(&id_str)
            .execute(&mut *tx)
            .await?;
        let deleted = sqlx::query("DELETE FROM external_mcp_profiles WHERE id = ?")
            .bind(&id_str)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            > 0;
        tx.commit().await?;
        Ok(deleted)
    }

    /// Appends a redacted external MCP audit entry and prunes the ring buffer to
    /// `MAX_EXTERNAL_MCP_AUDIT_ENTRIES` per profile (and `MAX_EXTERNAL_MCP_AUDIT_ENTRIES_TOTAL`
    /// overall) in a single transaction.
    ///
    /// # Errors
    /// Returns an error when the `SQLite` transaction fails.
    pub async fn append_external_mcp_audit_entry(
        &self,
        profile_id: Uuid,
        raw_tool_name: &str,
        table_count: u32,
        status: ExternalMcpAuditStatus,
    ) -> Result<ExternalMcpAuditEntry, SnapshotStoreError> {
        let entry = ExternalMcpAuditEntry {
            id: Uuid::new_v4(),
            profile_id,
            tool_name: normalize_external_mcp_audit_tool_name(raw_tool_name).to_owned(),
            table_count,
            status,
            created_at: Utc::now(),
        };
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            r"
            INSERT INTO external_mcp_audit_log (
                id,
                profile_id,
                tool_name,
                table_count,
                status,
                created_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            ",
        )
        .bind(entry.id.to_string())
        .bind(entry.profile_id.to_string())
        .bind(&entry.tool_name)
        .bind(i64::from(entry.table_count))
        .bind(entry.status.as_str())
        .bind(format_timestamp(entry.created_at))
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r"
            DELETE FROM external_mcp_audit_log
            WHERE profile_id = ?
              AND id NOT IN (
                SELECT id FROM external_mcp_audit_log
                WHERE profile_id = ?
                ORDER BY created_at DESC, rowid DESC
                LIMIT ?
            )
            ",
        )
        .bind(entry.profile_id.to_string())
        .bind(entry.profile_id.to_string())
        .bind(MAX_EXTERNAL_MCP_AUDIT_ENTRIES)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r"
            DELETE FROM external_mcp_audit_log
            WHERE id NOT IN (
                SELECT id FROM external_mcp_audit_log
                ORDER BY created_at DESC, rowid DESC
                LIMIT ?
            )
            ",
        )
        .bind(MAX_EXTERNAL_MCP_AUDIT_ENTRIES_TOTAL)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(entry)
    }

    /// Lists external MCP audit entries newest-first, optionally filtered to one profile.
    ///
    /// `limit` is clamped to `1..=500`.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails or stored audit rows are invalid.
    pub async fn list_external_mcp_audit_log(
        &self,
        profile_id: Option<Uuid>,
        limit: usize,
    ) -> Result<Vec<ExternalMcpAuditEntry>, SnapshotStoreError> {
        let clamped_limit =
            i64::try_from(limit.clamp(1, 500)).unwrap_or(MAX_EXTERNAL_MCP_AUDIT_ENTRIES);
        let rows = if let Some(profile_id) = profile_id {
            sqlx::query(
                r"
                SELECT id, profile_id, tool_name, table_count, status, created_at
                FROM external_mcp_audit_log
                WHERE profile_id = ?
                ORDER BY created_at DESC, rowid DESC
                LIMIT ?
                ",
            )
            .bind(profile_id.to_string())
            .bind(clamped_limit)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query(
                r"
                SELECT id, profile_id, tool_name, table_count, status, created_at
                FROM external_mcp_audit_log
                ORDER BY created_at DESC, rowid DESC
                LIMIT ?
                ",
            )
            .bind(clamped_limit)
            .fetch_all(&self.pool)
            .await?
        };
        rows.iter().map(parse_audit_row).collect()
    }

    /// Clears external MCP audit entries, either for one profile or for all profiles.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails.
    pub async fn clear_external_mcp_audit_log(
        &self,
        profile_id: Option<Uuid>,
    ) -> Result<u64, SnapshotStoreError> {
        let result = if let Some(profile_id) = profile_id {
            sqlx::query("DELETE FROM external_mcp_audit_log WHERE profile_id = ?")
                .bind(profile_id.to_string())
                .execute(&self.pool)
                .await?
        } else {
            sqlx::query("DELETE FROM external_mcp_audit_log")
                .execute(&self.pool)
                .await?
        };
        Ok(result.rows_affected())
    }
}

#[cfg(test)]
mod tests {
    use chrono::Duration;
    use schema_model::{ConnectionSecurity, DataSourceProfile, DatabaseType, SslMode};
    use settings_model::AiContextScope;
    use sqlx::Row;
    use uuid::Uuid;

    use super::*;
    use crate::LOCAL_SCHEMA_VERSION;

    fn make_source_profile(id: Uuid) -> DataSourceProfile {
        let now = Utc::now();
        DataSourceProfile {
            server_source_id: None,
            connection_sync: None,
            environment: None,
            read_only_lock: false,
            sqlite: None,
            id,
            display_name: format!("source-{id}"),
            host: "127.0.0.1".into(),
            port: 5432,
            database: "app".into(),
            username: "readonly".into(),
            database_type: DatabaseType::PostgreSql,
            ssl_mode: SslMode::Prefer,
            security: ConnectionSecurity::default(),
            created_at: now,
            updated_at: now,
        }
    }

    fn make_mcp_profile(
        source_id: Uuid,
        name: &str,
        project_id: Option<Uuid>,
    ) -> ExternalMcpProfileRecord {
        let now = Utc::now();
        ExternalMcpProfileRecord {
            id: Uuid::new_v4(),
            name: name.to_owned(),
            source_id,
            project_id,
            context_scope: AiContextScope::OneHop,
            allow_full_schema: false,
            selected_table_keys: vec!["public.orders".into(), "public.customers".into()],
            include_comments: true,
            include_confirmed_semantics: true,
            allow_local_adaptation: false,
            enabled: true,
            created_at: now,
            updated_at: now,
            token_rotated_at: now,
        }
    }

    #[tokio::test]
    async fn migrates_v19_database_with_strict_schema() {
        let root = std::env::temp_dir().join(format!("nodalstudio-v19-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");

        let initial = LocalSnapshotStore::open_path(&database).await.unwrap();
        let source_id = Uuid::new_v4();
        let saved_source = make_source_profile(source_id);
        initial.save_data_source(&saved_source).await.unwrap();
        for statement in [
            "DROP TABLE external_mcp_audit_log",
            "DROP TABLE external_mcp_profiles",
            "DELETE FROM local_schema_migrations WHERE version >= 20",
            "PRAGMA user_version = 19",
        ] {
            sqlx::query(statement).execute(&initial.pool).await.unwrap();
        }
        initial.close().await;

        let migrated = LocalSnapshotStore::open_path(&database).await.unwrap();
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&migrated.pool)
            .await
            .unwrap();
        assert_eq!(version, LOCAL_SCHEMA_VERSION);
        assert!(database.with_extension("pre-v19.bak").exists());
        assert_eq!(
            migrated.get_data_source(source_id).await.unwrap(),
            Some(saved_source)
        );

        let profile_columns: Vec<String> = sqlx::query("PRAGMA table_info(external_mcp_profiles)")
            .fetch_all(&migrated.pool)
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.get::<String, _>("name"))
            .collect();
        assert_eq!(
            profile_columns,
            vec![
                "id",
                "name",
                "source_id",
                "project_id",
                "context_scope",
                "allow_full_schema",
                "selected_table_keys_json",
                "include_comments",
                "include_confirmed_semantics",
                "allow_local_adaptation",
                "enabled",
                "created_at",
                "updated_at",
                "token_rotated_at",
            ]
        );
        assert!(
            profile_columns
                .iter()
                .all(|col| col == "token_rotated_at" || !col.contains("token"))
        );

        let audit_columns: Vec<String> = sqlx::query("PRAGMA table_info(external_mcp_audit_log)")
            .fetch_all(&migrated.pool)
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.get::<String, _>("name"))
            .collect();
        assert_eq!(
            audit_columns,
            vec![
                "id",
                "profile_id",
                "tool_name",
                "table_count",
                "status",
                "created_at",
            ]
        );

        migrated.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn v20_factory_reset_queues_only_retired_accounts_atomically_across_restarts() {
        let root = std::env::temp_dir().join(format!("nodalstudio-v20-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");
        let initial = LocalSnapshotStore::open_path(&database).await.unwrap();
        let profile = make_mcp_profile(Uuid::new_v4(), "existing", None);
        initial.upsert_external_mcp_profile(&profile).await.unwrap();
        for statement in [
            "DROP TABLE external_mcp_pending_token_deletions",
            "DELETE FROM local_schema_migrations WHERE version >= 21",
            "PRAGMA user_version = 20",
        ] {
            sqlx::query(statement).execute(&initial.pool).await.unwrap();
        }
        initial.close().await;

        let store = LocalSnapshotStore::open_path(&database).await.unwrap();
        assert!(database.with_extension("pre-v20.bak").exists());
        let columns: Vec<String> = sqlx::query_scalar(
            "SELECT name FROM pragma_table_info('external_mcp_pending_token_deletions')",
        )
        .fetch_all(&store.pool)
        .await
        .unwrap();
        assert_eq!(columns, ["profile_id"]);
        sqlx::query("CREATE TRIGGER fail_reset BEFORE DELETE ON external_mcp_profiles BEGIN SELECT RAISE(ABORT, 'reset failed'); END")
            .execute(&store.pool).await.unwrap();
        assert!(store.factory_reset().await.is_err());
        assert!(
            store
                .pending_external_mcp_token_deletions()
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store.list_external_mcp_profiles().await.unwrap(),
            std::slice::from_ref(&profile)
        );
        sqlx::query("DROP TRIGGER fail_reset")
            .execute(&store.pool)
            .await
            .unwrap();
        store.factory_reset().await.unwrap();
        store.close().await;

        let reopened = LocalSnapshotStore::open_path(&database).await.unwrap();
        reopened.factory_reset().await.unwrap();
        assert_eq!(
            reopened
                .pending_external_mcp_token_deletions()
                .await
                .unwrap(),
            [profile.id]
        );
        reopened
            .upsert_external_mcp_profile(&profile)
            .await
            .unwrap();
        assert!(
            reopened
                .pending_external_mcp_token_deletions()
                .await
                .unwrap()
                .is_empty()
        );
        reopened.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn external_mcp_profile_crud_token_rotation_and_cascade_delete() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let other_source = Uuid::new_v4();
        let mut first = make_mcp_profile(source_id, "Alpha MCP", Some(Uuid::new_v4()));
        let second = make_mcp_profile(other_source, "Beta MCP", None);
        store.upsert_external_mcp_profile(&first).await.unwrap();
        store.upsert_external_mcp_profile(&second).await.unwrap();

        assert_eq!(
            store.get_external_mcp_profile(first.id).await.unwrap(),
            Some(first.clone())
        );
        assert_eq!(
            store.list_external_mcp_profiles().await.unwrap(),
            vec![first.clone(), second.clone()]
        );
        assert_eq!(
            store
                .list_external_mcp_profiles_for_source(source_id)
                .await
                .unwrap(),
            vec![first.clone()]
        );

        first.name = "Alpha MCP Updated".into();
        first.context_scope = AiContextScope::Domain;
        first.allow_full_schema = true;
        first.selected_table_keys = vec!["public.invoices".into()];
        first.include_comments = false;
        first.include_confirmed_semantics = false;
        first.allow_local_adaptation = true;
        first.enabled = false;
        first.updated_at += Duration::seconds(15);
        store.upsert_external_mcp_profile(&first).await.unwrap();
        assert_eq!(
            store.get_external_mcp_profile(first.id).await.unwrap(),
            Some(first.clone())
        );

        let rotated_at = first.token_rotated_at + Duration::seconds(60);
        assert!(
            store
                .update_external_mcp_token_rotated_at(first.id, rotated_at)
                .await
                .unwrap()
        );
        assert!(
            !store
                .update_external_mcp_token_rotated_at(Uuid::new_v4(), rotated_at)
                .await
                .unwrap()
        );
        let after_rotate = store
            .get_external_mcp_profile(first.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after_rotate.token_rotated_at, rotated_at);

        // A profile save carrying a stale `token_rotated_at` (read before a concurrent rotation)
        // must not roll the rotation back.
        let mut stale_edit = first.clone();
        stale_edit.name = "edited after rotation".into();
        stale_edit.updated_at += Duration::seconds(90);
        store
            .upsert_external_mcp_profile(&stale_edit)
            .await
            .unwrap();
        let after_stale_edit = store
            .get_external_mcp_profile(first.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after_stale_edit.name, "edited after rotation");
        assert_eq!(after_stale_edit.token_rotated_at, rotated_at);

        assert!(!store.get_external_mcp_paused().await.unwrap());
        store.set_external_mcp_paused(true).await.unwrap();
        assert!(store.get_external_mcp_paused().await.unwrap());
        store.set_external_mcp_paused(false).await.unwrap();
        assert!(!store.get_external_mcp_paused().await.unwrap());

        store
            .append_external_mcp_audit_entry(
                first.id,
                "nodal_db_find_tables",
                3,
                ExternalMcpAuditStatus::Ok,
            )
            .await
            .unwrap();
        assert!(store.delete_external_mcp_profile(first.id).await.unwrap());
        assert!(!store.delete_external_mcp_profile(first.id).await.unwrap());
        assert!(
            store
                .get_external_mcp_profile(first.id)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .list_external_mcp_audit_log(Some(first.id), 10)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn closed_nine_tool_allowlist_accepts_known_and_rejects_untrusted_names() {
        for allowed in [
            "nodal_db_find_tables",
            "nodal_db_inspect_table",
            "nodal_db_find_relationships",
            "nodal_db_table_code_refs",
            "nodal_db_schema_diff_impact",
            "nodal_db_context_hints",
            "nodal_code_callers",
            "nodal_code_blast_radius",
            "nodal_context_census",
        ] {
            assert_eq!(normalize_external_mcp_audit_tool_name(allowed), allowed);
            assert!(is_known_graph_mcp_tool(allowed));
        }
        for untrusted in [
            "",
            "unknown",
            "SELECT * FROM secrets",
            "nodal_db_find_tables; DROP TABLE external_mcp_audit_log;",
            " nodal_db_find_tables ",
            "/etc/passwd",
            "bearer-secret-token",
            "nodal_db_unknown_tool",
            "nodal_db_arbitrary",
            "nodal_code_evil",
            "nodal_context_dump",
            "nodal_plan_upsert",
        ] {
            assert_eq!(normalize_external_mcp_audit_tool_name(untrusted), "unknown");
            assert!(!is_known_graph_mcp_tool(untrusted));
        }
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn audit_log_normalizes_tool_names_serializes_statuses_and_enforces_500_ring_limit() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let profile_id = Uuid::new_v4();

        for code_or_context_tool in [
            "nodal_code_callers",
            "nodal_code_blast_radius",
            "nodal_context_census",
        ] {
            let entry = store
                .append_external_mcp_audit_entry(
                    profile_id,
                    code_or_context_tool,
                    1,
                    ExternalMcpAuditStatus::Ok,
                )
                .await
                .unwrap();
            assert_eq!(entry.tool_name, code_or_context_tool);
        }

        let statuses = [
            (ExternalMcpAuditStatus::Ok, "ok"),
            (ExternalMcpAuditStatus::PolicyBlocked, "policy_blocked"),
            (ExternalMcpAuditStatus::OfflineBlocked, "offline_blocked"),
            (ExternalMcpAuditStatus::BudgetExceeded, "budget_exceeded"),
            (ExternalMcpAuditStatus::RateLimited, "rate_limited"),
            (ExternalMcpAuditStatus::ProjectUnbound, "project_unbound"),
            (ExternalMcpAuditStatus::Error, "error"),
        ];
        for (status, expected) in statuses {
            assert_eq!(status.as_str(), expected);
            assert_eq!(
                serde_json::to_value(status).unwrap(),
                serde_json::Value::String(expected.to_owned())
            );
            let entry = store
                .append_external_mcp_audit_entry(profile_id, "malicious\n'prompt'", 2, status)
                .await
                .unwrap();
            assert_eq!(entry.tool_name, "unknown");
            assert_eq!(entry.status, status);
        }

        let recent = store
            .list_external_mcp_audit_log(Some(profile_id), 0)
            .await
            .unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].tool_name, "unknown");
        assert_eq!(recent[0].status, ExternalMcpAuditStatus::Error);

        // Another profile's history must survive a noisy profile filling its own ring.
        let other_profile = Uuid::new_v4();
        store
            .append_external_mcp_audit_entry(
                other_profile,
                "nodal_db_find_tables",
                1,
                ExternalMcpAuditStatus::Ok,
            )
            .await
            .unwrap();

        // Exceed the 500-entry ring buffer and confirm oldest entries are pruned.
        let mut last_inserted = None;
        for idx in 0..525_u32 {
            let entry = store
                .append_external_mcp_audit_entry(
                    profile_id,
                    if idx % 2 == 0 {
                        "nodal_db_inspect_table"
                    } else {
                        "evil-tool-arg-injection"
                    },
                    idx,
                    ExternalMcpAuditStatus::Ok,
                )
                .await
                .unwrap();
            last_inserted = Some(entry);
        }

        assert_eq!(
            store
                .list_external_mcp_audit_log(Some(other_profile), 10)
                .await
                .unwrap()
                .len(),
            1
        );
        store
            .clear_external_mcp_audit_log(Some(other_profile))
            .await
            .unwrap();

        let all_entries = store.list_external_mcp_audit_log(None, 999).await.unwrap();
        assert_eq!(all_entries.len(), 500);
        assert_eq!(all_entries[0], last_inserted.unwrap());
        assert_eq!(all_entries[0].table_count, 524);
        assert_eq!(all_entries[499].table_count, 25);

        let cleared = store
            .clear_external_mcp_audit_log(Some(profile_id))
            .await
            .unwrap();
        assert_eq!(cleared, 500);
        assert!(
            store
                .list_external_mcp_audit_log(None, 10)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn delete_source_data_and_factory_reset_clean_up_external_mcp_records() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let (source_a, source_b) = (Uuid::new_v4(), Uuid::new_v4());
        store
            .save_data_source(&make_source_profile(source_a))
            .await
            .unwrap();
        store
            .save_data_source(&make_source_profile(source_b))
            .await
            .unwrap();

        let profile_a = make_mcp_profile(source_a, "Source A MCP", None);
        let profile_b = make_mcp_profile(source_b, "Source B MCP", None);
        store.upsert_external_mcp_profile(&profile_a).await.unwrap();
        store.upsert_external_mcp_profile(&profile_b).await.unwrap();
        store
            .append_external_mcp_audit_entry(
                profile_a.id,
                "nodal_db_find_tables",
                4,
                ExternalMcpAuditStatus::Ok,
            )
            .await
            .unwrap();
        store
            .append_external_mcp_audit_entry(
                profile_b.id,
                "nodal_db_context_hints",
                1,
                ExternalMcpAuditStatus::Ok,
            )
            .await
            .unwrap();

        // delete_history only: wipes audit entries for source_a, preserves profile_a and all of source_b.
        store
            .delete_source_data_with_aliases(source_a, false, true, false, &[])
            .await
            .unwrap();
        assert!(
            store
                .list_external_mcp_audit_log(Some(profile_a.id), 10)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store.get_external_mcp_profile(profile_a.id).await.unwrap(),
            Some(profile_a.clone())
        );
        assert_eq!(
            store
                .list_external_mcp_audit_log(Some(profile_b.id), 10)
                .await
                .unwrap()
                .len(),
            1
        );

        // Re-add audit entry for source_a, then delete_connection: wipes both profile_a and its audit log.
        store
            .append_external_mcp_audit_entry(
                profile_a.id,
                "nodal_db_find_relationships",
                2,
                ExternalMcpAuditStatus::PolicyBlocked,
            )
            .await
            .unwrap();
        store
            .delete_source_data_with_aliases(source_a, true, false, false, &[])
            .await
            .unwrap();
        assert!(
            store
                .get_external_mcp_profile(profile_a.id)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .list_external_mcp_audit_log(Some(profile_a.id), 10)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store
                .list_external_mcp_profiles_for_source(source_b)
                .await
                .unwrap(),
            vec![profile_b.clone()]
        );
        assert_eq!(
            store
                .list_external_mcp_audit_log(Some(profile_b.id), 10)
                .await
                .unwrap()
                .len(),
            1
        );

        // factory_reset wipes remaining profiles and audit entries.
        store.factory_reset().await.unwrap();
        assert!(store.list_external_mcp_profiles().await.unwrap().is_empty());
        assert!(
            store
                .list_external_mcp_audit_log(None, 10)
                .await
                .unwrap()
                .is_empty()
        );
    }
}
