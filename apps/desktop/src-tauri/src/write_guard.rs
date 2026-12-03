//! Unified backend write guard and purely local write-audit helpers.

use chrono::{DateTime, Utc};
use schema_model::{DataSourceProfile, DatabaseType};
use serde::Deserialize;
use snapshot_store::WriteAuditLogEntry;
use tauri::State;
use uuid::Uuid;

use crate::{AppState, SourceInput, safe_store_error};

pub const READ_ONLY_LOCK_MESSAGE: &str = "This connection is locked in read-only mode. Disable the read-only lock in connection settings to run write operations.";

pub const SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE: &str = "Select a specific database before running this operation; server-level connections without a target database are not allowed.";

pub const WRITE_IN_PROGRESS_MESSAGE: &str = "Another write operation is already running for this data source. Wait for it to finish before retrying.";

pub const DEFAULT_STATEMENT_PREVIEW_MAX_CHARS: usize = 2_000;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteTargetFingerprint {
    pub source_id: Uuid,
    pub database_type: DatabaseType,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: String,
    pub profile_updated_at: DateTime<Utc>,
}

impl WriteTargetFingerprint {
    #[must_use]
    pub fn matches_profile(&self, profile: &DataSourceProfile) -> bool {
        profile.id == self.source_id
            && profile.database_type == self.database_type
            && profile.host == self.host
            && profile.port == self.port
            && profile.database == self.database
            && profile.username == self.username
            && profile.updated_at == self.profile_updated_at
    }
}

pub fn ensure_profile_writable(profile: &DataSourceProfile) -> Result<(), String> {
    if profile.read_only_lock {
        return Err(READ_ONLY_LOCK_MESSAGE.to_owned());
    }
    Ok(())
}

pub fn ensure_database_scoped_profile(profile: &DataSourceProfile) -> Result<(), String> {
    if profile.is_server_connection() || profile.database.trim().is_empty() {
        return Err(SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE.to_owned());
    }
    Ok(())
}

pub async fn verify_network_write_allowed(
    state: &AppState,
    target: &WriteTargetFingerprint,
) -> Result<DataSourceProfile, String> {
    let profile = state
        .store
        .get_data_source(target.source_id)
        .await
        .map_err(safe_store_error)?
        .filter(|profile| target.matches_profile(profile))
        .ok_or_else(|| {
            "The selected database connection changed. Review the statement again.".to_owned()
        })?;
    ensure_profile_writable(&profile)?;
    ensure_database_scoped_profile(&profile)?;
    Ok(profile)
}

pub async fn verify_source_write_allowed(
    state: &AppState,
    source_id: Uuid,
) -> Result<DataSourceProfile, String> {
    let profile = state
        .store
        .get_data_source(source_id)
        .await
        .map_err(safe_store_error)?
        .ok_or_else(|| "The selected data source no longer exists.".to_owned())?;
    ensure_profile_writable(&profile)?;
    Ok(profile)
}

pub async fn record_write_audit(state: &AppState, entry: WriteAuditLogEntry) {
    let _ = state.store.save_write_audit_log(&entry).await;
}

#[must_use]
pub fn truncate_statement_preview(sql: &str, max_chars: usize) -> String {
    let trimmed = sql.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_owned();
    }
    let mut preview: String = trimmed.chars().take(max_chars).collect();
    preview.push('…');
    preview
}

#[must_use]
pub fn format_table_save_summary(
    table: &str,
    inserted: usize,
    updated: usize,
    deleted: usize,
) -> String {
    format!("Table {table}: +{inserted} / ~{updated} / -{deleted}")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteAuditLogInput {
    pub source_id: Uuid,
    pub limit: Option<u32>,
}

#[tauri::command]
pub async fn list_write_audit_log(
    input: WriteAuditLogInput,
    state: State<'_, AppState>,
) -> Result<Vec<WriteAuditLogEntry>, String> {
    state
        .store
        .list_write_audit_log(input.source_id, input.limit.unwrap_or(100))
        .await
        .map_err(safe_store_error)
}

#[tauri::command]
pub async fn clear_write_audit_log(
    input: SourceInput,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    state
        .store
        .clear_write_audit_log(input.source_id)
        .await
        .map_err(safe_store_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use schema_model::{ConnectionEnvironment, ConnectionSecurity, SslMode};
    use snapshot_store::{
        LocalSnapshotStore, WriteAuditOperationKind, WriteAuditRiskLevel, WriteAuditStatus,
    };
    use std::sync::Arc;
    use tokio::sync::Semaphore;

    fn sample_profile(read_only_lock: bool) -> DataSourceProfile {
        let now = Utc::now();
        DataSourceProfile {
            sqlite: None,
            connection_sync: None,
            server_source_id: None,
            environment: Some(ConnectionEnvironment::Production),
            read_only_lock,
            id: Uuid::new_v4(),
            display_name: "RDS Prod".into(),
            host: "prod.db.internal".into(),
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

    fn fingerprint_for(profile: &DataSourceProfile) -> WriteTargetFingerprint {
        WriteTargetFingerprint {
            source_id: profile.id,
            database_type: profile.database_type,
            host: profile.host.clone(),
            port: profile.port,
            database: profile.database.clone(),
            username: profile.username.clone(),
            profile_updated_at: profile.updated_at,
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
        }
    }

    #[tokio::test]
    async fn network_write_guard_allows_matching_unlocked_profile() {
        let profile = sample_profile(false);
        let state = test_state(Some(&profile)).await;
        let verified = verify_network_write_allowed(&state, &fingerprint_for(&profile))
            .await
            .unwrap();
        assert_eq!(verified, profile);
    }

    #[tokio::test]
    async fn network_write_guard_blocks_read_only_locked_profile() {
        let profile = sample_profile(true);
        let state = test_state(Some(&profile)).await;
        let err = verify_network_write_allowed(&state, &fingerprint_for(&profile))
            .await
            .unwrap_err();
        assert_eq!(err, READ_ONLY_LOCK_MESSAGE);
    }

    #[tokio::test]
    async fn network_write_guard_blocks_mismatched_target_fingerprint() {
        let profile = sample_profile(false);
        let state = test_state(Some(&profile)).await;
        let base = fingerprint_for(&profile);

        let mut wrong_host = base.clone();
        wrong_host.host = "staging.db.internal".into();
        assert!(
            verify_network_write_allowed(&state, &wrong_host)
                .await
                .is_err()
        );

        let mut wrong_port = base.clone();
        wrong_port.port = 3307;
        assert!(
            verify_network_write_allowed(&state, &wrong_port)
                .await
                .is_err()
        );

        let mut wrong_database = base.clone();
        wrong_database.database = "analytics".into();
        assert!(
            verify_network_write_allowed(&state, &wrong_database)
                .await
                .is_err()
        );

        let mut wrong_username = base.clone();
        wrong_username.username = "other".into();
        assert!(
            verify_network_write_allowed(&state, &wrong_username)
                .await
                .is_err()
        );

        let mut wrong_engine = base.clone();
        wrong_engine.database_type = DatabaseType::PostgreSql;
        assert!(
            verify_network_write_allowed(&state, &wrong_engine)
                .await
                .is_err()
        );

        let mut stale_timestamp = base;
        stale_timestamp.profile_updated_at = profile.updated_at - chrono::Duration::seconds(1);
        assert!(
            verify_network_write_allowed(&state, &stale_timestamp)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn source_write_guard_blocks_locked_and_missing_sources() {
        let locked = sample_profile(true);
        let state = test_state(Some(&locked)).await;
        assert_eq!(
            verify_source_write_allowed(&state, locked.id)
                .await
                .unwrap_err(),
            READ_ONLY_LOCK_MESSAGE
        );
        assert!(
            verify_source_write_allowed(&state, Uuid::new_v4())
                .await
                .is_err()
        );

        let unlocked = sample_profile(false);
        state.store.save_data_source(&unlocked).await.unwrap();
        assert_eq!(
            verify_source_write_allowed(&state, unlocked.id)
                .await
                .unwrap(),
            unlocked
        );
    }

    #[tokio::test]
    async fn record_write_audit_is_best_effort_even_after_store_closes() {
        let profile = sample_profile(false);
        let state = test_state(Some(&profile)).await;
        let entry = WriteAuditLogEntry {
            id: Uuid::new_v4(),
            source_id: profile.id,
            executed_at: Utc::now().to_rfc3339(),
            operation_kind: WriteAuditOperationKind::SchemaDdl,
            risk_level: WriteAuditRiskLevel::Medium,
            summary: "Schema DDL".into(),
            statement_preview: Some("CREATE TABLE t (id INT)".into()),
            rows_affected: None,
            duration_ms: 12,
            status: WriteAuditStatus::Succeeded,
            error_message: None,
        };
        record_write_audit(&state, entry.clone()).await;
        assert_eq!(
            state
                .store
                .list_write_audit_log(profile.id, 10)
                .await
                .unwrap(),
            vec![entry.clone()]
        );

        state.store.close().await;
        record_write_audit(&state, entry).await;
    }

    #[test]
    fn preview_truncation_and_table_summary_formatting_are_safe() {
        assert_eq!(truncate_statement_preview("  SELECT 1  ", 20), "SELECT 1");
        assert_eq!(truncate_statement_preview("订单表变更记录", 4), "订单表变…");
        assert_eq!(
            format_table_save_summary("orders", 2, 3, 1),
            "Table orders: +2 / ~3 / -1"
        );
    }

    #[tokio::test]
    async fn network_write_guard_rejects_server_scoped_profiles() {
        for database_type in [DatabaseType::MySql, DatabaseType::PostgreSql] {
            for db_name in ["", "   "] {
                let mut profile = sample_profile(false);
                profile.database_type = database_type;
                profile.database = db_name.into();
                let state = test_state(Some(&profile)).await;
                let err = verify_network_write_allowed(&state, &fingerprint_for(&profile))
                    .await
                    .unwrap_err();
                assert_eq!(err, SERVER_CONNECTION_DATABASE_REQUIRED_MESSAGE);
            }
        }
    }
}
