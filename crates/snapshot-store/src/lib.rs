//! Local `SQLite` persistence for immutable snapshots and change sets.

use std::{collections::BTreeSet, path::Path, str::FromStr};

use chrono::Utc;
use extension_model::{ChangeProvenance, CodeLineageLink};
use schema_diff::SchemaChangeSet;
use schema_model::{
    DataSourceProfile, DatabaseSnapshot, IgnoredRelationshipInference, LogicalRelationship,
};
use semantic_model::{CanvasLayout, DomainGroup, ObjectAnnotation, SavedView};
use serde::{Deserialize, Serialize};
use settings_model::{
    AppSettings, DataSourceSettings, OrganizationPolicy, ProjectSettings, StorageUsage,
};
use sqlx::{Row, SqlitePool, sqlite::SqliteConnectOptions, sqlite::SqlitePoolOptions};
use thiserror::Error;
use uuid::Uuid;

pub mod agent_handoffs;
pub mod change_review;
pub mod cloud;
mod code_view;
pub mod credential_cleanup;
pub mod delivery_evidence;
pub mod external_mcp;
mod github_reset;
mod import_safety;
mod knowledge;
pub mod lead_follow_up;
pub mod lead_requests;
pub mod local_agent_sessions;
pub mod milestones;
pub mod ontology;
pub mod orchestrator_store;
pub mod pipeline_store;
pub mod project_memory;
pub mod relationship_batches;
mod snapshot_history;
pub mod sync_state;
pub mod workspace_records;
pub use external_mcp::{
    ExternalMcpAuditEntry, ExternalMcpAuditStatus, ExternalMcpProfileRecord,
    MAX_EXTERNAL_MCP_AUDIT_ENTRIES, normalize_external_mcp_audit_tool_name,
};
pub use orchestrator_store::{StoredOrchestratorArtifactRow, StoredOrchestratorPlanRow};
pub use sync_state::{
    StoredAppliedBatch, StoredPendingReview, StoredSyncEntityState, SyncTransactionBatch,
};
pub use workspace_records::{UpsertWorkspaceRecord, WorkspaceRecord};

const LOCAL_SCHEMA_VERSION: i64 = 22;
const WRITE_AUDIT_LOG_RETENTION_LIMIT: i64 = 500;

#[derive(Debug, Error)]
pub enum SnapshotStoreError {
    #[error("SQLite operation failed: {0}")]
    Database(#[from] sqlx::Error),
    #[error("stored snapshot payload is invalid: {0}")]
    Serialization(#[from] serde_json::Error),
    #[error("stored identifier is invalid: {0}")]
    Identifier(#[from] uuid::Error),
    #[error("local database schema version {0} is newer than this application supports")]
    UnsupportedSchema(i64),
    #[error("workspace changed during factory reset")]
    StaleWorkspace,
    #[error("{0}")]
    KnowledgeConflict(String),
    #[error("{0}")]
    ReviewConflict(String),
    #[error("{0}")]
    OntologyConflict(String),
    #[error("{0}")]
    OrchestratorConflict(String),
    #[error("local database backup failed: {0}")]
    Io(#[from] std::io::Error),
}

/// A capture result always references a persisted snapshot, including an unchanged model.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSnapshotCapture {
    pub snapshot: DatabaseSnapshot,
    pub stored: bool,
    pub change_set: Option<SchemaChangeSet>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotSummary {
    pub id: Uuid,
    pub source_id: Uuid,
    pub captured_at: String,
    pub fingerprint: String,
    pub database_name: String,
    pub schema_count: usize,
    pub table_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncQueueItem {
    pub id: Uuid,
    pub source_id: Uuid,
    pub event_kind: String,
    pub idempotency_key: String,
    pub payload: serde_json::Value,
    pub base_version: i64,
    pub attempts: u32,
    pub state: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceDataImpact {
    pub connection_records: u64,
    pub snapshot_records: u64,
    pub semantic_records: u64,
    pub pending_sync_records: u64,
    pub snapshot_bytes: u64,
    pub semantic_bytes: u64,
    pub sync_queue_bytes: u64,
    pub estimated_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableModelBackup {
    pub format_version: u16,
    pub exported_at: String,
    pub source_id: Uuid,
    pub source_profile: Option<DataSourceProfile>,
    pub source_settings: DataSourceSettings,
    pub snapshots: Vec<DatabaseSnapshot>,
    pub change_sets: Vec<SchemaChangeSet>,
    pub annotations: Vec<ObjectAnnotation>,
    pub domain_groups: Vec<DomainGroup>,
    pub saved_views: Vec<SavedView>,
    pub layouts: Vec<CanvasLayout>,
    pub provenance: Vec<ChangeProvenance>,
    pub lineage: Vec<CodeLineageLink>,
    #[serde(default)]
    pub logical_relationships: Vec<LogicalRelationship>,
    #[serde(default)]
    pub ignored_relationship_inferences: Vec<IgnoredRelationshipInference>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalAccessRecord {
    pub capability: String,
    pub last_access_at: String,
    pub outcome: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryHistoryEntry {
    pub id: Uuid,
    pub source_id: Uuid,
    pub executed_at: String,
    pub sql_text: String,
    pub duration_ms: u64,
    pub row_count: usize,
    pub status: String,
    pub error_kind: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WriteAuditOperationKind {
    WriteSql,
    MysqlEventDdl,
    NetworkTableSave,
    SchemaDdl,
    SqliteTableSave,
    CreateDatabase,
    ViewDdl,
    RoutineDdl,
}

impl WriteAuditOperationKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::WriteSql => "writeSql",
            Self::MysqlEventDdl => "mysqlEventDdl",
            Self::NetworkTableSave => "networkTableSave",
            Self::SchemaDdl => "schemaDdl",
            Self::SqliteTableSave => "sqliteTableSave",
            Self::CreateDatabase => "createDatabase",
            Self::ViewDdl => "viewDdl",
            Self::RoutineDdl => "routineDdl",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WriteAuditRiskLevel {
    Safe,
    Medium,
    High,
}

impl WriteAuditRiskLevel {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Safe => "safe",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WriteAuditStatus {
    Succeeded,
    Failed,
    RolledBack,
    Cancelled,
}

impl WriteAuditStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::RolledBack => "rolledBack",
            Self::Cancelled => "cancelled",
        }
    }
}

/// Purely local write audit record. Never synchronized, published, exported to Git, or sent to AI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteAuditLogEntry {
    pub id: Uuid,
    pub source_id: Uuid,
    pub executed_at: String,
    pub operation_kind: WriteAuditOperationKind,
    pub risk_level: WriteAuditRiskLevel,
    pub summary: String,
    pub statement_preview: Option<String>,
    pub rows_affected: Option<u64>,
    pub duration_ms: u64,
    pub status: WriteAuditStatus,
    pub error_message: Option<String>,
}

impl From<&DatabaseSnapshot> for SnapshotSummary {
    fn from(snapshot: &DatabaseSnapshot) -> Self {
        Self {
            id: snapshot.id,
            source_id: snapshot.source_id,
            captured_at: snapshot.captured_at.to_rfc3339(),
            fingerprint: snapshot.fingerprint.clone(),
            database_name: snapshot.database.name.clone(),
            schema_count: snapshot.schemas.len(),
            table_count: snapshot
                .schemas
                .iter()
                .map(|schema| schema.tables.len())
                .sum(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct LocalSnapshotStore {
    pool: SqlitePool,
    review_cache: change_review::ReviewCache,
}

impl LocalSnapshotStore {
    /// Closes all pooled connections and waits for their file handles to be released.
    ///
    /// Call before moving or deleting a file-backed database on Windows. This also
    /// closes the shared pool held by any clones of this store.
    pub async fn close(&self) {
        self.pool.close().await;
        self.review_cache.clear();
    }

    /// Creates a consistent `SQLite` backup, including committed WAL contents.
    ///
    /// # Errors
    /// Returns an error if the destination exists, cannot be written, or fails integrity checks.
    pub async fn backup_for_update(&self, destination: &Path) -> Result<(), SnapshotStoreError> {
        Self::backup_pool_with_vacuum_into(&self.pool, destination, false).await
    }

    async fn verify_backup_integrity(path: &Path) -> bool {
        let Ok(backup) = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(SqliteConnectOptions::new().filename(path).read_only(true))
            .await
        else {
            return false;
        };
        let check = sqlx::query_scalar::<_, String>("PRAGMA quick_check")
            .fetch_one(&backup)
            .await;
        backup.close().await;
        check.is_ok_and(|status| status == "ok")
    }

    fn publish_exclusive_file(temp_path: &Path, destination: &Path) -> std::io::Result<()> {
        match std::fs::hard_link(temp_path, destination) {
            Ok(()) => {
                let _ = std::fs::remove_file(temp_path);
                Ok(())
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Err(error),
            Err(_) => {
                let mut src = std::fs::File::open(temp_path)?;
                let mut dst = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(destination)?;
                if let Err(copy_err) =
                    std::io::copy(&mut src, &mut dst).and_then(|_| dst.sync_all())
                {
                    drop(dst);
                    let _ = std::fs::remove_file(destination);
                    return Err(copy_err);
                }
                let _ = std::fs::remove_file(temp_path);
                Ok(())
            }
        }
    }

    async fn backup_pool_with_vacuum_into(
        pool: &SqlitePool,
        destination: &Path,
        allow_existing_valid: bool,
    ) -> Result<(), SnapshotStoreError> {
        let target = if destination.exists() {
            if !allow_existing_valid {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::AlreadyExists,
                    "Backup already exists",
                )
                .into());
            }
            if Self::verify_backup_integrity(destination).await {
                return Ok(());
            }
            // Existing backup file is unreadable or corrupt; write a verified sibling without clobbering it.
            let base = destination
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("local.pre.bak");
            destination.with_file_name(format!("{base}.{}.bak", Uuid::new_v4()))
        } else {
            destination.to_path_buf()
        };
        let temp_name = format!(
            "{}.{}.tmp",
            target
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("backup"),
            Uuid::new_v4()
        );
        let temp_path = target.with_file_name(temp_name);
        // VACUUM INTO must run outside any active transaction and captures WAL state atomically.
        if let Err(error) = sqlx::query("VACUUM INTO ?")
            .bind(temp_path.to_string_lossy().as_ref())
            .execute(pool)
            .await
        {
            let _ = std::fs::remove_file(&temp_path);
            return Err(error.into());
        }
        if !Self::verify_backup_integrity(&temp_path).await {
            let _ = std::fs::remove_file(&temp_path);
            return Err(std::io::Error::other("Update backup integrity check failed").into());
        }
        match Self::publish_exclusive_file(&temp_path, &target) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let _ = std::fs::remove_file(&temp_path);
                if allow_existing_valid && Self::verify_backup_integrity(&target).await {
                    Ok(())
                } else {
                    Err(error.into())
                }
            }
            Err(error) => {
                let _ = std::fs::remove_file(&temp_path);
                Err(error.into())
            }
        }
    }

    /// Opens a `SQLite` database and creates the `Nodal Studio` tables when needed.
    ///
    /// # Errors
    ///
    /// Returns an error when the URL is invalid, `SQLite` cannot be opened, or the
    /// local schema cannot be initialized.
    pub async fn open(database_url: &str) -> Result<Self, SnapshotStoreError> {
        let is_file_backed =
            !database_url.contains(":memory:") && !database_url.contains("mode=memory");
        // SQLx 0.9 defaults SqliteConnectOptions busy_timeout to 5 seconds; retain default until measured.
        let options = SqliteConnectOptions::from_str(database_url)?
            .create_if_missing(true)
            .foreign_keys(true);
        Self::open_with_options(options, is_file_backed).await
    }

    /// Opens a file-backed `SQLite` database without converting the path to a URL.
    ///
    /// # Errors
    ///
    /// Returns an error when the file cannot be opened or initialized.
    pub async fn open_path(path: impl AsRef<Path>) -> Result<Self, SnapshotStoreError> {
        let path = path.as_ref();
        if path.exists() && std::fs::metadata(path).is_ok_and(|meta| meta.len() > 0) {
            let probe_options = SqliteConnectOptions::new()
                .filename(path)
                .foreign_keys(true);
            let probe = SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(probe_options)
                .await?;
            let version = sqlx::query_scalar::<_, i64>("PRAGMA user_version")
                .fetch_one(&probe)
                .await?;
            let backup_result = if (0..LOCAL_SCHEMA_VERSION).contains(&version) {
                let backup = path.with_extension(format!("pre-v{version}.bak"));
                // Use WAL-safe VACUUM INTO with exclusive temp file and PRAGMA quick_check.
                Self::backup_pool_with_vacuum_into(&probe, &backup, true).await
            } else {
                Ok(())
            };
            probe.close().await;
            backup_result?;
        }
        // SQLx 0.9 defaults SqliteConnectOptions busy_timeout to 5 seconds; retain default until measured.
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .foreign_keys(true);
        Self::open_with_options(options, true).await
    }

    async fn enable_wal_if_supported(pool: &SqlitePool) {
        // Enable WAL only for local file-backed databases; gracefully keep fallback mode if unsupported.
        if let Ok(mode) = sqlx::query_scalar::<_, String>("PRAGMA journal_mode = WAL")
            .fetch_one(pool)
            .await
            && mode.eq_ignore_ascii_case("wal")
        {
            let _ = sqlx::query("PRAGMA synchronous = NORMAL")
                .execute(pool)
                .await;
        }
    }

    async fn open_with_options(
        options: SqliteConnectOptions,
        enable_wal: bool,
    ) -> Result<Self, SnapshotStoreError> {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .after_connect(|connection, _| {
                Box::pin(change_review::initialize_connection(connection))
            })
            .connect_with(options)
            .await?;
        if enable_wal {
            Self::enable_wal_if_supported(&pool).await;
        }
        let store = Self {
            pool,
            review_cache: change_review::ReviewCache::default(),
        };
        if let Err(error) = store.initialize().await {
            store.close().await;
            return Err(error);
        }
        Ok(store)
    }

    /// Creates or updates a non-sensitive data-source profile.
    ///
    /// # Errors
    ///
    /// Returns an error when serialization or `SQLite` persistence fails.
    pub async fn save_data_source(
        &self,
        profile: &DataSourceProfile,
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin().await?;
        Self::save_profile_in(&mut tx, profile).await?;
        knowledge::states_in(&mut tx, profile.id).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn save_profile_in(
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        profile: &DataSourceProfile,
    ) -> Result<(), SnapshotStoreError> {
        if ontology::connection_identity_in(tx, profile.id).await?
            != ontology::connection_identity(Some(profile))
        {
            ontology::record_source_change(tx, profile.id).await?;
        }
        sqlx::query(
            r"
            INSERT INTO data_sources (id, display_name, updated_at, payload_json)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                display_name = excluded.display_name,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            ",
        )
        .bind(profile.id.to_string())
        .bind(&profile.display_name)
        .bind(profile.updated_at.to_rfc3339())
        .bind(serde_json::to_string(profile)?)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    /// Atomically accept a successfully inspected connection and its snapshot.
    /// # Errors
    /// Returns an error without changing the old profile or confirmation if persistence fails.
    pub async fn save_verified_source(
        &self,
        profile: &DataSourceProfile,
        snapshot: &DatabaseSnapshot,
    ) -> Result<StoredSnapshotCapture, SnapshotStoreError> {
        if profile.id != snapshot.source_id {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "Snapshot source does not match the verified connection.".into(),
            ));
        }
        self.save_capture(snapshot, Some(profile), None).await
    }

    /// Accept an inspected snapshot, change set, outbox event and retention atomically.
    /// Consecutive identical captures reuse the persisted current snapshot.
    /// # Errors
    /// Returns an error without changing storage when persistence fails.
    pub async fn save_captured_snapshot(
        &self,
        snapshot: &DatabaseSnapshot,
    ) -> Result<StoredSnapshotCapture, SnapshotStoreError> {
        self.save_capture(snapshot, None, None).await
    }

    /// Accepts a capture only if the database connection that produced it is still current.
    ///
    /// # Errors
    /// Rejects a changed connection and propagates persistence failures.
    pub async fn save_captured_snapshot_for(
        &self,
        profile: &DataSourceProfile,
        snapshot: &DatabaseSnapshot,
    ) -> Result<StoredSnapshotCapture, SnapshotStoreError> {
        let identity = ontology::connection_identity(Some(profile));
        if profile.id != snapshot.source_id {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "Snapshot source does not match the captured connection.".into(),
            ));
        }
        self.save_capture(snapshot, None, Some(&identity)).await
    }

    async fn save_capture(
        &self,
        snapshot: &DatabaseSnapshot,
        profile: Option<&DataSourceProfile>,
        expected_identity: Option<&str>,
    ) -> Result<StoredSnapshotCapture, SnapshotStoreError> {
        let mut tx = self.pool.begin().await?;
        if let Some(expected) = expected_identity
            && ontology::connection_identity_in(&mut tx, snapshot.source_id).await? != expected
        {
            return Err(SnapshotStoreError::KnowledgeConflict(
                "The connection changed during capture. Refresh its current schema.".into(),
            ));
        }
        let previous = sqlx::query("SELECT payload_json FROM schema_snapshots WHERE source_id=? ORDER BY captured_at DESC LIMIT 1")
            .bind(snapshot.source_id.to_string()).fetch_optional(&mut *tx).await?
            .map(|r| serde_json::from_str::<DatabaseSnapshot>(r.get("payload_json"))).transpose()?;
        if let Some(profile) = profile {
            Self::save_profile_in(&mut tx, profile).await?;
        }
        let (snapshot, stored) = if let Some(current) = previous
            .as_ref()
            .filter(|current| current.fingerprint == snapshot.fingerprint)
        {
            (current.clone(), false)
        } else {
            if !Self::save_snapshot_in(&mut tx, snapshot).await? {
                return Err(SnapshotStoreError::KnowledgeConflict(
                    "The capture identity already belongs to a different stored model.".into(),
                ));
            }
            (snapshot.clone(), true)
        };
        let change = if stored {
            previous.map(|before| schema_diff::diff_snapshots(&before, &snapshot))
        } else {
            None
        };
        if let Some(change) = &change {
            Self::save_change_set_in(&mut tx, change).await?;
        }
        if stored {
            Self::enqueue_sync_in(
                &mut tx,
                &SyncQueueItem {
                    id: Uuid::new_v4(),
                    source_id: snapshot.source_id,
                    event_kind: "snapshot.capture".into(),
                    idempotency_key: format!(
                        "{}:snapshot.capture:{}",
                        snapshot.source_id, snapshot.id
                    ),
                    payload: serde_json::json!({"snapshot": snapshot, "changeSet": change}),
                    base_version: 0,
                    attempts: 0,
                    state: "pending".into(),
                    created_at: Utc::now().to_rfc3339(),
                },
            )
            .await?;
            let settings =
                sqlx::query("SELECT payload_json FROM data_source_settings WHERE source_id=?")
                    .bind(snapshot.source_id.to_string())
                    .fetch_optional(&mut *tx)
                    .await?
                    .map(|r| serde_json::from_str::<DataSourceSettings>(r.get("payload_json")))
                    .transpose()?
                    .unwrap_or_else(|| DataSourceSettings::defaults_for(snapshot.source_id));
            let (count, cutoff) = match settings.storage.retention {
                settings_model::RetentionPolicy::Forever => (None, None),
                settings_model::RetentionPolicy::Count => {
                    (Some(usize::from(settings.storage.retention_value)), None)
                }
                settings_model::RetentionPolicy::Days => (
                    None,
                    Some(
                        (Utc::now()
                            - chrono::Duration::days(i64::from(settings.storage.retention_value)))
                        .to_rfc3339(),
                    ),
                ),
            };
            if count.is_some() || cutoff.is_some() {
                Self::prune_snapshots_in(
                    &mut tx,
                    snapshot.source_id,
                    count,
                    cutoff.as_deref(),
                    settings.storage.preserve_high_risk,
                )
                .await?;
            }
        }
        change_review::receipt_in(&mut tx, &snapshot).await?;
        knowledge::states_in(&mut tx, snapshot.source_id).await?;
        tx.commit().await?;
        Ok(StoredSnapshotCapture {
            snapshot,
            stored,
            change_set: change,
        })
    }

    /// Lists all non-sensitive data-source profiles by display name.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access fails or a stored payload is invalid.
    pub async fn list_data_sources(&self) -> Result<Vec<DataSourceProfile>, SnapshotStoreError> {
        Self::list_data_sources_using(&self.pool).await
    }

    async fn list_data_sources_using<'a>(
        executor: impl sqlx::SqliteExecutor<'a>,
    ) -> Result<Vec<DataSourceProfile>, SnapshotStoreError> {
        let rows = sqlx::query("SELECT payload_json FROM data_sources ORDER BY display_name, id")
            .fetch_all(executor)
            .await?;
        rows.into_iter()
            .map(|row| serde_json::from_str(row.get("payload_json")).map_err(Into::into))
            .collect()
    }

    /// Insert connection profiles together if the previously previewed state is current.
    ///
    /// # Errors
    ///
    /// Returns an error on a database failure or a profile ID collision.
    pub async fn insert_connection_sync_profiles(
        &self,
        expected: &[DataSourceProfile],
        added: &[DataSourceProfile],
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        if Self::list_data_sources_using(&mut *tx).await? != expected {
            tx.rollback().await?;
            return Ok(false);
        }
        Self::insert_connection_profiles_in(&mut tx, added).await?;
        tx.commit().await?;
        Ok(true)
    }

    async fn insert_connection_profiles_in(
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        added: &[DataSourceProfile],
    ) -> Result<(), SnapshotStoreError> {
        for profile in added {
            sqlx::query("INSERT INTO data_sources (id, display_name, updated_at, payload_json) VALUES (?, ?, ?, ?)")
                .bind(profile.id.to_string())
                .bind(&profile.display_name)
                .bind(profile.updated_at.to_rfc3339())
                .bind(serde_json::to_string(profile)?)
                .execute(&mut **tx)
                .await?;
        }
        Ok(())
    }

    /// Reads local-only synchronization state, outside the portable settings document.
    ///
    /// # Errors
    /// Returns an error if the database cannot be read.
    pub async fn connection_folder_state(&self) -> Result<Option<String>, SnapshotStoreError> {
        Self::connection_folder_state_using(&self.pool).await
    }

    async fn connection_folder_state_using<'a>(
        executor: impl sqlx::SqliteExecutor<'a>,
    ) -> Result<Option<String>, SnapshotStoreError> {
        Ok(sqlx::query_scalar(
            "SELECT payload_json FROM app_settings WHERE settings_key = 'connection-folder'",
        )
        .fetch_optional(executor)
        .await?)
    }

    /// Commits the sync cursor together with any reviewed local profile changes.
    ///
    /// # Errors
    /// Returns an error if the transaction or serialization fails.
    pub async fn commit_connection_folder(
        &self,
        previous: Option<&str>,
        next: &str,
        reviewed: Option<&[DataSourceProfile]>,
        added: &[DataSourceProfile],
        updated: &[DataSourceProfile],
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        if Self::connection_folder_state_using(&mut *tx)
            .await?
            .as_deref()
            != previous
            || (match reviewed {
                Some(profiles) => Self::list_data_sources_using(&mut *tx).await? != profiles,
                None => false,
            })
        {
            tx.rollback().await?;
            return Ok(false);
        }
        Self::insert_connection_profiles_in(&mut tx, added).await?;
        for profile in updated {
            Self::save_profile_in(&mut tx, profile).await?;
            knowledge::states_in(&mut tx, profile.id).await?;
        }
        sqlx::query("INSERT INTO app_settings (settings_key, schema_version, payload_json) VALUES ('connection-folder', 1, ?) ON CONFLICT(settings_key) DO UPDATE SET payload_json = excluded.payload_json")
            .bind(next)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(true)
    }

    /// Loads one non-sensitive data-source profile.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access fails or a stored payload is invalid.
    pub async fn get_data_source(
        &self,
        id: Uuid,
    ) -> Result<Option<DataSourceProfile>, SnapshotStoreError> {
        let row = sqlx::query("SELECT payload_json FROM data_sources WHERE id = ?")
            .bind(id.to_string())
            .fetch_optional(&self.pool)
            .await?;
        row.map(|row| serde_json::from_str(row.get("payload_json")))
            .transpose()
            .map_err(Into::into)
    }

    /// Saves the versioned, non-sensitive application settings document.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or serialization fails.
    pub async fn save_app_settings(
        &self,
        settings: &AppSettings,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query(
            "INSERT INTO app_settings (settings_key, schema_version, payload_json) VALUES ('global', ?, ?) ON CONFLICT(settings_key) DO UPDATE SET schema_version = excluded.schema_version, payload_json = excluded.payload_json",
        )
        .bind(i64::from(settings.schema_version))
        .bind(serde_json::to_string(settings)?)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Loads application settings, returning product defaults before the first save.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or deserialization fails.
    pub async fn get_app_settings(&self) -> Result<AppSettings, SnapshotStoreError> {
        let row =
            sqlx::query("SELECT payload_json FROM app_settings WHERE settings_key = 'global'")
                .fetch_optional(&self.pool)
                .await?;
        row.map(|row| serde_json::from_str(row.get("payload_json")))
            .transpose()
            .map(Option::unwrap_or_default)
            .map_err(Into::into)
    }

    /// Saves settings scoped to one database source. Secrets are not part of this type.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or serialization fails.
    pub async fn save_data_source_settings(
        &self,
        settings: &DataSourceSettings,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query(
            "INSERT INTO data_source_settings (source_id, schema_version, payload_json) VALUES (?, ?, ?) ON CONFLICT(source_id) DO UPDATE SET schema_version = excluded.schema_version, payload_json = excluded.payload_json",
        )
        .bind(settings.source_id.to_string())
        .bind(i64::from(settings.schema_version))
        .bind(serde_json::to_string(settings)?)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Loads source settings or creates a default document for a known source ID.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or deserialization fails.
    pub async fn get_data_source_settings(
        &self,
        source_id: Uuid,
    ) -> Result<DataSourceSettings, SnapshotStoreError> {
        let row = sqlx::query("SELECT payload_json FROM data_source_settings WHERE source_id = ?")
            .bind(source_id.to_string())
            .fetch_optional(&self.pool)
            .await?;
        row.map(|row| serde_json::from_str(row.get("payload_json")))
            .transpose()
            .map(|value| value.unwrap_or_else(|| DataSourceSettings::defaults_for(source_id)))
            .map_err(Into::into)
    }

    /// Lists every source-scoped non-sensitive settings document.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or deserialization fails.
    pub async fn list_data_source_settings(
        &self,
    ) -> Result<Vec<DataSourceSettings>, SnapshotStoreError> {
        let rows = sqlx::query("SELECT payload_json FROM data_source_settings ORDER BY source_id")
            .fetch_all(&self.pool)
            .await?;
        deserialize_payloads(rows)
    }

    /// Saves shared project policy without local credentials or layouts.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or serialization fails.
    pub async fn save_project_settings(
        &self,
        settings: &ProjectSettings,
    ) -> Result<(), SnapshotStoreError> {
        Self::save_project_settings_in(&mut *self.pool.acquire().await?, settings).await
    }

    async fn save_project_settings_in(
        conn: &mut sqlx::SqliteConnection,
        settings: &ProjectSettings,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query(
            "INSERT INTO project_settings (project_id, schema_version, payload_json) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET schema_version = excluded.schema_version, payload_json = excluded.payload_json",
        )
        .bind(&settings.project_id)
        .bind(i64::from(settings.schema_version))
        .bind(serde_json::to_string(settings)?)
        .execute(conn)
        .await?;
        Ok(())
    }

    /// Loads shared project settings when they have been cached locally.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or deserialization fails.
    pub async fn get_project_settings(
        &self,
        project_id: &str,
    ) -> Result<Option<ProjectSettings>, SnapshotStoreError> {
        let row = sqlx::query("SELECT payload_json FROM project_settings WHERE project_id = ?")
            .bind(project_id)
            .fetch_optional(&self.pool)
            .await?;
        row.map(|row| serde_json::from_str(row.get("payload_json")))
            .transpose()
            .map_err(Into::into)
    }

    /// Persists an organization policy cache without credentials or user data.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or serialization fails.
    pub async fn save_organization_policy(
        &self,
        policy: &OrganizationPolicy,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query(
            "INSERT INTO organization_policy (policy_key, version, payload_json) VALUES ('active', ?, ?) ON CONFLICT(policy_key) DO UPDATE SET version = excluded.version, payload_json = excluded.payload_json",
        )
        .bind(i64::try_from(policy.version).unwrap_or(i64::MAX))
        .bind(serde_json::to_string(policy)?)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Loads the cached organization policy or unrestricted local defaults.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or deserialization fails.
    pub async fn get_organization_policy(&self) -> Result<OrganizationPolicy, SnapshotStoreError> {
        let row =
            sqlx::query("SELECT payload_json FROM organization_policy WHERE policy_key = 'active'")
                .fetch_optional(&self.pool)
                .await?;
        row.map(|row| serde_json::from_str(row.get("payload_json")))
            .transpose()
            .map(Option::unwrap_or_default)
            .map_err(Into::into)
    }

    /// Records a non-sensitive external capability access timestamp.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` persistence fails.
    pub async fn record_external_access(
        &self,
        capability: &str,
        outcome: &str,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query(
            "INSERT INTO external_access_log (capability, last_access_at, outcome) VALUES (?, ?, ?) ON CONFLICT(capability) DO UPDATE SET last_access_at = excluded.last_access_at, outcome = excluded.outcome",
        )
        .bind(capability)
        .bind(Utc::now().to_rfc3339())
        .bind(outcome)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Lists the latest non-sensitive external capability access timestamps.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access fails.
    pub async fn list_external_access(
        &self,
    ) -> Result<Vec<ExternalAccessRecord>, SnapshotStoreError> {
        Ok(sqlx::query(
            "SELECT capability, last_access_at, outcome FROM external_access_log ORDER BY capability",
        )
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(|row| ExternalAccessRecord {
            capability: row.get("capability"),
            last_access_at: row.get("last_access_at"),
            outcome: row.get("outcome"),
        })
        .collect())
    }

    /// Calculates non-sensitive local storage totals directly from `SQLite` payload sizes.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` aggregation fails.
    pub async fn storage_usage(&self) -> Result<StorageUsage, SnapshotStoreError> {
        let row = sqlx::query(
            r"
            SELECT
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM schema_snapshots) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM schema_change_sets) AS snapshot_bytes,
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM object_annotations) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM domain_groups) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM saved_views) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM change_provenance) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM code_lineage) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM logical_relationships) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM ignored_relationship_inferences) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM ontology_definitions) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM local_orchestrator_plans) +
              (SELECT COALESCE(SUM(content_bytes), 0) FROM local_orchestrator_artifacts) +
              (SELECT COALESCE(SUM(LENGTH(snapshot) + LENGTH(proof) + LENGTH(task)), 0) FROM local_lead_requests) +
              (SELECT COALESCE(SUM(LENGTH(proof)), 0) FROM local_lead_views) +
              (SELECT COALESCE(SUM(LENGTH(request_hash) + LENGTH(response_json)), 0) FROM local_lead_idempotency) +
              (SELECT COALESCE(SUM(LENGTH(confirmation_reasons_json) + COALESCE(LENGTH(collaboration_json), 0)), 0) FROM local_lead_intents) +
              (SELECT COALESCE(SUM(LENGTH(source_ids_json) + LENGTH(payload_json)), 0) FROM local_requirement_snapshots) +
              (SELECT COALESCE(SUM(LENGTH(execution_json)), 0) FROM local_pipeline_plans) +
              (SELECT COALESCE(SUM(LENGTH(dependencies_json) + COALESCE(LENGTH(start_json), 0) + COALESCE(LENGTH(result_json), 0)), 0) FROM local_pipeline_runs) +
              (SELECT COALESCE(SUM(LENGTH(kind) + COALESCE(LENGTH(detail), 0)), 0) FROM local_pipeline_events) +
              (SELECT COALESCE(SUM(LENGTH(text) + LENGTH(scope_path) + LENGTH(tags)), 0) FROM local_project_memory) +
              (SELECT COALESCE(SUM(LENGTH(source_ref) + COALESCE(LENGTH(source_digest), 0) + COALESCE(LENGTH(source_locator), 0) + COALESCE(LENGTH(verification_note), 0)), 0) FROM local_project_memory_sources) +
              (SELECT COALESCE(SUM(LENGTH(goal) + LENGTH(principles) + LENGTH(scope_summary) + LENGTH(exclusions)), 0) FROM local_project_briefs) +
              (SELECT COALESCE(SUM(LENGTH(scope_key) + LENGTH(context_digest) + LENGTH(memory_ids_json)), 0) FROM local_project_context_sessions) +
              (SELECT COALESCE(SUM(LENGTH(decision_revisions_json) + LENGTH(context_digest)), 0) FROM local_project_task_context_pins) +
              (SELECT COALESCE(SUM(LENGTH(title) + LENGTH(user_outcome) + LENGTH(scope) + LENGTH(exclusions) + COALESCE(LENGTH(authorized_snapshot_json), 0)), 0) FROM local_milestones) +
              (SELECT COALESCE(SUM(LENGTH(title) + LENGTH(goal) + LENGTH(acceptance_criteria_json)), 0) FROM local_milestone_tasks) +
              (SELECT COALESCE(SUM(LENGTH(required_condition)), 0) FROM local_milestone_dependencies) +
              (SELECT COALESCE(SUM(LENGTH(manifest_json) + LENGTH(patch_text)), 0) FROM local_milestone_artifacts) +
              (SELECT COALESCE(SUM(LENGTH(included_artifact_ids_json) + LENGTH(conflict_paths_json) + COALESCE(LENGTH(test_summary), 0) + COALESCE(LENGTH(review_summary), 0)), 0) FROM local_milestone_integrations) +
              (SELECT COALESCE(SUM(LENGTH(request_hash) + LENGTH(response_json)), 0) FROM local_milestone_batch_idempotency) +
              (SELECT COALESCE(SUM(LENGTH(statement) + LENGTH(required_evidence_types_json) + LENGTH(definition_digest)), 0) FROM local_acceptance_criteria) +
              (SELECT COALESCE(SUM(LENGTH(summary) + LENGTH(detail_json) + LENGTH(case_ids_json) + LENGTH(artifact_ids_json)), 0) FROM local_verification_evidence) +
              (SELECT COALESCE(SUM(byte_size), 0) FROM local_controlled_artifacts) +
              (SELECT COALESCE(SUM(LENGTH(content_markdown) + LENGTH(metadata_json) + LENGTH(evidence_ids_json)), 0) FROM local_delivery_reports) +
              (SELECT COALESCE(SUM(LENGTH(aspect) + LENGTH(note)), 0) FROM local_product_feedback) +
              (SELECT COALESCE(SUM(LENGTH(reason)), 0) FROM local_task_archive_state) +
              (SELECT COALESCE(SUM(LENGTH(scope_json) + LENGTH(summary_json)), 0) FROM local_lead_outbox_events) +
              (SELECT COALESCE(SUM(LENGTH(conclusion) + LENGTH(completed_summary) + LENGTH(pending_verification) + LENGTH(blockers_json) + LENGTH(next_step)), 0) FROM local_lead_assessments) +
              (SELECT COALESCE(SUM(LENGTH(conclusion) + LENGTH(completed_summary) + LENGTH(pending_verification) + LENGTH(blockers_json) + LENGTH(next_step)), 0) FROM local_lead_topic_dispatches) +
              (SELECT COALESCE(SUM(LENGTH(result_json)), 0) FROM local_lead_action_idempotency) +
              (SELECT COALESCE(SUM(LENGTH(root_requirement_id) + COALESCE(LENGTH(topic), 0)), 0) FROM local_requirement_cost_ledger) AS semantic_bytes,
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM canvas_layouts) AS layout_bytes,
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM sync_queue) AS sync_queue_bytes,
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM app_settings) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM data_source_settings) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM project_settings) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM organization_policy) +
              (SELECT COALESCE(SUM(LENGTH(rollout) + COALESCE(LENGTH(autonomy), 0)), 0) FROM local_pipeline_policy) +
              (SELECT COALESCE(SUM(LENGTH(limits_json)), 0) FROM local_pipeline_settings) +
              (SELECT COALESCE(SUM(LENGTH(command_json)), 0) FROM local_pipeline_test_commands) +
              (SELECT COALESCE(SUM(LENGTH(config_json)), 0) FROM local_pipeline_packaging) +
              (SELECT COALESCE(SUM(LENGTH(allowed_engines_json) + LENGTH(redaction_level)), 0) FROM local_project_sharing_policy) +
              (SELECT COALESCE(SUM(LENGTH(mode) + COALESCE(LENGTH(paused_reason), 0)), 0) FROM local_lead_consumer_state) AS settings_bytes,
              (SELECT COUNT(*) FROM schema_snapshots) AS snapshot_count,
              (SELECT COUNT(*) FROM pending_cloud_sync) AS pending_sync_count
            ",
        )
        .fetch_one(&self.pool)
        .await?;
        let unsigned = |column| u64::try_from(row.get::<i64, _>(column)).unwrap_or(0);
        Ok(StorageUsage {
            snapshot_bytes: unsigned("snapshot_bytes"),
            semantic_bytes: unsigned("semantic_bytes"),
            layout_bytes: unsigned("layout_bytes"),
            sync_queue_bytes: unsigned("sync_queue_bytes"),
            settings_bytes: unsigned("settings_bytes"),
            snapshot_count: unsigned("snapshot_count"),
            pending_sync_count: unsigned("pending_sync_count"),
        })
    }

    /// Deletes personal canvas coordinates without touching snapshots or semantics.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` deletion fails.
    pub async fn clear_layouts(&self, source_id: Option<Uuid>) -> Result<u64, SnapshotStoreError> {
        let result = if let Some(source_id) = source_id {
            sqlx::query("DELETE FROM canvas_layouts WHERE source_id = ?")
                .bind(source_id.to_string())
                .execute(&self.pool)
                .await?
        } else {
            sqlx::query("DELETE FROM canvas_layouts")
                .execute(&self.pool)
                .await?
        };
        Ok(result.rows_affected())
    }

    /// Previews record counts and serialized payload bytes affected by source cleanup.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` aggregation fails.
    pub async fn source_data_impact(
        &self,
        source_id: Uuid,
    ) -> Result<SourceDataImpact, SnapshotStoreError> {
        let source = source_id.to_string();
        let row = sqlx::query(
            r"
            SELECT
              (SELECT COUNT(*) FROM data_sources WHERE id = ?) AS connection_records,
              (SELECT COUNT(*) FROM schema_snapshots WHERE source_id = ?) AS snapshot_records,
              (SELECT COUNT(*) FROM object_annotations WHERE source_id = ?) +
              (SELECT COUNT(*) FROM domain_groups WHERE source_id = ?) +
              (SELECT COUNT(*) FROM saved_views WHERE source_id = ?) +
              (SELECT COUNT(*) FROM canvas_layouts WHERE source_id = ?) +
              (SELECT COUNT(*) FROM code_lineage WHERE source_id = ?) +
              (SELECT COUNT(*) FROM logical_relationships WHERE source_id = ?) +
              (SELECT COUNT(*) FROM ignored_relationship_inferences WHERE source_id = ?) +
              (SELECT COUNT(*) FROM ontology_definitions WHERE source_id = ?1) AS semantic_records,
              (SELECT COUNT(*) FROM pending_cloud_sync WHERE source_id = ?) AS pending_sync_records,
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM schema_snapshots WHERE source_id = ?) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM schema_change_sets WHERE after_snapshot_id IN (SELECT id FROM schema_snapshots WHERE source_id = ?)) AS snapshot_bytes,
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM object_annotations WHERE source_id = ?) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM domain_groups WHERE source_id = ?) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM saved_views WHERE source_id = ?) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM canvas_layouts WHERE source_id = ?) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM code_lineage WHERE source_id = ?) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM logical_relationships WHERE source_id = ?) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM ignored_relationship_inferences WHERE source_id = ?) +
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM ontology_definitions WHERE source_id = ?1) AS semantic_bytes,
              (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM sync_queue WHERE source_id = ?) AS sync_queue_bytes
            ",
        )
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .bind(&source)
        .fetch_one(&self.pool)
        .await?;
        let unsigned = |column| u64::try_from(row.get::<i64, _>(column)).unwrap_or(0);
        Ok(SourceDataImpact {
            connection_records: unsigned("connection_records"),
            snapshot_records: unsigned("snapshot_records"),
            semantic_records: unsigned("semantic_records"),
            pending_sync_records: unsigned("pending_sync_records"),
            snapshot_bytes: unsigned("snapshot_bytes"),
            semantic_bytes: unsigned("semantic_bytes"),
            sync_queue_bytes: unsigned("sync_queue_bytes"),
            estimated_bytes: unsigned("snapshot_bytes")
                + unsigned("semantic_bytes")
                + unsigned("sync_queue_bytes"),
        })
    }

    /// Deletes explicitly selected categories of local data for one source.
    ///
    /// Connection, history, and semantic deletion are independent so cloud or
    /// credential removal is never implied by local cleanup.
    ///
    /// # Errors
    ///
    /// Returns an error when the transactional `SQLite` deletion fails.
    pub async fn delete_source_data(
        &self,
        source_id: Uuid,
        delete_connection: bool,
        delete_history: bool,
        delete_semantics: bool,
    ) -> Result<u64, SnapshotStoreError> {
        self.delete_source_data_with_aliases(
            source_id,
            delete_connection,
            delete_history,
            delete_semantics,
            &[],
        )
        .await
    }

    /// Removes data source records and personal search aliases in one transaction.
    ///
    /// # Errors
    /// Returns any `SQLite` write error.
    pub async fn delete_source_data_with_aliases(
        &self,
        source_id: Uuid,
        delete_connection: bool,
        delete_history: bool,
        delete_semantics: bool,
        alias_scopes: &[String],
    ) -> Result<u64, SnapshotStoreError> {
        let source = source_id.to_string();
        let mut transaction = self.pool.begin().await?;
        let mut affected = 0_u64;
        if delete_history || delete_semantics || delete_connection {
            for statement in [
                "DELETE FROM change_review_baselines WHERE source_id=?",
                "DELETE FROM change_review_events WHERE source_id=?",
                "DELETE FROM change_review_receipts WHERE source_id=?",
            ] {
                sqlx::query(statement)
                    .bind(&source)
                    .execute(&mut *transaction)
                    .await?;
            }
        }
        if delete_history {
            affected += sqlx::query(
                "DELETE FROM change_provenance WHERE change_set_id IN (SELECT c.id FROM schema_change_sets c JOIN schema_snapshots s ON s.id = c.after_snapshot_id WHERE s.source_id = ?)",
            )
            .bind(&source)
            .execute(&mut *transaction)
            .await?
            .rows_affected();
            affected += sqlx::query(
                "DELETE FROM schema_change_sets WHERE after_snapshot_id IN (SELECT id FROM schema_snapshots WHERE source_id = ?) OR before_snapshot_id IN (SELECT id FROM schema_snapshots WHERE source_id = ?)",
            )
            .bind(&source)
            .bind(&source)
            .execute(&mut *transaction)
            .await?
            .rows_affected();
            affected += sqlx::query("DELETE FROM schema_snapshots WHERE source_id = ?")
                .bind(&source)
                .execute(&mut *transaction)
                .await?
                .rows_affected();
        }
        if delete_semantics {
            for statement in [
                "DELETE FROM object_annotations WHERE source_id = ?",
                "DELETE FROM domain_groups WHERE source_id = ?",
                "DELETE FROM saved_views WHERE source_id = ?",
                "DELETE FROM canvas_layouts WHERE source_id = ?",
                "DELETE FROM code_lineage WHERE source_id = ?",
                "DELETE FROM logical_relationships WHERE source_id = ?",
                "DELETE FROM ignored_relationship_inferences WHERE source_id = ?",
                "DELETE FROM relationship_review_batches WHERE source_id = ?",
                "DELETE FROM relationship_review_versions WHERE source_id = ?",
                "DELETE FROM ontology_definitions WHERE source_id = ?",
                "DELETE FROM sync_queue WHERE source_id = ?",
            ] {
                affected += sqlx::query(statement)
                    .bind(&source)
                    .execute(&mut *transaction)
                    .await?
                    .rows_affected();
            }
        }
        affected += external_mcp::delete_for_source_in(
            &mut transaction,
            &source,
            delete_connection,
            delete_history,
        )
        .await?;
        if delete_history || delete_connection {
            affected += sqlx::query("DELETE FROM write_audit_log WHERE source_id = ?")
                .bind(&source)
                .execute(&mut *transaction)
                .await?
                .rows_affected();
        }
        if delete_connection {
            for scope in alias_scopes {
                affected += sqlx::query(
                    "DELETE FROM workspace_records
                     WHERE entity_type = 'search_alias' AND scope_key = ? AND workspace_id = 'personal' AND visibility = 'personal'",
                ).bind(scope).execute(&mut *transaction).await?.rows_affected();
            }
            for statement in [
                "DELETE FROM code_view_bindings WHERE source_id = ?",
                "DELETE FROM code_view_links WHERE source_id = ?",
                "DELETE FROM data_source_settings WHERE source_id = ?",
                "DELETE FROM data_sources WHERE id = ?",
            ] {
                affected += sqlx::query(statement)
                    .bind(&source)
                    .execute(&mut *transaction)
                    .await?
                    .rows_affected();
            }
        }
        knowledge::states_in(&mut transaction, source_id).await?;
        transaction.commit().await?;
        Ok(affected)
    }

    async fn queue_factory_reset(
        transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        folder_slots: &[Uuid],
    ) -> Result<(), SnapshotStoreError> {
        // Advance the WebView namespace and retire the GitHub cache atomically
        // with the wipe. A rollback leaves both clients on the prior generation.
        sqlx::query(
            "INSERT INTO local_reset_state (id, generation, github_pending) VALUES (1, ?, 1)
             ON CONFLICT(id) DO UPDATE SET generation = excluded.generation, github_pending = 1",
        )
        .bind(Uuid::new_v4().to_string())
        .execute(&mut **transaction)
        .await?;
        external_mcp::queue_reset_token_deletions_in(transaction).await?;
        credential_cleanup::queue_reset_credentials_in(transaction).await?;
        github_reset::queue_reset_credentials_in(transaction).await?;
        credential_cleanup::enqueue_folder_keys_in(transaction, folder_slots).await?;
        Ok(())
    }

    /// Deletes every local `Nodal Studio` record in one transaction.
    ///
    /// Keychain credentials are intentionally handled by the desktop boundary,
    /// because this storage crate never has access to operating-system secrets.
    ///
    /// # Errors
    ///
    /// Returns an error when the transactional `SQLite` reset fails.
    pub async fn factory_reset(&self) -> Result<u64, SnapshotStoreError> {
        self.factory_reset_with_folders(&[]).await
    }

    /// Also retire the unlock slots captured while holding the folder runtime lock.
    ///
    /// # Errors
    /// Returns an error if queuing deletions or wiping the local database fails.
    pub async fn factory_reset_with_folders(
        &self,
        folder_slots: &[Uuid],
    ) -> Result<u64, SnapshotStoreError> {
        let mut transaction = self.pool.begin().await?;
        Self::queue_factory_reset(&mut transaction, folder_slots).await?;
        let mut affected = 0_u64;
        for statement in [
            "DELETE FROM change_review_baselines",
            "DELETE FROM change_review_events",
            "DELETE FROM change_review_receipts",
            "DELETE FROM change_provenance",
            "DELETE FROM schema_change_sets",
            "DELETE FROM schema_snapshots",
            "DELETE FROM object_annotations",
            "DELETE FROM domain_groups",
            "DELETE FROM saved_views",
            "DELETE FROM canvas_layouts",
            "DELETE FROM code_lineage",
            "DELETE FROM code_view_bindings",
            "DELETE FROM code_view_links",
            "DELETE FROM logical_relationships",
            "DELETE FROM ignored_relationship_inferences",
            "DELETE FROM relationship_review_batches",
            "DELETE FROM relationship_review_versions",
            "DELETE FROM ontology_definitions",
            "DELETE FROM sync_queue",
            "DELETE FROM sync_folder_binding",
            "DELETE FROM sync_entity_state",
            "DELETE FROM sync_applied_batches",
            "DELETE FROM sync_pending_reviews",
            "DELETE FROM workspace_records",
            "DELETE FROM local_agent_session_links",
            "DELETE FROM local_agent_session_cursors",
            "DELETE FROM local_agent_sessions",
            "DELETE FROM local_agent_handoffs",
            "DELETE FROM local_project_task_context_pins",
            "DELETE FROM local_project_context_sessions",
            "DELETE FROM local_project_memory_sources",
            "DELETE FROM local_project_briefs",
            "DELETE FROM local_project_sharing_policy",
            "DELETE FROM local_project_memory",
            "DELETE FROM local_agent_legacy_claims",
            "DELETE FROM local_agent_legacy_snapshot WHERE raw_json != '{}'",
            "DELETE FROM local_requirement_lineage",
            "DELETE FROM local_requirement_cost_ledger",
            "DELETE FROM local_lead_topic_dispatches",
            "DELETE FROM local_lead_action_idempotency",
            "DELETE FROM local_lead_assessments",
            "DELETE FROM local_lead_consumer_state",
            "DELETE FROM local_lead_outbox_events",
            "DELETE FROM local_task_archive_state",
            "DELETE FROM local_product_feedback",
            "DELETE FROM local_delivery_report_refs",
            "DELETE FROM local_delivery_reports",
            "DELETE FROM local_controlled_artifacts",
            "DELETE FROM local_verification_evidence",
            "DELETE FROM local_acceptance_criteria",
            "DELETE FROM local_milestone_batch_idempotency",
            "DELETE FROM local_milestone_integrations",
            "DELETE FROM local_milestone_artifacts",
            "DELETE FROM local_milestone_dependencies",
            "DELETE FROM local_milestone_tasks",
            "DELETE FROM local_milestones",
            "DELETE FROM local_orchestrator_plans",
            "DELETE FROM local_orchestrator_artifacts",
            "DELETE FROM local_pipeline_events",
            "DELETE FROM local_pipeline_runs",
            "DELETE FROM local_lead_views",
            "DELETE FROM local_lead_requests",
            "DELETE FROM local_lead_idempotency",
            "DELETE FROM local_lead_intents",
            "DELETE FROM local_requirement_snapshots",
            "DELETE FROM local_pipeline_plans",
            "DELETE FROM local_pipeline_policy",
            "DELETE FROM local_pipeline_settings",
            "DELETE FROM local_pipeline_seats",
            "DELETE FROM local_pipeline_test_commands",
            "DELETE FROM local_pipeline_packaging",
            "DELETE FROM query_history",
            "DELETE FROM write_audit_log",
            "DELETE FROM external_mcp_audit_log",
            "DELETE FROM external_mcp_profiles",
            "DELETE FROM external_mcp_service_state",
            "DELETE FROM data_source_settings",
            "DELETE FROM data_sources",
            "DELETE FROM project_settings",
            "DELETE FROM organization_policy",
            "DELETE FROM external_access_log",
            "DELETE FROM app_settings",
        ] {
            affected += sqlx::query(statement)
                .execute(&mut *transaction)
                .await?
                .rows_affected();
        }
        // An older open window may retry staging its pre-reset WebView snapshot.
        sqlx::query("INSERT OR IGNORE INTO local_agent_legacy_snapshot VALUES (1, '{}')")
            .execute(&mut *transaction)
            .await?;
        transaction.commit().await?;
        Ok(affected)
    }

    /// Creates or updates semantic metadata for a physical database object.
    ///
    /// # Errors
    ///
    /// Returns an error when serialization or `SQLite` persistence fails.
    pub async fn save_annotation(
        &self,
        annotation: &ObjectAnnotation,
    ) -> Result<(), SnapshotStoreError> {
        Self::save_annotation_in(&mut *self.pool.acquire().await?, annotation).await
    }

    async fn save_annotation_in(
        conn: &mut sqlx::SqliteConnection,
        annotation: &ObjectAnnotation,
    ) -> Result<(), SnapshotStoreError> {
        let object_key = serde_json::to_string(&annotation.object_key)?;
        sqlx::query(
            r"
            INSERT INTO object_annotations (source_id, object_key, updated_at, payload_json)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(source_id, object_key) DO UPDATE SET
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            ",
        )
        .bind(annotation.source_id.to_string())
        .bind(object_key)
        .bind(annotation.updated_at.to_rfc3339())
        .bind(serde_json::to_string(annotation)?)
        .execute(conn)
        .await?;
        Ok(())
    }

    /// Lists semantic annotations for one data source.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access fails or a stored payload is invalid.
    pub async fn list_annotations(
        &self,
        source_id: Uuid,
    ) -> Result<Vec<ObjectAnnotation>, SnapshotStoreError> {
        let rows = sqlx::query(
            "SELECT payload_json FROM object_annotations WHERE source_id = ? ORDER BY updated_at DESC",
        )
        .bind(source_id.to_string())
        .fetch_all(&self.pool)
        .await?;
        deserialize_payloads(rows)
    }

    /// Creates or updates a model-only relationship for one data source.
    ///
    /// # Errors
    ///
    /// Returns an error when serialization or `SQLite` persistence fails.
    pub async fn save_logical_relationship(
        &self,
        relationship: &LogicalRelationship,
    ) -> Result<(), SnapshotStoreError> {
        Self::save_logical_relationship_in(&mut *self.pool.acquire().await?, relationship).await
    }

    async fn save_logical_relationship_in(
        conn: &mut sqlx::SqliteConnection,
        relationship: &LogicalRelationship,
    ) -> Result<(), SnapshotStoreError> {
        let result = sqlx::query(
            r"
            INSERT INTO logical_relationships (
                id, source_id, relationship_key, status, updated_at, payload_json
            ) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                source_id = excluded.source_id,
                relationship_key = excluded.relationship_key,
                status = excluded.status,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            WHERE logical_relationships.source_id = excluded.source_id
            ",
        )
        .bind(relationship.id.to_string())
        .bind(relationship.source_id.to_string())
        .bind(relationship.relationship_key())
        .bind(format!("{:?}", relationship.status).to_lowercase())
        .bind(relationship.updated_at.to_rfc3339())
        .bind(serde_json::to_string(relationship)?)
        .execute(conn)
        .await?;
        if result.rows_affected() == 0 {
            return Err(SnapshotStoreError::ReviewConflict(
                "The object belongs to another data source.".into(),
            ));
        }
        Ok(())
    }

    /// Lists model-only relationships for a data source.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or stored JSON decoding fails.
    pub async fn list_logical_relationships(
        &self,
        source_id: Uuid,
    ) -> Result<Vec<LogicalRelationship>, SnapshotStoreError> {
        let rows = sqlx::query(
            "SELECT payload_json FROM logical_relationships WHERE source_id = ? ORDER BY updated_at DESC",
        )
        .bind(source_id.to_string())
        .fetch_all(&self.pool)
        .await?;
        deserialize_payloads(rows)
    }

    // Take the writer lock before checking the scope. A concurrent capture
    // must either commit first (and invalidate this edit) or wait for it.
    async fn begin_relationship_write(
        &self,
        source_id: Uuid,
        snapshot_id: Uuid,
    ) -> Result<sqlx::Transaction<'_, sqlx::Sqlite>, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let latest = sqlx::query_scalar::<_, String>(
            "SELECT id FROM schema_snapshots WHERE source_id = ? ORDER BY captured_at DESC LIMIT 1",
        )
        .bind(source_id.to_string())
        .fetch_optional(&mut *tx)
        .await?;
        if latest.as_deref() != Some(&snapshot_id.to_string()) {
            return Err(SnapshotStoreError::ReviewConflict(
                "The schema snapshot changed. Reopen the latest model to edit relationships."
                    .into(),
            ));
        }
        Ok(tx)
    }

    /// Write a validated relationship and its sync event together. Derived
    /// status refreshes supply the previous record but do not emit a user edit.
    ///
    /// # Errors
    ///
    /// Rejects stale snapshots, concurrent changes and storage failures.
    pub async fn save_current_logical_relationship(
        &self,
        snapshot_id: Uuid,
        relationship: &LogicalRelationship,
        previous: Option<&relationship_batches::VersionedLogicalRelationship>,
        event: Option<&SyncQueueItem>,
    ) -> Result<i64, SnapshotStoreError> {
        let mut tx = self
            .begin_relationship_write(relationship.source_id, snapshot_id)
            .await?;
        let stored = sqlx::query_scalar::<_, String>(
            "SELECT payload_json FROM logical_relationships WHERE source_id = ? AND id = ?",
        )
        .bind(relationship.source_id.to_string())
        .bind(relationship.id.to_string())
        .fetch_optional(&mut *tx)
        .await?;
        let current: Option<LogicalRelationship> =
            stored.as_deref().map(serde_json::from_str).transpose()?;
        let id = relationship.id.to_string();
        let version =
            relationship_batches::version_in(&mut tx, relationship.source_id, &id, true).await?;
        if current.as_ref() != previous.map(|row| &row.relationship)
            || previous.is_some_and(|row| row.edit_version != version)
            || event.is_some_and(|e| e.source_id != relationship.source_id)
        {
            return Err(SnapshotStoreError::ReviewConflict(
                "This relationship changed. Reload it before saving.".into(),
            ));
        }
        Self::save_logical_relationship_in(&mut tx, relationship).await?;
        if let Some(event) = event {
            Self::enqueue_sync_in(&mut tx, event).await?;
        }
        let saved_version =
            relationship_batches::version_in(&mut tx, relationship.source_id, &id, true).await?;
        tx.commit().await?;
        Ok(saved_version)
    }

    /// Deletes only the version the user reviewed in the confirmation dialog.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` deletion fails.
    pub async fn delete_logical_relationship(
        &self,
        source_id: Uuid,
        relationship_id: Uuid,
        snapshot_id: Uuid,
        expected_version: i64,
        event: &SyncQueueItem,
    ) -> Result<bool, SnapshotStoreError> {
        if event.source_id != source_id {
            return Err(SnapshotStoreError::ReviewConflict(
                "The relationship event belongs to another data source.".into(),
            ));
        }
        let mut tx = self
            .begin_relationship_write(source_id, snapshot_id)
            .await?;
        let id = relationship_id.to_string();
        if relationship_batches::version_in(&mut tx, source_id, &id, true).await?
            != expected_version
        {
            return Err(SnapshotStoreError::ReviewConflict(
                "This relationship changed. Reload it before deleting.".into(),
            ));
        }
        let deleted =
            sqlx::query("DELETE FROM logical_relationships WHERE source_id = ? AND id = ?")
                .bind(source_id.to_string())
                .bind(relationship_id.to_string())
                .execute(&mut *tx)
                .await?
                .rows_affected()
                > 0;
        if deleted {
            Self::enqueue_sync_in(&mut tx, event).await?;
        }
        tx.commit().await?;
        Ok(deleted)
    }

    /// Persists a dismissed inferred relationship candidate.
    ///
    /// # Errors
    ///
    /// Returns an error when serialization or `SQLite` persistence fails.
    pub async fn save_ignored_relationship_inference(
        &self,
        ignored: &IgnoredRelationshipInference,
        snapshot_id: Uuid,
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self
            .begin_relationship_write(ignored.source_id, snapshot_id)
            .await?;
        sqlx::query(
            r"
            INSERT INTO ignored_relationship_inferences (
                source_id, relationship_key, ignored_at, payload_json
            ) VALUES (?, ?, ?, ?)
            ON CONFLICT(source_id, relationship_key) DO UPDATE SET
                ignored_at = excluded.ignored_at,
                payload_json = excluded.payload_json
            ",
        )
        .bind(ignored.source_id.to_string())
        .bind(&ignored.relationship_key)
        .bind(ignored.ignored_at.to_rfc3339())
        .bind(serde_json::to_string(ignored)?)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Restores one dismissed candidate or naming rule for a data source.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` deletion fails.
    pub async fn restore_relationship_inference(
        &self,
        source_id: Uuid,
        relationship_key: &str,
        snapshot_id: Uuid,
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self
            .begin_relationship_write(source_id, snapshot_id)
            .await?;
        let restored = sqlx::query(
            "DELETE FROM ignored_relationship_inferences WHERE source_id = ? AND relationship_key = ?",
        )
        .bind(source_id.to_string())
        .bind(relationship_key)
        .execute(&mut *tx)
        .await?
        .rows_affected() > 0;
        tx.commit().await?;
        Ok(restored)
    }

    /// Lists dismissed inferred relationship candidates for a data source.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or stored JSON decoding fails.
    pub async fn list_ignored_relationship_inferences(
        &self,
        source_id: Uuid,
    ) -> Result<Vec<IgnoredRelationshipInference>, SnapshotStoreError> {
        let rows = sqlx::query(
            "SELECT payload_json FROM ignored_relationship_inferences WHERE source_id = ? ORDER BY ignored_at DESC",
        )
        .bind(source_id.to_string())
        .fetch_all(&self.pool)
        .await?;
        deserialize_payloads(rows)
    }

    /// Creates or updates a business-domain group.
    ///
    /// # Errors
    ///
    /// Returns an error when serialization or `SQLite` persistence fails.
    pub async fn save_domain_group(&self, group: &DomainGroup) -> Result<(), SnapshotStoreError> {
        Self::save_domain_group_in(&mut *self.pool.acquire().await?, group).await
    }

    async fn save_domain_group_in(
        conn: &mut sqlx::SqliteConnection,
        group: &DomainGroup,
    ) -> Result<(), SnapshotStoreError> {
        let result = sqlx::query(
            r"
            INSERT INTO domain_groups (id, source_id, updated_at, payload_json)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                source_id = excluded.source_id,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            WHERE domain_groups.source_id = excluded.source_id
            ",
        )
        .bind(group.id.to_string())
        .bind(group.source_id.to_string())
        .bind(group.updated_at.to_rfc3339())
        .bind(serde_json::to_string(group)?)
        .execute(conn)
        .await?;
        if result.rows_affected() == 0 {
            return Err(SnapshotStoreError::ReviewConflict(
                "The object belongs to another data source.".into(),
            ));
        }
        Ok(())
    }

    /// Lists business-domain groups for one data source.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access fails or a stored payload is invalid.
    pub async fn list_domain_groups(
        &self,
        source_id: Uuid,
    ) -> Result<Vec<DomainGroup>, SnapshotStoreError> {
        let rows = sqlx::query(
            "SELECT payload_json FROM domain_groups WHERE source_id = ? ORDER BY updated_at DESC",
        )
        .bind(source_id.to_string())
        .fetch_all(&self.pool)
        .await?;
        deserialize_payloads(rows)
    }

    /// Creates or updates a saved relationship view.
    ///
    /// # Errors
    ///
    /// Returns an error when serialization or `SQLite` persistence fails.
    pub async fn save_view(&self, view: &SavedView) -> Result<(), SnapshotStoreError> {
        Self::save_view_in(&mut *self.pool.acquire().await?, view).await
    }

    async fn save_view_in(
        conn: &mut sqlx::SqliteConnection,
        view: &SavedView,
    ) -> Result<(), SnapshotStoreError> {
        let result = sqlx::query(
            r"
            INSERT INTO saved_views (id, source_id, updated_at, payload_json)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                source_id = excluded.source_id,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            WHERE saved_views.source_id = excluded.source_id
            ",
        )
        .bind(view.id.to_string())
        .bind(view.source_id.to_string())
        .bind(view.updated_at.to_rfc3339())
        .bind(serde_json::to_string(view)?)
        .execute(conn)
        .await?;
        if result.rows_affected() == 0 {
            return Err(SnapshotStoreError::ReviewConflict(
                "The object belongs to another data source.".into(),
            ));
        }
        Ok(())
    }

    /// Saves a view and its initial layout atomically, or updates its definition.
    /// # Errors
    /// Returns an error on invalid ownership or database access.
    pub async fn save_view_workspace(
        &self,
        view: &SavedView,
        layout: Option<&CanvasLayout>,
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query("INSERT INTO saved_views (id, source_id, updated_at, payload_json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, payload_json = excluded.payload_json WHERE saved_views.source_id = excluded.source_id")
            .bind(view.id.to_string()).bind(view.source_id.to_string()).bind(view.updated_at.to_rfc3339()).bind(serde_json::to_string(view)?).execute(&mut *tx).await?;
        if result.rows_affected() == 0 {
            return Err(sqlx::Error::RowNotFound.into());
        }
        if let Some(layout) = layout {
            if layout.source_id != view.source_id || layout.view_id != Some(view.id) {
                return Err(sqlx::Error::RowNotFound.into());
            }
            sqlx::query("INSERT INTO canvas_layouts (source_id, layout_key, updated_at, payload_json) VALUES (?, ?, ?, ?) ON CONFLICT(source_id, layout_key) DO UPDATE SET updated_at = excluded.updated_at, payload_json = excluded.payload_json")
                .bind(view.source_id.to_string()).bind(view.id.to_string()).bind(layout.updated_at.to_rfc3339()).bind(serde_json::to_string(layout)?).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Deletes only this source's view and its local layout, preserving semantics.
    /// # Errors
    /// Returns an error on database access.
    pub async fn delete_view(
        &self,
        source_id: Uuid,
        view_id: Uuid,
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query("DELETE FROM saved_views WHERE source_id = ? AND id = ?")
            .bind(source_id.to_string())
            .bind(view_id.to_string())
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM canvas_layouts WHERE source_id = ? AND layout_key = ?")
            .bind(source_id.to_string())
            .bind(view_id.to_string())
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(result.rows_affected() > 0)
    }

    /// Lists local layouts, including independent saved-view layouts.
    /// # Errors
    /// Returns an error on invalid stored data or database access.
    pub async fn list_layouts(
        &self,
        source_id: Uuid,
    ) -> Result<Vec<CanvasLayout>, SnapshotStoreError> {
        let rows = sqlx::query("SELECT payload_json FROM canvas_layouts WHERE source_id = ?")
            .bind(source_id.to_string())
            .fetch_all(&self.pool)
            .await?;
        deserialize_payloads(rows)
    }

    /// Lists saved relationship views for one data source.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access fails or a stored payload is invalid.
    pub async fn list_views(&self, source_id: Uuid) -> Result<Vec<SavedView>, SnapshotStoreError> {
        let rows = sqlx::query(
            "SELECT payload_json FROM saved_views WHERE source_id = ? ORDER BY updated_at DESC",
        )
        .bind(source_id.to_string())
        .fetch_all(&self.pool)
        .await?;
        deserialize_payloads(rows)
    }

    /// Creates or updates a persisted canvas layout.
    ///
    /// # Errors
    ///
    /// Returns an error when serialization or `SQLite` persistence fails.
    pub async fn save_layout(&self, layout: &CanvasLayout) -> Result<(), SnapshotStoreError> {
        Self::save_layout_in(&mut *self.pool.acquire().await?, layout).await
    }

    async fn save_layout_in(
        conn: &mut sqlx::SqliteConnection,
        layout: &CanvasLayout,
    ) -> Result<(), SnapshotStoreError> {
        let layout_key = layout
            .view_id
            .map_or_else(|| "default".to_owned(), |id| id.to_string());
        sqlx::query(
            r"
            INSERT INTO canvas_layouts (source_id, layout_key, updated_at, payload_json)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(source_id, layout_key) DO UPDATE SET
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            ",
        )
        .bind(layout.source_id.to_string())
        .bind(layout_key)
        .bind(layout.updated_at.to_rfc3339())
        .bind(serde_json::to_string(layout)?)
        .execute(conn)
        .await?;
        Ok(())
    }

    /// Loads a canvas layout for the default or a saved view.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access fails or a stored payload is invalid.
    pub async fn get_layout(
        &self,
        source_id: Uuid,
        view_id: Option<Uuid>,
    ) -> Result<Option<CanvasLayout>, SnapshotStoreError> {
        let layout_key = view_id.map_or_else(|| "default".to_owned(), |id| id.to_string());
        let row = sqlx::query(
            "SELECT payload_json FROM canvas_layouts WHERE source_id = ? AND layout_key = ?",
        )
        .bind(source_id.to_string())
        .bind(layout_key)
        .fetch_optional(&self.pool)
        .await?;
        row.map(|row| serde_json::from_str(row.get("payload_json")))
            .transpose()
            .map_err(Into::into)
    }

    /// Stores a snapshot unless the current model already has the same fingerprint.
    ///
    /// Returns `true` for an inserted row. A return to an older structure is a new capture.
    ///
    /// # Errors
    ///
    /// Returns an error when serialization or `SQLite` persistence fails.
    pub async fn save_snapshot(
        &self,
        snapshot: &DatabaseSnapshot,
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.pool.begin().await?;
        let stored = Self::save_snapshot_in(&mut tx, snapshot).await?;
        knowledge::states_in(&mut tx, snapshot.source_id).await?;
        tx.commit().await?;
        Ok(stored)
    }

    async fn save_snapshot_in(
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        snapshot: &DatabaseSnapshot,
    ) -> Result<bool, SnapshotStoreError> {
        let current_fingerprint = sqlx::query_scalar::<_, String>(
            "SELECT fingerprint FROM schema_snapshots WHERE source_id=? ORDER BY captured_at DESC LIMIT 1",
        ).bind(snapshot.source_id.to_string()).fetch_optional(&mut **tx).await?;
        if current_fingerprint.as_ref() == Some(&snapshot.fingerprint) {
            return Ok(false);
        }
        let result = sqlx::query("INSERT OR IGNORE INTO schema_snapshots (id,source_id,captured_at,fingerprint,payload_json) VALUES (?,?,?,?,?)")
            .bind(snapshot.id.to_string()).bind(snapshot.source_id.to_string())
            .bind(snapshot.captured_at.to_rfc3339()).bind(&snapshot.fingerprint)
            .bind(serde_json::to_string(snapshot)?).execute(&mut **tx).await?;
        let inserted = result.rows_affected() == 1;
        if inserted {
            ontology::record_impacts(tx, snapshot).await?;
        }
        Ok(inserted)
    }

    /// Loads a snapshot by identifier.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access fails or a stored payload is invalid.
    pub async fn get_snapshot(
        &self,
        id: Uuid,
    ) -> Result<Option<DatabaseSnapshot>, SnapshotStoreError> {
        let row = sqlx::query("SELECT payload_json FROM schema_snapshots WHERE id = ?")
            .bind(id.to_string())
            .fetch_optional(&self.pool)
            .await?;
        row.map(|row| serde_json::from_str(row.get("payload_json")))
            .transpose()
            .map_err(SnapshotStoreError::from)
    }

    /// Lists snapshot summaries for one source, newest first.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access fails or a stored payload is invalid.
    pub async fn list_snapshots(
        &self,
        source_id: Uuid,
    ) -> Result<Vec<SnapshotSummary>, SnapshotStoreError> {
        let rows = sqlx::query(
            r"
            SELECT payload_json
            FROM schema_snapshots
            WHERE source_id = ?
            ORDER BY captured_at DESC
            ",
        )
        .bind(source_id.to_string())
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                let snapshot: DatabaseSnapshot = serde_json::from_str(row.get("payload_json"))?;
                Ok(SnapshotSummary::from(&snapshot))
            })
            .collect()
    }

    /// Loads at most two snapshot IDs, newest first, without reading model payloads.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails or a stored identifier is invalid.
    pub async fn list_recent_snapshot_ids(
        &self,
        source_id: Uuid,
    ) -> Result<Vec<Uuid>, SnapshotStoreError> {
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM schema_snapshots WHERE source_id = ? ORDER BY captured_at DESC LIMIT 2",
        )
        .bind(source_id.to_string())
        .fetch_all(&self.pool)
        .await?;
        ids.iter()
            .map(|id| Uuid::parse_str(id).map_err(SnapshotStoreError::from))
            .collect()
    }

    /// Loads every immutable snapshot for one source in capture order.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or stored JSON decoding fails.
    pub async fn list_snapshot_models(
        &self,
        source_id: Uuid,
    ) -> Result<Vec<DatabaseSnapshot>, SnapshotStoreError> {
        let rows = sqlx::query(
            "SELECT payload_json FROM schema_snapshots WHERE source_id = ? ORDER BY captured_at",
        )
        .bind(source_id.to_string())
        .fetch_all(&self.pool)
        .await?;
        deserialize_payloads(rows)
    }

    /// Removes snapshots outside a count or date boundary while optionally
    /// preserving both sides of high-risk change sets.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` reads, decoding, or transactional deletion fails.
    pub async fn prune_snapshots(
        &self,
        source_id: Uuid,
        retain_count: Option<usize>,
        captured_after: Option<&str>,
        preserve_high_risk: bool,
    ) -> Result<u64, SnapshotStoreError> {
        let mut tx = self.pool.begin().await?;
        let removed = Self::prune_snapshots_in(
            &mut tx,
            source_id,
            retain_count,
            captured_after,
            preserve_high_risk,
        )
        .await?;
        tx.commit().await?;
        Ok(removed)
    }

    async fn prune_snapshots_in(
        transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        source_id: Uuid,
        retain_count: Option<usize>,
        captured_after: Option<&str>,
        preserve_high_risk: bool,
    ) -> Result<u64, SnapshotStoreError> {
        let rows = sqlx::query(
            "SELECT id, captured_at FROM schema_snapshots WHERE source_id = ? ORDER BY captured_at DESC",
        )
        .bind(source_id.to_string())
        .fetch_all(&mut **transaction)
        .await?;
        let mut retained: BTreeSet<String> = rows
            .iter()
            .enumerate()
            .filter(|(index, row)| {
                retain_count.is_some_and(|count| *index < count)
                    || captured_after.is_some_and(|cutoff| {
                        row.get::<String, _>("captured_at").as_str() >= cutoff
                    })
                    || *index == 0
            })
            .map(|(_, row)| row.get("id"))
            .collect();
        let review_snapshot: Option<String> = sqlx::query_scalar("SELECT json_extract(payload_json,'$.snapshot') FROM change_review_baselines WHERE source_id=?")
            .bind(source_id.to_string()).fetch_optional(&mut **transaction).await?;
        retained.extend(review_snapshot);
        let knowledge_snapshots: Vec<String> = sqlx::query_scalar("SELECT json_extract(payload_json,'$.snapshotId') FROM annotation_confirmations WHERE source_id=?")
            .bind(source_id.to_string()).fetch_all(&mut **transaction).await?;
        retained.extend(knowledge_snapshots);
        if preserve_high_risk {
            let changes = sqlx::query(
                "SELECT c.before_snapshot_id, c.after_snapshot_id, c.payload_json FROM schema_change_sets c JOIN schema_snapshots s ON s.id = c.after_snapshot_id WHERE s.source_id = ?",
            )
            .bind(source_id.to_string())
            .fetch_all(&mut **transaction)
            .await?;
            for row in changes {
                let change: SchemaChangeSet = serde_json::from_str(row.get("payload_json"))?;
                if change.risk_summary.high > 0 {
                    retained.insert(row.get("before_snapshot_id"));
                    retained.insert(row.get("after_snapshot_id"));
                }
            }
        }
        let removed: Vec<String> = rows
            .into_iter()
            .map(|row| row.get("id"))
            .filter(|id| !retained.contains(id))
            .collect();
        for snapshot_id in &removed {
            sqlx::query(
                "DELETE FROM change_provenance WHERE change_set_id IN (SELECT id FROM schema_change_sets WHERE before_snapshot_id = ? OR after_snapshot_id = ?)",
            )
            .bind(snapshot_id)
            .bind(snapshot_id)
            .execute(&mut **transaction)
            .await?;
            sqlx::query(
                "DELETE FROM schema_change_sets WHERE before_snapshot_id = ? OR after_snapshot_id = ?",
            )
            .bind(snapshot_id)
            .bind(snapshot_id)
            .execute(&mut **transaction)
            .await?;
            sqlx::query("DELETE FROM schema_snapshots WHERE id = ?")
                .bind(snapshot_id)
                .execute(&mut **transaction)
                .await?;
        }
        knowledge::states_in(transaction, source_id).await?;
        Ok(removed.len() as u64)
    }

    /// Loads the newest snapshot for one source.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access fails or a stored payload is invalid.
    pub async fn latest_snapshot(
        &self,
        source_id: Uuid,
    ) -> Result<Option<DatabaseSnapshot>, SnapshotStoreError> {
        let row = sqlx::query(
            r"
            SELECT payload_json
            FROM schema_snapshots
            WHERE source_id = ?
            ORDER BY captured_at DESC
            LIMIT 1
            ",
        )
        .bind(source_id.to_string())
        .fetch_optional(&self.pool)
        .await?;
        row.map(|row| serde_json::from_str(row.get("payload_json")))
            .transpose()
            .map_err(SnapshotStoreError::from)
    }

    /// Persists a deterministic snapshot comparison result.
    ///
    /// # Errors
    ///
    /// Returns an error when serialization or `SQLite` persistence fails.
    pub async fn save_change_set(
        &self,
        change_set: &SchemaChangeSet,
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin().await?;
        Self::save_change_set_in(&mut tx, change_set).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn save_change_set_in(
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        change_set: &SchemaChangeSet,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query(
            r"
            INSERT OR REPLACE INTO schema_change_sets (
                id, before_snapshot_id, after_snapshot_id, created_at, payload_json
            ) VALUES (?, ?, ?, ?, ?)
            ",
        )
        .bind(change_set.id.to_string())
        .bind(change_set.before_snapshot_id.to_string())
        .bind(change_set.after_snapshot_id.to_string())
        .bind(change_set.created_at.to_rfc3339())
        .bind(serde_json::to_string(change_set)?)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    /// Loads all change sets for an `after_snapshot_id`.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access fails or a stored payload is invalid.
    pub async fn change_sets_for_snapshot(
        &self,
        after_snapshot_id: Uuid,
    ) -> Result<Vec<SchemaChangeSet>, SnapshotStoreError> {
        let rows = sqlx::query(
            r"
            SELECT payload_json
            FROM schema_change_sets
            WHERE after_snapshot_id = ?
            ORDER BY created_at DESC
            ",
        )
        .bind(after_snapshot_id.to_string())
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| serde_json::from_str(row.get("payload_json")).map_err(Into::into))
            .collect()
    }

    /// Loads a single change set only when both its `before` and `after` snapshots
    /// belong to `source_id`.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access fails or the stored payload is invalid.
    pub async fn get_change_set_for_source(
        &self,
        source_id: Uuid,
        change_set_id: Uuid,
    ) -> Result<Option<SchemaChangeSet>, SnapshotStoreError> {
        let source_id = source_id.to_string();
        let row = sqlx::query(
            r"
            SELECT c.payload_json
            FROM schema_change_sets c
            JOIN schema_snapshots b ON b.id = c.before_snapshot_id
            JOIN schema_snapshots a ON a.id = c.after_snapshot_id
            WHERE c.id = ? AND a.source_id = ? AND b.source_id = ?
            LIMIT 1
            ",
        )
        .bind(change_set_id.to_string())
        .bind(&source_id)
        .bind(&source_id)
        .fetch_optional(&self.pool)
        .await?;
        row.map(|row| serde_json::from_str(row.get("payload_json")))
            .transpose()
            .map_err(Into::into)
    }

    /// Loads the most recent change set for `source_id`, preferring one whose
    /// `after_snapshot_id` matches `preferred_after_snapshot_id` when available.
    /// Both `before` and `after` snapshots must belong to `source_id`.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access fails or the stored payload is invalid.
    pub async fn latest_change_set_for_source(
        &self,
        source_id: Uuid,
        preferred_after_snapshot_id: Option<Uuid>,
    ) -> Result<Option<SchemaChangeSet>, SnapshotStoreError> {
        let source_id = source_id.to_string();
        if let Some(after_snapshot_id) = preferred_after_snapshot_id {
            let preferred = sqlx::query(
                r"
                SELECT c.payload_json
                FROM schema_change_sets c
                JOIN schema_snapshots b ON b.id = c.before_snapshot_id
                JOIN schema_snapshots a ON a.id = c.after_snapshot_id
                WHERE a.source_id = ? AND b.source_id = ? AND c.after_snapshot_id = ?
                ORDER BY c.created_at DESC, c.id DESC
                LIMIT 1
                ",
            )
            .bind(&source_id)
            .bind(&source_id)
            .bind(after_snapshot_id.to_string())
            .fetch_optional(&self.pool)
            .await?;
            if let Some(row) = preferred {
                return serde_json::from_str(row.get("payload_json"))
                    .map(Some)
                    .map_err(Into::into);
            }
        }
        let row = sqlx::query(
            r"
            SELECT c.payload_json
            FROM schema_change_sets c
            JOIN schema_snapshots b ON b.id = c.before_snapshot_id
            JOIN schema_snapshots a ON a.id = c.after_snapshot_id
            WHERE a.source_id = ? AND b.source_id = ?
            ORDER BY c.created_at DESC, c.id DESC
            LIMIT 1
            ",
        )
        .bind(&source_id)
        .bind(&source_id)
        .fetch_optional(&self.pool)
        .await?;
        row.map(|row| serde_json::from_str(row.get("payload_json")))
            .transpose()
            .map_err(Into::into)
    }

    /// Adds a metadata-only event to the durable local synchronization queue.
    ///
    /// # Errors
    ///
    /// Returns an error when serialization or `SQLite` persistence fails.
    pub async fn enqueue_sync(&self, item: &SyncQueueItem) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin().await?;
        Self::enqueue_sync_in(&mut tx, item).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn enqueue_sync_in(
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        item: &SyncQueueItem,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query(
            r"
            INSERT OR IGNORE INTO sync_queue (
                id, source_id, event_kind, idempotency_key, payload_json,
                base_version, attempts, state, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ",
        )
        .bind(item.id.to_string())
        .bind(item.source_id.to_string())
        .bind(&item.event_kind)
        .bind(&item.idempotency_key)
        .bind(serde_json::to_string(&item.payload)?)
        .bind(item.base_version)
        .bind(item.attempts)
        .bind(&item.state)
        .bind(&item.created_at)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    /// Lists pending and conflicted sync events in creation order.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or stored JSON decoding fails.
    pub async fn pending_sync(&self) -> Result<Vec<SyncQueueItem>, SnapshotStoreError> {
        let rows = sqlx::query(
            "SELECT id, source_id, event_kind, idempotency_key, payload_json, base_version, attempts, state, created_at FROM pending_cloud_sync ORDER BY created_at",
        )
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok(SyncQueueItem {
                    id: Uuid::parse_str(row.get("id"))?,
                    source_id: Uuid::parse_str(row.get("source_id"))?,
                    event_kind: row.get("event_kind"),
                    idempotency_key: row.get("idempotency_key"),
                    payload: serde_json::from_str(row.get("payload_json"))?,
                    base_version: row.get("base_version"),
                    attempts: row.get("attempts"),
                    state: row.get("state"),
                    created_at: row.get("created_at"),
                })
            })
            .collect()
    }

    /// Marks an event as uploaded or conflicted while retaining its audit trail.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` persistence fails.
    pub async fn update_sync_state(&self, id: Uuid, state: &str) -> Result<(), SnapshotStoreError> {
        sqlx::query("UPDATE sync_queue SET state = ?, attempts = attempts + 1 WHERE id = ?")
            .bind(state)
            .bind(id.to_string())
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Atomically acknowledges one frozen Cloud upload batch and advances its source version.
    /// Events created after the batch was captured remain pending.
    ///
    /// # Errors
    ///
    /// Returns an error when local settings, queue state, or serialization cannot be committed.
    pub async fn complete_cloud_sync(
        &self,
        source_id: Uuid,
        event_ids: &[Uuid],
        base_version: i64,
        completed_at: &str,
    ) -> Result<usize, SnapshotStoreError> {
        self.commit_cloud_sync(source_id, event_ids, base_version, completed_at, None)
            .await
            .map(|result| result.uploaded_events)
    }

    /// Commits only the reviewed batch. Remote changes and acknowledgements
    /// must either both be visible or both roll back.
    ///
    /// # Errors
    /// Returns an error if the target has changed or any local write fails.
    pub async fn commit_cloud_sync(
        &self,
        source_id: Uuid,
        event_ids: &[Uuid],
        base_version: i64,
        completed_at: &str,
        commit: Option<cloud::CloudCommit<'_>>,
    ) -> Result<cloud::CloudCommitReceipt, SnapshotStoreError> {
        let mut transaction = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let row = sqlx::query("SELECT payload_json FROM data_source_settings WHERE source_id = ?")
            .bind(source_id.to_string())
            .fetch_optional(&mut *transaction)
            .await?;
        let mut settings = row
            .map(|row| serde_json::from_str::<DataSourceSettings>(row.get("payload_json")))
            .transpose()?
            .unwrap_or_else(|| DataSourceSettings::defaults_for(source_id));
        let skipped_change_set = if let Some(commit) = commit {
            commit
                .apply(&mut transaction, source_id, &settings.cloud)
                .await?
        } else {
            false
        };
        settings.cloud.base_version = base_version;
        settings.cloud.last_success_at = Some(completed_at.to_owned());
        settings.cloud.credential_configured = true;
        sqlx::query(
            "INSERT INTO data_source_settings (source_id, schema_version, payload_json) VALUES (?, ?, ?) \
             ON CONFLICT(source_id) DO UPDATE SET schema_version = excluded.schema_version, payload_json = excluded.payload_json",
        )
        .bind(source_id.to_string())
        .bind(i64::from(settings.schema_version))
        .bind(serde_json::to_string(&settings)?)
        .execute(&mut *transaction)
        .await?;
        let mut updated = 0;
        for id in event_ids {
            let result = sqlx::query(
                "UPDATE sync_queue SET state = 'uploaded', attempts = attempts + 1 \
                 WHERE id = ? AND source_id = ? AND state IN ('pending', 'conflict')",
            )
            .bind(id.to_string())
            .bind(source_id.to_string())
            .execute(&mut *transaction)
            .await?;
            updated += usize::try_from(result.rows_affected()).unwrap_or(usize::MAX);
        }
        transaction.commit().await?;
        Ok(cloud::CloudCommitReceipt {
            uploaded_events: updated,
            skipped_change_set,
        })
    }

    /// Imports a fully validated portable model as one atomic `SQLite` transaction.
    ///
    /// # Errors
    ///
    /// Returns an error without committing any record when serialization, references,
    /// or persistence fail.
    #[allow(clippy::too_many_lines)]
    pub async fn import_portable_model(
        &self,
        bundle: &PortableModelBackup,
    ) -> Result<(), SnapshotStoreError> {
        let source = bundle.source_id.to_string();
        let mut transaction = self.pool.begin().await?;
        import_safety::validate(&mut transaction, bundle).await?;
        let local_profile: Option<String> =
            sqlx::query_scalar("SELECT payload_json FROM data_sources WHERE id = ?")
                .bind(&source)
                .fetch_optional(&mut *transaction)
                .await?;
        let local_settings: Option<String> =
            sqlx::query_scalar("SELECT payload_json FROM data_source_settings WHERE source_id = ?")
                .bind(&source)
                .fetch_optional(&mut *transaction)
                .await?;
        if let Some(profile) = &bundle.source_profile {
            // Model restore never retargets credentials belonging to this local ID.
            // A previously unknown source starts as an offline, unbound model.
            let mut profile = if let Some(local) = local_profile {
                serde_json::from_str::<DataSourceProfile>(&local)?
            } else {
                let mut offline = profile.clone();
                offline.host.clear();
                offline.port = 0;
                offline.username.clear();
                offline.security = schema_model::ConnectionSecurity::default();
                offline.connection_sync = None;
                offline
            };
            profile.sqlite = None;
            sqlx::query(
                "INSERT INTO data_sources (id, display_name, updated_at, payload_json) VALUES (?, ?, ?, ?) \
                 ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name, updated_at = excluded.updated_at, payload_json = excluded.payload_json",
            )
            .bind(profile.id.to_string())
            .bind(&profile.display_name)
            .bind(profile.updated_at.to_rfc3339())
            .bind(serde_json::to_string(&profile)?)
            .execute(&mut *transaction)
            .await?;
        }
        let mut settings = bundle.source_settings.clone();
        let local = local_settings
            .map(|json| serde_json::from_str::<DataSourceSettings>(&json))
            .transpose()?
            .unwrap_or_else(|| DataSourceSettings::defaults_for(bundle.source_id));
        settings.preserve_local_bindings(&local);
        sqlx::query(
            "INSERT INTO data_source_settings (source_id, schema_version, payload_json) VALUES (?, ?, ?) \
             ON CONFLICT(source_id) DO UPDATE SET schema_version = excluded.schema_version, payload_json = excluded.payload_json",
        )
        .bind(&source)
        .bind(i64::from(settings.schema_version))
        .bind(serde_json::to_string(&settings)?)
        .execute(&mut *transaction)
        .await?;
        for snapshot in &bundle.snapshots {
            sqlx::query(
                "INSERT OR IGNORE INTO schema_snapshots (id, source_id, captured_at, fingerprint, payload_json) VALUES (?, ?, ?, ?, ?)",
            )
            .bind(snapshot.id.to_string())
            .bind(snapshot.source_id.to_string())
            .bind(snapshot.captured_at.to_rfc3339())
            .bind(&snapshot.fingerprint)
            .bind(serde_json::to_string(snapshot)?)
            .execute(&mut *transaction)
            .await?;
        }
        for change_set in &bundle.change_sets {
            sqlx::query(
                "INSERT OR REPLACE INTO schema_change_sets (id, before_snapshot_id, after_snapshot_id, created_at, payload_json) VALUES (?, ?, ?, ?, ?)",
            )
            .bind(change_set.id.to_string())
            .bind(change_set.before_snapshot_id.to_string())
            .bind(change_set.after_snapshot_id.to_string())
            .bind(change_set.created_at.to_rfc3339())
            .bind(serde_json::to_string(change_set)?)
            .execute(&mut *transaction)
            .await?;
        }
        for annotation in &bundle.annotations {
            sqlx::query(
                "INSERT INTO object_annotations (source_id, object_key, updated_at, payload_json) VALUES (?, ?, ?, ?) \
                 ON CONFLICT(source_id, object_key) DO UPDATE SET updated_at = excluded.updated_at, payload_json = excluded.payload_json",
            )
            .bind(annotation.source_id.to_string())
            .bind(serde_json::to_string(&annotation.object_key)?)
            .bind(annotation.updated_at.to_rfc3339())
            .bind(serde_json::to_string(annotation)?)
            .execute(&mut *transaction)
            .await?;
        }
        for group in &bundle.domain_groups {
            sqlx::query(
                "INSERT INTO domain_groups (id, source_id, updated_at, payload_json) VALUES (?, ?, ?, ?) \
                 ON CONFLICT(id) DO UPDATE SET source_id = excluded.source_id, updated_at = excluded.updated_at, payload_json = excluded.payload_json",
            )
            .bind(group.id.to_string())
            .bind(group.source_id.to_string())
            .bind(group.updated_at.to_rfc3339())
            .bind(serde_json::to_string(group)?)
            .execute(&mut *transaction)
            .await?;
        }
        for view in &bundle.saved_views {
            sqlx::query(
                "INSERT INTO saved_views (id, source_id, updated_at, payload_json) VALUES (?, ?, ?, ?) \
                 ON CONFLICT(id) DO UPDATE SET source_id = excluded.source_id, updated_at = excluded.updated_at, payload_json = excluded.payload_json",
            )
            .bind(view.id.to_string())
            .bind(view.source_id.to_string())
            .bind(view.updated_at.to_rfc3339())
            .bind(serde_json::to_string(view)?)
            .execute(&mut *transaction)
            .await?;
        }
        for layout in &bundle.layouts {
            let layout_key = layout
                .view_id
                .map_or_else(|| "default".to_owned(), |id| id.to_string());
            sqlx::query(
                "INSERT INTO canvas_layouts (source_id, layout_key, updated_at, payload_json) VALUES (?, ?, ?, ?) \
                 ON CONFLICT(source_id, layout_key) DO UPDATE SET updated_at = excluded.updated_at, payload_json = excluded.payload_json",
            )
            .bind(layout.source_id.to_string())
            .bind(layout_key)
            .bind(layout.updated_at.to_rfc3339())
            .bind(serde_json::to_string(layout)?)
            .execute(&mut *transaction)
            .await?;
        }
        for provenance in &bundle.provenance {
            sqlx::query(
                "INSERT OR REPLACE INTO change_provenance (change_set_id, recorded_at, payload_json) VALUES (?, ?, ?)",
            )
            .bind(provenance.change_set_id.to_string())
            .bind(provenance.recorded_at.to_rfc3339())
            .bind(serde_json::to_string(provenance)?)
            .execute(&mut *transaction)
            .await?;
        }
        sqlx::query("DELETE FROM code_lineage WHERE source_id = ?")
            .bind(&source)
            .execute(&mut *transaction)
            .await?;
        for link in &bundle.lineage {
            sqlx::query(
                "INSERT INTO code_lineage (source_id, object_key, file_path, payload_json) VALUES (?, ?, ?, ?)",
            )
            .bind(&source)
            .bind(serde_json::to_string(&link.object_key)?)
            .bind(&link.file_path)
            .bind(serde_json::to_string(link)?)
            .execute(&mut *transaction)
            .await?;
        }
        for relationship in &bundle.logical_relationships {
            sqlx::query(
                "INSERT INTO logical_relationships (id, source_id, relationship_key, status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?) \
                 ON CONFLICT(id) DO UPDATE SET source_id = excluded.source_id, relationship_key = excluded.relationship_key, status = excluded.status, updated_at = excluded.updated_at, payload_json = excluded.payload_json",
            )
            .bind(relationship.id.to_string())
            .bind(relationship.source_id.to_string())
            .bind(relationship.relationship_key())
            .bind(format!("{:?}", relationship.status).to_lowercase())
            .bind(relationship.updated_at.to_rfc3339())
            .bind(serde_json::to_string(relationship)?)
            .execute(&mut *transaction)
            .await?;
        }
        for ignored in &bundle.ignored_relationship_inferences {
            sqlx::query(
                "INSERT INTO ignored_relationship_inferences (source_id, relationship_key, ignored_at, payload_json) VALUES (?, ?, ?, ?) \
                 ON CONFLICT(source_id, relationship_key) DO UPDATE SET ignored_at = excluded.ignored_at, payload_json = excluded.payload_json",
            )
            .bind(ignored.source_id.to_string())
            .bind(&ignored.relationship_key)
            .bind(ignored.ignored_at.to_rfc3339())
            .bind(serde_json::to_string(ignored)?)
            .execute(&mut *transaction)
            .await?;
        }
        knowledge::states_in(&mut transaction, bundle.source_id).await?;
        transaction.commit().await?;
        Ok(())
    }

    /// Associates Git and migration evidence with a structural change set.
    ///
    /// # Errors
    ///
    /// Returns an error when serialization or `SQLite` persistence fails.
    pub async fn save_change_provenance(
        &self,
        provenance: &ChangeProvenance,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query(
            "INSERT OR REPLACE INTO change_provenance (change_set_id, recorded_at, payload_json) VALUES (?, ?, ?)",
        )
        .bind(provenance.change_set_id.to_string())
        .bind(provenance.recorded_at.to_rfc3339())
        .bind(serde_json::to_string(provenance)?)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Loads Git and migration evidence for a change set.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or JSON decoding fails.
    pub async fn get_change_provenance(
        &self,
        change_set_id: Uuid,
    ) -> Result<Option<ChangeProvenance>, SnapshotStoreError> {
        let row = sqlx::query("SELECT payload_json FROM change_provenance WHERE change_set_id = ?")
            .bind(change_set_id.to_string())
            .fetch_optional(&self.pool)
            .await?;
        row.map(|row| serde_json::from_str(row.get("payload_json")))
            .transpose()
            .map_err(Into::into)
    }

    /// Lists Git and migration evidence associated with snapshots from one source.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or JSON decoding fails.
    pub async fn list_change_provenance(
        &self,
        source_id: Uuid,
    ) -> Result<Vec<ChangeProvenance>, SnapshotStoreError> {
        let rows = sqlx::query(
            r"
            SELECT provenance.payload_json
            FROM change_provenance provenance
            JOIN schema_change_sets changes
              ON changes.id = provenance.change_set_id
            JOIN schema_snapshots snapshot
              ON snapshot.id = changes.after_snapshot_id
            WHERE snapshot.source_id = ?
            ORDER BY provenance.recorded_at, provenance.change_set_id
            ",
        )
        .bind(source_id.to_string())
        .fetch_all(&self.pool)
        .await?;
        deserialize_payloads(rows)
    }

    /// Replaces code/ORM lineage links for one data source.
    ///
    /// # Errors
    ///
    /// Returns an error when serialization or `SQLite` persistence fails.
    pub async fn replace_lineage(
        &self,
        source_id: Uuid,
        links: &[CodeLineageLink],
    ) -> Result<(), SnapshotStoreError> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query("DELETE FROM code_lineage WHERE source_id = ?")
            .bind(source_id.to_string())
            .execute(&mut *transaction)
            .await?;
        for link in links {
            sqlx::query("INSERT INTO code_lineage (source_id, object_key, file_path, payload_json) VALUES (?, ?, ?, ?)")
                .bind(source_id.to_string())
                .bind(serde_json::to_string(&link.object_key)?)
                .bind(&link.file_path)
                .bind(serde_json::to_string(link)?)
                .execute(&mut *transaction)
                .await?;
        }
        transaction.commit().await?;
        Ok(())
    }

    /// Lists persisted code/ORM lineage links.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` access or JSON decoding fails.
    pub async fn list_lineage(
        &self,
        source_id: Uuid,
    ) -> Result<Vec<CodeLineageLink>, SnapshotStoreError> {
        let rows = sqlx::query("SELECT payload_json FROM code_lineage WHERE source_id = ? ORDER BY file_path, object_key")
            .bind(source_id.to_string())
            .fetch_all(&self.pool)
            .await?;
        deserialize_payloads(rows)
    }

    /// Saves a local query-history entry and retains at most 100 entries per source.
    ///
    /// # Errors
    /// Returns an error when the local `SQLite` operation fails.
    pub async fn save_query_history(
        &self,
        entry: &QueryHistoryEntry,
    ) -> Result<(), SnapshotStoreError> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query(
            r"
            INSERT INTO query_history (
                id, source_id, executed_at, sql_text, duration_ms, row_count, status, error_kind
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ",
        )
        .bind(entry.id.to_string())
        .bind(entry.source_id.to_string())
        .bind(&entry.executed_at)
        .bind(&entry.sql_text)
        .bind(i64::try_from(entry.duration_ms).unwrap_or(i64::MAX))
        .bind(i64::try_from(entry.row_count).unwrap_or(i64::MAX))
        .bind(&entry.status)
        .bind(&entry.error_kind)
        .execute(&mut *transaction)
        .await?;
        sqlx::query(
            r"
            DELETE FROM query_history
            WHERE source_id = ? AND id NOT IN (
                SELECT id FROM query_history
                WHERE source_id = ?
                ORDER BY executed_at DESC
                LIMIT 100
            )
            ",
        )
        .bind(entry.source_id.to_string())
        .bind(entry.source_id.to_string())
        .execute(&mut *transaction)
        .await?;
        transaction.commit().await?;
        Ok(())
    }

    /// Lists local query history newest-first.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails or an identifier is invalid.
    pub async fn list_query_history(
        &self,
        source_id: Uuid,
        limit: u32,
    ) -> Result<Vec<QueryHistoryEntry>, SnapshotStoreError> {
        let rows = sqlx::query(
            r"
            SELECT id, source_id, executed_at, sql_text, duration_ms, row_count, status, error_kind
            FROM query_history
            WHERE source_id = ?
            ORDER BY executed_at DESC
            LIMIT ?
            ",
        )
        .bind(source_id.to_string())
        .bind(i64::from(limit.clamp(1, 100)))
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok(QueryHistoryEntry {
                    id: Uuid::parse_str(row.get::<String, _>("id").as_str())?,
                    source_id: Uuid::parse_str(row.get::<String, _>("source_id").as_str())?,
                    executed_at: row.get("executed_at"),
                    sql_text: row.get("sql_text"),
                    duration_ms: u64::try_from(row.get::<i64, _>("duration_ms")).unwrap_or(0),
                    row_count: usize::try_from(row.get::<i64, _>("row_count")).unwrap_or(0),
                    status: row.get("status"),
                    error_kind: row.get("error_kind"),
                })
            })
            .collect()
    }

    /// Deletes one local query-history entry belonging to the source.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails.
    pub async fn delete_query_history(
        &self,
        source_id: Uuid,
        history_id: Uuid,
    ) -> Result<bool, SnapshotStoreError> {
        let result = sqlx::query("DELETE FROM query_history WHERE id = ? AND source_id = ?")
            .bind(history_id.to_string())
            .bind(source_id.to_string())
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected() > 0)
    }

    /// Clears all local query history for one source.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails.
    pub async fn clear_query_history(&self, source_id: Uuid) -> Result<u64, SnapshotStoreError> {
        let result = sqlx::query("DELETE FROM query_history WHERE source_id = ?")
            .bind(source_id.to_string())
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected())
    }

    /// Saves a purely local write-audit record and retains at most 500 entries per source.
    ///
    /// # Errors
    /// Returns an error when the local `SQLite` operation fails.
    pub async fn save_write_audit_log(
        &self,
        entry: &WriteAuditLogEntry,
    ) -> Result<(), SnapshotStoreError> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query(
            r"
            INSERT INTO write_audit_log (
                id,
                source_id,
                executed_at,
                operation_kind,
                risk_level,
                summary,
                statement_preview,
                rows_affected,
                duration_ms,
                status,
                error_message
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ",
        )
        .bind(entry.id.to_string())
        .bind(entry.source_id.to_string())
        .bind(&entry.executed_at)
        .bind(entry.operation_kind.as_str())
        .bind(entry.risk_level.as_str())
        .bind(&entry.summary)
        .bind(&entry.statement_preview)
        .bind(
            entry
                .rows_affected
                .map(|count| i64::try_from(count).unwrap_or(i64::MAX)),
        )
        .bind(i64::try_from(entry.duration_ms).unwrap_or(i64::MAX))
        .bind(entry.status.as_str())
        .bind(&entry.error_message)
        .execute(&mut *transaction)
        .await?;
        sqlx::query(
            r"
            DELETE FROM write_audit_log
            WHERE source_id = ? AND id NOT IN (
                SELECT id FROM write_audit_log
                WHERE source_id = ?
                ORDER BY executed_at DESC, rowid DESC
                LIMIT ?
            )
            ",
        )
        .bind(entry.source_id.to_string())
        .bind(entry.source_id.to_string())
        .bind(WRITE_AUDIT_LOG_RETENTION_LIMIT)
        .execute(&mut *transaction)
        .await?;
        transaction.commit().await?;
        Ok(())
    }

    /// Lists local write-audit records newest-first for a single data source.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails or a stored value is invalid.
    pub async fn list_write_audit_log(
        &self,
        source_id: Uuid,
        limit: u32,
    ) -> Result<Vec<WriteAuditLogEntry>, SnapshotStoreError> {
        let clamped_limit = i64::from(limit.clamp(1, 500));
        let rows = sqlx::query(
            r"
            SELECT
                id,
                source_id,
                executed_at,
                operation_kind,
                risk_level,
                summary,
                statement_preview,
                rows_affected,
                duration_ms,
                status,
                error_message
            FROM write_audit_log
            WHERE source_id = ?
            ORDER BY executed_at DESC, rowid DESC
            LIMIT ?
            ",
        )
        .bind(source_id.to_string())
        .bind(clamped_limit)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                let operation_kind: WriteAuditOperationKind = serde_json::from_value(
                    serde_json::Value::String(row.get::<String, _>("operation_kind")),
                )?;
                let risk_level: WriteAuditRiskLevel = serde_json::from_value(
                    serde_json::Value::String(row.get::<String, _>("risk_level")),
                )?;
                let status: WriteAuditStatus = serde_json::from_value(serde_json::Value::String(
                    row.get::<String, _>("status"),
                ))?;
                Ok(WriteAuditLogEntry {
                    id: Uuid::parse_str(row.get::<String, _>("id").as_str())?,
                    source_id: Uuid::parse_str(row.get::<String, _>("source_id").as_str())?,
                    executed_at: row.get("executed_at"),
                    operation_kind,
                    risk_level,
                    summary: row.get("summary"),
                    statement_preview: row.get("statement_preview"),
                    rows_affected: row
                        .get::<Option<i64>, _>("rows_affected")
                        .map(|count| u64::try_from(count).unwrap_or(0)),
                    duration_ms: u64::try_from(row.get::<i64, _>("duration_ms")).unwrap_or(0),
                    status,
                    error_message: row.get("error_message"),
                })
            })
            .collect()
    }

    /// Clears all local write-audit records for one data source.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails.
    pub async fn clear_write_audit_log(&self, source_id: Uuid) -> Result<u64, SnapshotStoreError> {
        let result = sqlx::query("DELETE FROM write_audit_log WHERE source_id = ?")
            .bind(source_id.to_string())
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected())
    }

    async fn initialize(&self) -> Result<(), SnapshotStoreError> {
        let version = sqlx::query_scalar::<_, i64>("PRAGMA user_version")
            .fetch_one(&self.pool)
            .await?;
        if version > LOCAL_SCHEMA_VERSION {
            return Err(SnapshotStoreError::UnsupportedSchema(version));
        }
        // Legacy v1..v4 snapshot-table rebuild requires PRAGMA foreign_keys = OFF outside a transaction.
        if version > 0 && version < 5 {
            let has_snapshots: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_snapshots')",
            )
            .fetch_one(&self.pool)
            .await?;
            if has_snapshots {
                self.migrate_snapshot_history().await?;
            }
        }
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        Self::initialize_in(&mut tx).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn initialize_in(
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    ) -> Result<(), SnapshotStoreError> {
        Self::initialize_settings_tables_in(tx).await?;
        sqlx::query(
            r"
            CREATE TABLE IF NOT EXISTS data_sources (
                id TEXT PRIMARY KEY NOT NULL,
                display_name TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                payload_json TEXT NOT NULL
            )
            ",
        )
        .execute(&mut **tx)
        .await?;
        sqlx::query(
            r"
            CREATE TABLE IF NOT EXISTS schema_snapshots (
                id TEXT PRIMARY KEY NOT NULL,
                source_id TEXT NOT NULL,
                captured_at TEXT NOT NULL,
                fingerprint TEXT NOT NULL,
                payload_json TEXT NOT NULL
            )
            ",
        )
        .execute(&mut **tx)
        .await?;
        sqlx::query(
            r"
            CREATE INDEX IF NOT EXISTS schema_snapshots_source_time_idx
            ON schema_snapshots (source_id, captured_at DESC)
            ",
        )
        .execute(&mut **tx)
        .await?;
        sqlx::query(
            r"
            CREATE TABLE IF NOT EXISTS schema_change_sets (
                id TEXT PRIMARY KEY NOT NULL,
                before_snapshot_id TEXT NOT NULL,
                after_snapshot_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                FOREIGN KEY (before_snapshot_id) REFERENCES schema_snapshots (id),
                FOREIGN KEY (after_snapshot_id) REFERENCES schema_snapshots (id)
            )
            ",
        )
        .execute(&mut **tx)
        .await?;
        Self::initialize_semantic_tables_in(tx).await?;
        ontology::initialize(tx).await?;
        Self::initialize_knowledge_in(tx).await?;
        Self::initialize_change_review_in(tx).await?;
        Self::initialize_relationship_batches_in(tx).await?;
        Self::initialize_sync_tables_in(tx).await?;
        orchestrator_store::ensure_orchestrator_tables(tx).await?;
        // The queue reconciles interrupted runs against workspace_records at startup.
        workspace_records::ensure_workspace_records_schema(tx).await?;
        pipeline_store::ensure_tables_in(tx).await?;
        lead_requests::ensure_tables_in(tx).await?;
        milestones::ensure_tables_in(tx).await?;
        local_agent_sessions::ensure_tables_in(tx).await?;
        agent_handoffs::ensure_tables(tx).await?;
        project_memory::ensure_tables(tx).await?;
        delivery_evidence::ensure_tables_in(tx).await?;
        lead_follow_up::ensure_tables_in(tx).await?;
        external_mcp::ensure_tables_in(tx).await?;
        credential_cleanup::ensure_tables_in(tx).await?;
        github_reset::ensure_tables_in(tx).await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS local_reset_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                generation TEXT NOT NULL,
                github_pending INTEGER NOT NULL CHECK (github_pending IN (0, 1))
            )",
        )
        .execute(&mut **tx)
        .await?;
        Self::initialize_extension_tables_in(tx).await?;
        Self::remove_retired_project_tables_in(tx).await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS local_schema_migrations (version INTEGER PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)",
        )
        .execute(&mut **tx)
        .await?;
        sqlx::query(
            "INSERT OR IGNORE INTO local_schema_migrations (version, applied_at) VALUES (?, ?)",
        )
        .bind(LOCAL_SCHEMA_VERSION)
        .bind(Utc::now().to_rfc3339())
        .execute(&mut **tx)
        .await?;
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "PRAGMA user_version = {LOCAL_SCHEMA_VERSION}"
        )))
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    async fn initialize_settings_tables_in(
        conn: &mut sqlx::SqliteConnection,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS app_settings (settings_key TEXT PRIMARY KEY NOT NULL, schema_version INTEGER NOT NULL, payload_json TEXT NOT NULL)",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS data_source_settings (source_id TEXT PRIMARY KEY NOT NULL, schema_version INTEGER NOT NULL, payload_json TEXT NOT NULL)",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS organization_policy (policy_key TEXT PRIMARY KEY NOT NULL, version INTEGER NOT NULL, payload_json TEXT NOT NULL)",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS project_settings (project_id TEXT PRIMARY KEY NOT NULL, schema_version INTEGER NOT NULL, payload_json TEXT NOT NULL)",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS external_access_log (capability TEXT PRIMARY KEY NOT NULL, last_access_at TEXT NOT NULL, outcome TEXT NOT NULL)",
        )
        .execute(&mut *conn)
        .await?;
        Ok(())
    }

    async fn initialize_semantic_tables_in(
        conn: &mut sqlx::SqliteConnection,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query(
            r"
            CREATE TABLE IF NOT EXISTS object_annotations (
                source_id TEXT NOT NULL,
                object_key TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                PRIMARY KEY (source_id, object_key)
            )
            ",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            r"
            CREATE TABLE IF NOT EXISTS domain_groups (
                id TEXT PRIMARY KEY NOT NULL,
                source_id TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                payload_json TEXT NOT NULL
            )
            ",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            r"
            CREATE TABLE IF NOT EXISTS saved_views (
                id TEXT PRIMARY KEY NOT NULL,
                source_id TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                payload_json TEXT NOT NULL
            )
            ",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            r"
            CREATE TABLE IF NOT EXISTS canvas_layouts (
                source_id TEXT NOT NULL,
                layout_key TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                PRIMARY KEY (source_id, layout_key)
            )
            ",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            r"
            CREATE TABLE IF NOT EXISTS logical_relationships (
                id TEXT PRIMARY KEY NOT NULL,
                source_id TEXT NOT NULL,
                relationship_key TEXT NOT NULL,
                status TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                UNIQUE(source_id, relationship_key)
            )
            ",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS logical_relationships_source_idx ON logical_relationships(source_id, updated_at DESC)",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            r"
            CREATE TABLE IF NOT EXISTS ignored_relationship_inferences (
                source_id TEXT NOT NULL,
                relationship_key TEXT NOT NULL,
                ignored_at TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                PRIMARY KEY(source_id, relationship_key)
            )
            ",
        )
        .execute(conn)
        .await?;
        Ok(())
    }

    async fn initialize_sync_tables_in(
        conn: &mut sqlx::SqliteConnection,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query(
            r"
            CREATE TABLE IF NOT EXISTS sync_queue (
                id TEXT PRIMARY KEY NOT NULL,
                source_id TEXT NOT NULL,
                event_kind TEXT NOT NULL,
                idempotency_key TEXT NOT NULL UNIQUE,
                payload_json TEXT NOT NULL,
                base_version INTEGER NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                state TEXT NOT NULL CHECK (state IN ('pending', 'uploaded', 'conflict')),
                created_at TEXT NOT NULL
            )
            ",
        )
        .execute(&mut *conn)
        .await?;
        // Older clients also queued local visibility preferences. Preserve
        // their history without reporting them as uploads or perpetual work.
        sqlx::query(
            "CREATE VIEW IF NOT EXISTS pending_cloud_sync AS
             SELECT * FROM sync_queue WHERE state IN ('pending', 'conflict')
             AND event_kind NOT IN ('logical_relationship.ignore_inference',
                                    'logical_relationship.restore_inference')",
        )
        .execute(conn)
        .await?;
        Ok(())
    }

    async fn initialize_extension_tables_in(
        conn: &mut sqlx::SqliteConnection,
    ) -> Result<(), SnapshotStoreError> {
        for statement in [
            "CREATE TABLE IF NOT EXISTS code_view_bindings (source_id TEXT PRIMARY KEY, binding_id TEXT NOT NULL, payload TEXT NOT NULL)",
            "CREATE TABLE IF NOT EXISTS code_view_links (source_id TEXT NOT NULL, link_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (source_id, link_id))",
        ] {
            sqlx::query(statement).execute(&mut *conn).await?;
        }
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS change_provenance (change_set_id TEXT PRIMARY KEY NOT NULL, recorded_at TEXT NOT NULL, payload_json TEXT NOT NULL)",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS code_lineage (source_id TEXT NOT NULL, object_key TEXT NOT NULL, file_path TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY (source_id, object_key, file_path))",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            r"
            CREATE TABLE IF NOT EXISTS query_history (
                id TEXT PRIMARY KEY NOT NULL,
                source_id TEXT NOT NULL,
                executed_at TEXT NOT NULL,
                sql_text TEXT NOT NULL,
                duration_ms INTEGER NOT NULL,
                row_count INTEGER NOT NULL,
                status TEXT NOT NULL,
                error_kind TEXT
            )
            ",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS query_history_source_time_idx ON query_history (source_id, executed_at DESC)",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            r"
            CREATE TABLE IF NOT EXISTS write_audit_log (
                id TEXT PRIMARY KEY NOT NULL,
                source_id TEXT NOT NULL,
                executed_at TEXT NOT NULL,
                operation_kind TEXT NOT NULL,
                risk_level TEXT NOT NULL,
                summary TEXT NOT NULL,
                statement_preview TEXT,
                rows_affected INTEGER,
                duration_ms INTEGER NOT NULL,
                status TEXT NOT NULL,
                error_message TEXT
            )
            ",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS write_audit_log_source_time_idx ON write_audit_log (source_id, executed_at DESC)",
        )
        .execute(&mut *conn)
        .await?;
        sync_state::ensure_sync_state_schema(conn).await?;
        Ok(())
    }

    async fn remove_retired_project_tables_in(
        conn: &mut sqlx::SqliteConnection,
    ) -> Result<(), SnapshotStoreError> {
        for statement in [
            "DROP TABLE IF EXISTS project_edges",
            "DROP TABLE IF EXISTS project_nodes",
            "DROP TABLE IF EXISTS project_files",
            "DROP TABLE IF EXISTS project_bindings",
            "DROP TABLE IF EXISTS project_scans",
            "DROP TABLE IF EXISTS local_projects",
            "DROP TABLE IF EXISTS ai_candidates",
            "DROP TABLE IF EXISTS ai_usage_events",
            "DROP TABLE IF EXISTS model_routes",
            "DROP TABLE IF EXISTS model_connections",
        ] {
            sqlx::query(statement).execute(&mut *conn).await?;
        }
        Ok(())
    }
}

fn deserialize_payloads<T: for<'de> Deserialize<'de>>(
    rows: Vec<sqlx::sqlite::SqliteRow>,
) -> Result<Vec<T>, SnapshotStoreError> {
    rows.into_iter()
        .map(|row| serde_json::from_str(row.get("payload_json")).map_err(Into::into))
        .collect()
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use schema_diff::diff_snapshots;
    use schema_model::{DataSourceProfile, DatabaseInfo, DatabaseType, ObjectKey, SslMode};
    use semantic_model::{CanvasPosition, DomainGroup, ObjectAnnotation};
    use std::collections::BTreeMap;

    use super::*;

    fn profile(source_id: Uuid) -> DataSourceProfile {
        let now = Utc::now();
        DataSourceProfile {
            server_source_id: None,
            connection_sync: None,
            environment: None,
            read_only_lock: false,
            sqlite: None,
            id: source_id,
            display_name: "Imported".into(),
            host: "127.0.0.1".into(),
            port: 5432,
            database: "app".into(),
            username: "developer".into(),
            database_type: DatabaseType::PostgreSql,
            ssl_mode: SslMode::Prefer,
            security: schema_model::ConnectionSecurity::default(),
            created_at: now,
            updated_at: now,
        }
    }

    fn snapshot(source_id: Uuid, name: &str) -> DatabaseSnapshot {
        let mut snapshot = DatabaseSnapshot::new(
            source_id,
            DatabaseInfo {
                name: name.into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            Vec::new(),
        );
        snapshot.captured_at = Utc::now();
        snapshot.canonicalize().unwrap();
        snapshot
    }

    #[tokio::test]
    async fn deduplicates_consecutive_captures_without_changing_the_stored_snapshot() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let first = snapshot(source_id, "app");
        let mut duplicate = first.clone();
        duplicate.id = Uuid::new_v4();

        assert!(store.save_snapshot(&first).await.unwrap());
        assert!(!store.save_snapshot(&duplicate).await.unwrap());

        let snapshots = store.list_snapshots(source_id).await.unwrap();
        assert_eq!(snapshots.len(), 1);
        assert_eq!(store.get_snapshot(first.id).await.unwrap(), Some(first));
    }

    #[tokio::test]
    async fn recent_ids_are_bounded_by_source_and_do_not_decode_history() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let mut first = snapshot(source_id, "first");
        let mut second = snapshot(source_id, "second");
        let third = snapshot(source_id, "third");
        first.captured_at = third.captured_at - chrono::TimeDelta::seconds(2);
        second.captured_at = third.captured_at - chrono::TimeDelta::seconds(1);
        let other = snapshot(Uuid::new_v4(), "other");
        for item in [&first, &second, &third, &other] {
            assert!(store.save_snapshot(item).await.unwrap());
        }
        sqlx::query("UPDATE schema_snapshots SET payload_json = 'invalid JSON' WHERE id = ?")
            .bind(first.id.to_string())
            .execute(&store.pool)
            .await
            .unwrap();
        assert_eq!(
            store.list_recent_snapshot_ids(source_id).await.unwrap(),
            [third.id, second.id]
        );
        assert_eq!(
            store
                .list_recent_snapshot_ids(other.source_id)
                .await
                .unwrap(),
            [other.id]
        );
        assert!(
            store
                .list_recent_snapshot_ids(Uuid::new_v4())
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn portable_import_rolls_back_every_record_on_reference_failure() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let only_snapshot = snapshot(source_id, "after");
        let broken_change = SchemaChangeSet {
            id: Uuid::new_v4(),
            before_snapshot_id: Uuid::new_v4(),
            after_snapshot_id: only_snapshot.id,
            created_at: Utc::now(),
            operations: Vec::new(),
            risk_summary: schema_diff::RiskSummary::default(),
        };
        let bundle = PortableModelBackup {
            format_version: 1,
            exported_at: Utc::now().to_rfc3339(),
            source_id,
            source_profile: Some(profile(source_id)),
            source_settings: DataSourceSettings::defaults_for(source_id),
            snapshots: vec![only_snapshot],
            change_sets: vec![broken_change],
            annotations: Vec::new(),
            domain_groups: Vec::new(),
            saved_views: Vec::new(),
            layouts: Vec::new(),
            provenance: Vec::new(),
            lineage: Vec::new(),
            logical_relationships: Vec::new(),
            ignored_relationship_inferences: Vec::new(),
        };

        assert!(store.import_portable_model(&bundle).await.is_err());
        assert_eq!(store.get_data_source(source_id).await.unwrap(), None);
        assert!(store.list_snapshots(source_id).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn portable_import_never_trusts_sqlite_file_bindings() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let mut original = profile(source_id);
        original.database_type = DatabaseType::Sqlite;
        original.sqlite = Some(schema_model::SqliteFile {
            path: "/private/untrusted.db".into(),
            access_directory: Some("/private".into()),
        });
        let bundle = PortableModelBackup {
            format_version: 1,
            exported_at: Utc::now().to_rfc3339(),
            source_id,
            source_profile: Some(original),
            source_settings: DataSourceSettings::defaults_for(source_id),
            snapshots: vec![],
            change_sets: vec![],
            annotations: vec![],
            domain_groups: vec![],
            saved_views: vec![],
            layouts: vec![],
            provenance: vec![],
            lineage: vec![],
            logical_relationships: vec![],
            ignored_relationship_inferences: vec![],
        };
        store.import_portable_model(&bundle).await.unwrap();
        let restored = store.get_data_source(source_id).await.unwrap().unwrap();
        assert_eq!(restored.database_type, DatabaseType::Sqlite);
        assert!(restored.sqlite.is_none());
    }

    #[tokio::test]
    async fn update_backup_includes_committed_wal_and_does_not_overwrite() {
        let root = std::env::temp_dir().join(format!("nodal-update-backup-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let store = LocalSnapshotStore::open_path(root.join("source.sqlite3"))
            .await
            .unwrap();
        sqlx::query("PRAGMA journal_mode=WAL")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query("CREATE TABLE upgrade_marker (value TEXT)")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO upgrade_marker VALUES ('keep me')")
            .execute(&store.pool)
            .await
            .unwrap();
        let destination = root.join("backup.sqlite3");
        store.backup_for_update(&destination).await.unwrap();
        assert!(store.backup_for_update(&destination).await.is_err());
        let backup = LocalSnapshotStore::open_path(&destination).await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, String>("SELECT value FROM upgrade_marker")
                .fetch_one(&backup.pool)
                .await
                .unwrap(),
            "keep me"
        );
        backup.pool.close().await;
        store.pool.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn upgrades_a_legacy_file_and_keeps_a_pre_migration_backup() {
        let root = std::env::temp_dir().join(format!("nodalstudio-migration-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("model.sqlite3");
        let options = SqliteConnectOptions::new()
            .filename(&database)
            .create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        sqlx::query("CREATE TABLE legacy_marker (value TEXT NOT NULL)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO legacy_marker (value) VALUES ('preserved')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("CREATE TABLE local_projects (id TEXT PRIMARY KEY NOT NULL)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("CREATE TABLE project_nodes (id TEXT PRIMARY KEY NOT NULL)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("CREATE TABLE model_connections (id TEXT PRIMARY KEY NOT NULL)")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;

        let store = LocalSnapshotStore::open_path(&database).await.unwrap();
        let version = sqlx::query_scalar::<_, i64>("PRAGMA user_version")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        let marker = sqlx::query_scalar::<_, String>("SELECT value FROM legacy_marker")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        let retired_tables = sqlx::query_scalar::<_, String>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('local_projects', 'project_nodes', 'model_connections')",
        )
        .fetch_all(&store.pool)
        .await
        .unwrap();
        assert_eq!(version, LOCAL_SCHEMA_VERSION);
        assert_eq!(marker, "preserved");
        assert!(retired_tables.is_empty());
        assert!(database.with_extension("pre-v0.bak").exists());
        store.pool.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn prunes_snapshot_history_by_count_but_keeps_the_latest() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        for (index, name) in ["first", "second", "third"].into_iter().enumerate() {
            let mut value = snapshot(source_id, name);
            value.captured_at =
                Utc::now() + chrono::Duration::seconds(i64::try_from(index).unwrap());
            store.save_snapshot(&value).await.unwrap();
        }

        assert_eq!(
            store
                .prune_snapshots(source_id, Some(1), None, false)
                .await
                .unwrap(),
            2
        );
        assert_eq!(store.list_snapshots(source_id).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn stores_profiles_without_credentials() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let now = Utc::now();
        let profile = DataSourceProfile {
            server_source_id: None,
            connection_sync: None,
            environment: None,
            read_only_lock: false,
            sqlite: None,
            id: Uuid::new_v4(),
            display_name: "Local development".into(),
            host: "127.0.0.1".into(),
            port: 5432,
            database: "app".into(),
            username: "developer".into(),
            database_type: DatabaseType::PostgreSql,
            ssl_mode: SslMode::Prefer,
            security: schema_model::ConnectionSecurity::default(),
            created_at: now,
            updated_at: now,
        };

        store.save_data_source(&profile).await.unwrap();

        assert_eq!(
            store.get_data_source(profile.id).await.unwrap(),
            Some(profile)
        );
    }

    #[tokio::test]
    async fn persists_versioned_global_source_and_policy_settings() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        assert_eq!(
            store.get_app_settings().await.unwrap(),
            AppSettings::default()
        );
        assert_eq!(
            store.get_data_source_settings(source_id).await.unwrap(),
            DataSourceSettings::defaults_for(source_id)
        );

        let mut app = AppSettings::default();
        app.privacy.offline_mode = true;
        let mut source = DataSourceSettings::defaults_for(source_id);
        source.git.repository_path = "/workspace/project".into();
        let policy = OrganizationPolicy {
            version: 4,
            source: "Security team".into(),
            force_offline: true,
            ..OrganizationPolicy::default()
        };

        store.save_app_settings(&app).await.unwrap();
        store.save_data_source_settings(&source).await.unwrap();
        store.save_organization_policy(&policy).await.unwrap();
        let project = ProjectSettings::defaults_for("project-1");
        store.save_project_settings(&project).await.unwrap();

        assert_eq!(store.get_app_settings().await.unwrap(), app);
        assert_eq!(
            store.get_data_source_settings(source_id).await.unwrap(),
            source
        );
        assert_eq!(store.get_organization_policy().await.unwrap(), policy);
        assert_eq!(
            store.get_project_settings("project-1").await.unwrap(),
            Some(project)
        );
        let usage = store.storage_usage().await.unwrap();
        assert!(usage.settings_bytes > 0);
        assert_eq!(usage.snapshot_count, 0);
    }

    #[tokio::test]
    async fn persists_change_sets_between_saved_snapshots() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let before = snapshot(source_id, "app-before");
        let after = snapshot(source_id, "app-after");
        store.save_snapshot(&before).await.unwrap();
        store.save_snapshot(&after).await.unwrap();
        let changes = diff_snapshots(&before, &after);

        store.save_change_set(&changes).await.unwrap();

        assert_eq!(
            store.change_sets_for_snapshot(after.id).await.unwrap(),
            vec![changes]
        );
    }

    #[tokio::test]
    async fn get_change_set_for_source_enforces_both_snapshot_owners() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let alpha_source = Uuid::new_v4();
        let beta_source = Uuid::new_v4();

        let alpha_before = snapshot(alpha_source, "a-v1");
        let alpha_after = snapshot(alpha_source, "a-v2");
        let beta_before = snapshot(beta_source, "b-v1");
        let beta_after = snapshot(beta_source, "b-v2");
        store.save_snapshot(&alpha_before).await.unwrap();
        store.save_snapshot(&alpha_after).await.unwrap();
        store.save_snapshot(&beta_before).await.unwrap();
        store.save_snapshot(&beta_after).await.unwrap();

        let alpha_change = diff_snapshots(&alpha_before, &alpha_after);
        let beta_change = diff_snapshots(&beta_before, &beta_after);
        let cross_source = diff_snapshots(&alpha_before, &beta_after);
        store.save_change_set(&alpha_change).await.unwrap();
        store.save_change_set(&beta_change).await.unwrap();
        store.save_change_set(&cross_source).await.unwrap();

        assert_eq!(
            store
                .get_change_set_for_source(alpha_source, alpha_change.id)
                .await
                .unwrap(),
            Some(alpha_change.clone())
        );
        assert_eq!(
            store
                .get_change_set_for_source(beta_source, alpha_change.id)
                .await
                .unwrap(),
            None
        );
        assert_eq!(
            store
                .get_change_set_for_source(alpha_source, beta_change.id)
                .await
                .unwrap(),
            None
        );
        // Cross-source change set (before=alpha_source, after=beta_source) is blocked for both sources.
        assert_eq!(
            store
                .get_change_set_for_source(alpha_source, cross_source.id)
                .await
                .unwrap(),
            None
        );
        assert_eq!(
            store
                .get_change_set_for_source(beta_source, cross_source.id)
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn latest_change_set_for_source_prefers_snapshot_and_isolates_sources() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let alpha_source = Uuid::new_v4();
        let beta_source = Uuid::new_v4();
        let empty_source = Uuid::new_v4();

        let alpha_first = snapshot(alpha_source, "a-v1");
        let alpha_second = snapshot(alpha_source, "a-v2");
        let alpha_third = snapshot(alpha_source, "a-v3");
        let beta_first = snapshot(beta_source, "b-v1");
        let beta_second = snapshot(beta_source, "b-v2");
        store.save_snapshot(&alpha_first).await.unwrap();
        store.save_snapshot(&alpha_second).await.unwrap();
        store.save_snapshot(&alpha_third).await.unwrap();
        store.save_snapshot(&beta_first).await.unwrap();
        store.save_snapshot(&beta_second).await.unwrap();

        let base_time = Utc::now();
        let mut alpha_old = diff_snapshots(&alpha_first, &alpha_second);
        alpha_old.created_at = base_time - chrono::Duration::minutes(20);
        let mut alpha_new = diff_snapshots(&alpha_second, &alpha_third);
        alpha_new.created_at = base_time - chrono::Duration::minutes(10);
        let mut beta_newest = diff_snapshots(&beta_first, &beta_second);
        beta_newest.created_at = base_time;
        let mut cross_source = diff_snapshots(&beta_first, &alpha_third);
        cross_source.created_at = base_time + chrono::Duration::minutes(5);

        store.save_change_set(&alpha_old).await.unwrap();
        store.save_change_set(&alpha_new).await.unwrap();
        store.save_change_set(&beta_newest).await.unwrap();
        store.save_change_set(&cross_source).await.unwrap();

        // Prefers the requested after_snapshot_id when owned by alpha_source.
        assert_eq!(
            store
                .latest_change_set_for_source(alpha_source, Some(alpha_second.id))
                .await
                .unwrap(),
            Some(alpha_old.clone())
        );

        // Falls back to newest valid change set for alpha_source (ignoring newer cross-source & beta_source).
        assert_eq!(
            store
                .latest_change_set_for_source(alpha_source, None)
                .await
                .unwrap(),
            Some(alpha_new.clone())
        );
        assert_eq!(
            store
                .latest_change_set_for_source(alpha_source, Some(Uuid::new_v4()))
                .await
                .unwrap(),
            Some(alpha_new.clone())
        );
        // Requesting beta_source's snapshot while querying alpha_source must not leak beta_source's change set.
        assert_eq!(
            store
                .latest_change_set_for_source(alpha_source, Some(beta_second.id))
                .await
                .unwrap(),
            Some(alpha_new)
        );
        // Source with no change sets returns None even when other sources have change sets.
        assert_eq!(
            store
                .latest_change_set_for_source(empty_source, None)
                .await
                .unwrap(),
            None
        );
        assert_eq!(
            store
                .latest_change_set_for_source(empty_source, Some(beta_second.id))
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn persists_program_and_dependency_history() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let mut before = snapshot(Uuid::new_v4(), "app");
        before
            .schemas
            .push(schema_model::SchemaDefinition::empty("app"));
        before.schemas[0].programs.push(serde_json::from_value(serde_json::json!({
            "key": {"kind":"trigger","schema":"app","name":"orders.audit"},
            "definition":"BEFORE INSERT", "arguments":"", "language":"SQL",
            "resultType":null,"owner":"fixture","table":{"kind":"table","schema":"app","name":"orders"},"enabled":"O"
        })).unwrap());
        before.canonicalize().unwrap();
        let mut after = before.clone();
        after.id = Uuid::new_v4();
        after.schemas[0].programs[0].enabled = Some("D".into());
        let program_key = after.schemas[0].programs[0].key.clone();
        after.schemas[0]
            .dependencies
            .push(schema_model::ObjectDependency {
                source: program_key,
                target: ObjectKey::table("app", "orders"),
            });
        after.canonicalize().unwrap();
        store.save_snapshot(&before).await.unwrap();
        store.save_snapshot(&after).await.unwrap();
        let changes = diff_snapshots(&before, &after);
        assert_eq!(changes.operations.len(), 2);
        store.save_change_set(&changes).await.unwrap();
        assert_eq!(
            store.get_snapshot(after.id).await.unwrap(),
            Some(after.clone())
        );
        assert_eq!(
            store.change_sets_for_snapshot(after.id).await.unwrap(),
            vec![changes]
        );
    }

    #[tokio::test]
    async fn persists_semantic_metadata_separately_from_snapshots() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let now = Utc::now();
        let annotation = ObjectAnnotation {
            source_id,
            object_key: ObjectKey::table("public", "users"),
            description: Some("User accounts".into()),
            tags: vec!["identity".into()],
            owner: Some("platform".into()),
            is_core: true,
            updated_at: now,
        };
        let group = DomainGroup {
            id: Uuid::new_v4(),
            source_id,
            name: "Identity".into(),
            description: None,
            color: "#77e08a".into(),
            table_keys: vec![ObjectKey::table("public", "users")],
            updated_at: now,
        };
        let layout = CanvasLayout {
            viewport: None,
            source_id,
            view_id: None,
            positions: BTreeMap::from([(
                "public.users".into(),
                CanvasPosition {
                    x: 12.0,
                    y: 24.0,
                    width: None,
                    height: None,
                    pinned: true,
                },
            )]),
            updated_at: now,
        };

        store.save_annotation(&annotation).await.unwrap();
        store.save_domain_group(&group).await.unwrap();
        store.save_layout(&layout).await.unwrap();

        assert_eq!(
            store.list_annotations(source_id).await.unwrap(),
            [annotation]
        );
        assert_eq!(store.list_domain_groups(source_id).await.unwrap(), [group]);
        assert_eq!(
            store.get_layout(source_id, None).await.unwrap(),
            Some(layout)
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)] // One transaction/reopen/delete lifecycle on a real SQLite file.
    async fn saved_view_workspaces_are_atomic_scoped_and_survive_reopen() {
        let dir = std::env::temp_dir().join(format!("nodal-views-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}?mode=rwc", dir.join("views.sqlite3").display());
        let store = LocalSnapshotStore::open(&url).await.unwrap();
        let source_id = Uuid::new_v4();
        let other_source = Uuid::new_v4();
        let view = SavedView {
            id: Uuid::new_v4(),
            source_id,
            name: "Orders".into(),
            root_table_keys: vec![
                ObjectKey::table("public", "orders"),
                ObjectKey::table("public", "payments"),
            ],
            relationship_depth: 0,
            updated_at: Utc::now(),
        };
        let layout = CanvasLayout {
            source_id,
            view_id: Some(view.id),
            positions: BTreeMap::from([(
                "public.orders".into(),
                CanvasPosition {
                    x: 12.0,
                    y: 34.0,
                    width: Some(320.0),
                    height: Some(200.0),
                    pinned: false,
                },
            )]),
            viewport: Some(semantic_model::CanvasViewport {
                x: 3.0,
                y: 4.0,
                zoom: 0.6,
            }),
            updated_at: Utc::now(),
        };
        let bad_layout = CanvasLayout {
            source_id: other_source,
            ..layout.clone()
        };
        assert!(
            store
                .save_view_workspace(&view, Some(&bad_layout))
                .await
                .is_err()
        );
        assert!(store.list_views(source_id).await.unwrap().is_empty());
        store
            .save_view_workspace(&view, Some(&layout))
            .await
            .unwrap();
        let copy = SavedView {
            id: Uuid::new_v4(),
            name: "Copy".into(),
            ..view.clone()
        };
        let copy_layout = CanvasLayout {
            view_id: Some(copy.id),
            ..layout.clone()
        };
        store
            .save_view_workspace(&copy, Some(&copy_layout))
            .await
            .unwrap();
        let full = CanvasLayout {
            view_id: None,
            ..layout.clone()
        };
        store.save_layout(&full).await.unwrap();
        assert!(
            store
                .save_view_workspace(
                    &SavedView {
                        source_id: other_source,
                        ..view.clone()
                    },
                    None
                )
                .await
                .is_err()
        );
        assert!(!store.delete_view(other_source, view.id).await.unwrap());
        store.close().await;
        let reopened = LocalSnapshotStore::open(&url).await.unwrap();
        assert_eq!(
            reopened.get_layout(source_id, Some(view.id)).await.unwrap(),
            Some(layout)
        );
        assert_eq!(reopened.list_views(source_id).await.unwrap().len(), 2);
        assert!(reopened.delete_view(source_id, view.id).await.unwrap());
        assert_eq!(
            reopened.get_layout(source_id, Some(view.id)).await.unwrap(),
            None
        );
        assert_eq!(
            reopened.get_layout(source_id, Some(copy.id)).await.unwrap(),
            Some(copy_layout)
        );
        assert_eq!(
            reopened.get_layout(source_id, None).await.unwrap(),
            Some(full)
        );
        assert_eq!(reopened.list_views(source_id).await.unwrap(), vec![copy]);
        reopened.close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn legacy_canvas_layout_has_no_viewport() {
        let json = serde_json::json!({ "sourceId": Uuid::new_v4(), "viewId": null, "positions": { "public.orders": { "x": 10, "y": 20 } }, "updatedAt": Utc::now() });
        let layout: CanvasLayout = serde_json::from_value(json).unwrap();
        assert!(layout.viewport.is_none());
        assert!(!layout.positions["public.orders"].pinned);
    }

    #[test]
    fn canvas_position_pin_is_backward_compatible() {
        let legacy: CanvasPosition =
            serde_json::from_str(r#"{"x":12,"y":24,"width":320,"height":200}"#).unwrap();
        assert!(!legacy.pinned);
        let json = serde_json::to_value(legacy).unwrap();
        assert!(json.get("pinned").is_none());
        let fixed = CanvasPosition {
            pinned: true,
            ..legacy
        };
        let json = serde_json::to_value(fixed).unwrap();
        assert_eq!(json["pinned"], true);
        assert_eq!(
            serde_json::from_value::<CanvasPosition>(json).unwrap(),
            fixed
        );
    }

    #[tokio::test]
    async fn queues_sync_events_idempotently_and_records_conflicts() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let event = SyncQueueItem {
            id: Uuid::new_v4(),
            source_id: Uuid::new_v4(),
            event_kind: "bundle.sync".into(),
            idempotency_key: "source:fingerprint".into(),
            payload: serde_json::json!({ "fingerprint": "abc" }),
            base_version: 2,
            attempts: 0,
            state: "pending".into(),
            created_at: Utc::now().to_rfc3339(),
        };
        store.enqueue_sync(&event).await.unwrap();
        store.enqueue_sync(&event).await.unwrap();
        assert_eq!(
            store.pending_sync().await.unwrap(),
            std::slice::from_ref(&event)
        );

        store.update_sync_state(event.id, "conflict").await.unwrap();
        let queued = store.pending_sync().await.unwrap();
        assert_eq!(queued[0].state, "conflict");
        assert_eq!(queued[0].attempts, 1);
    }

    #[tokio::test]
    async fn legacy_inference_preferences_are_preserved_outside_cloud_work_counts() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        for (kind, state) in [
            ("logical_relationship.ignore_inference", "pending"),
            ("logical_relationship.restore_inference", "conflict"),
            ("logical_relationship.save", "pending"),
        ] {
            store
                .enqueue_sync(&SyncQueueItem {
                    id: Uuid::new_v4(),
                    source_id,
                    event_kind: kind.into(),
                    idempotency_key: kind.into(),
                    payload: serde_json::json!({}),
                    base_version: 0,
                    attempts: 0,
                    state: state.into(),
                    created_at: Utc::now().to_rfc3339(),
                })
                .await
                .unwrap();
        }
        let work = store.pending_sync().await.unwrap();
        assert_eq!(work.len(), 1);
        assert_eq!(work[0].event_kind, "logical_relationship.save");
        assert_eq!(store.storage_usage().await.unwrap().pending_sync_count, 1);
        assert_eq!(
            store
                .source_data_impact(source_id)
                .await
                .unwrap()
                .pending_sync_records,
            1
        );
        let retained: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM sync_queue WHERE state != 'uploaded'")
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(retained, 3);
    }

    #[tokio::test]
    async fn cloud_sync_acknowledges_only_the_frozen_event_batch() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let event = |suffix: &str| SyncQueueItem {
            id: Uuid::new_v4(),
            source_id,
            event_kind: "annotation.save".into(),
            idempotency_key: format!("{source_id}:{suffix}"),
            payload: serde_json::json!({ "value": suffix }),
            base_version: 0,
            attempts: 0,
            state: "pending".into(),
            created_at: Utc::now().to_rfc3339(),
        };
        let frozen = event("frozen");
        let later = event("later");
        store.enqueue_sync(&frozen).await.unwrap();
        store.enqueue_sync(&later).await.unwrap();

        assert_eq!(
            store
                .complete_cloud_sync(source_id, &[frozen.id], 7, "2026-07-12T00:00:00Z")
                .await
                .unwrap(),
            1
        );
        assert_eq!(store.pending_sync().await.unwrap(), [later]);
        let settings = store.get_data_source_settings(source_id).await.unwrap();
        assert_eq!(settings.cloud.base_version, 7);
        assert_eq!(
            settings.cloud.last_success_at.as_deref(),
            Some("2026-07-12T00:00:00Z")
        );
    }

    #[tokio::test]
    async fn persists_provenance_and_code_lineage() {
        use extension_model::{ChangeProvenance, CodeLineageLink, LineageConfidence};

        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let provenance = ChangeProvenance {
            change_set_id: Uuid::new_v4(),
            branch: Some("main".into()),
            commit_sha: Some("abc".into()),
            pull_request_url: None,
            migration_files: vec!["001_init.sql".into()],
            recorded_at: Utc::now(),
        };
        let lineage = CodeLineageLink {
            object_key: ObjectKey::table("public", "users"),
            language: "Rust".into(),
            framework: "SQLx".into(),
            symbol: "User".into(),
            file_path: "src/user.rs".into(),
            line: Some(12),
            confidence: LineageConfidence::Declared,
        };
        store.save_change_provenance(&provenance).await.unwrap();
        store
            .replace_lineage(source_id, std::slice::from_ref(&lineage))
            .await
            .unwrap();
        assert_eq!(
            store
                .get_change_provenance(provenance.change_set_id)
                .await
                .unwrap(),
            Some(provenance)
        );
        assert_eq!(store.list_lineage(source_id).await.unwrap(), [lineage]);
    }

    #[tokio::test]
    async fn previews_source_deletion_counts_and_bytes() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let model = snapshot(source_id, "app");
        store.save_snapshot(&model).await.unwrap();
        store
            .save_annotation(&ObjectAnnotation {
                source_id,
                object_key: ObjectKey::table("public", "users"),
                description: Some("Accounts".into()),
                tags: vec![],
                owner: None,
                is_core: false,
                updated_at: Utc::now(),
            })
            .await
            .unwrap();
        store
            .enqueue_sync(&SyncQueueItem {
                id: Uuid::new_v4(),
                source_id,
                event_kind: "annotation.save".into(),
                idempotency_key: "impact-test".into(),
                payload: serde_json::json!({ "kind": "annotation" }),
                base_version: 0,
                attempts: 0,
                state: "pending".into(),
                created_at: Utc::now().to_rfc3339(),
            })
            .await
            .unwrap();

        let impact = store.source_data_impact(source_id).await.unwrap();
        assert_eq!(impact.snapshot_records, 1);
        assert_eq!(impact.semantic_records, 1);
        assert_eq!(impact.pending_sync_records, 1);
        assert!(impact.snapshot_bytes > 0);
        assert!(impact.semantic_bytes > 0);
        assert!(impact.sync_queue_bytes > 0);
        assert_eq!(
            impact.estimated_bytes,
            impact.snapshot_bytes + impact.semantic_bytes + impact.sync_queue_bytes
        );
    }

    #[tokio::test]
    async fn retains_and_clears_local_query_history() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let first = QueryHistoryEntry {
            id: Uuid::new_v4(),
            source_id,
            executed_at: "2026-07-12T01:00:00Z".into(),
            sql_text: "SELECT 1".into(),
            duration_ms: 5,
            row_count: 1,
            status: "succeeded".into(),
            error_kind: None,
        };
        let second = QueryHistoryEntry {
            id: Uuid::new_v4(),
            source_id,
            executed_at: "2026-07-12T02:00:00Z".into(),
            sql_text: "SELECT 2".into(),
            duration_ms: 8,
            row_count: 1,
            status: "failed".into(),
            error_kind: Some("database".into()),
        };
        store.save_query_history(&first).await.unwrap();
        store.save_query_history(&second).await.unwrap();
        assert_eq!(
            store.list_query_history(source_id, 100).await.unwrap(),
            [second.clone(), first.clone()]
        );
        assert!(
            store
                .delete_query_history(source_id, second.id)
                .await
                .unwrap()
        );
        assert_eq!(
            store.list_query_history(source_id, 100).await.unwrap(),
            [first]
        );
        assert_eq!(store.clear_query_history(source_id).await.unwrap(), 1);
        assert!(
            store
                .list_query_history(source_id, 100)
                .await
                .unwrap()
                .is_empty()
        );
    }

    fn relationship_fixture(source_id: Uuid) -> (LogicalRelationship, SyncQueueItem) {
        let now = Utc::now();
        let relationship = LogicalRelationship {
            id: Uuid::new_v4(),
            source_id,
            name: "orders_owner".into(),
            source: schema_model::RelationshipEndpoint::new(
                "public",
                "orders",
                vec!["user_id".into()],
            ),
            target: schema_model::RelationshipEndpoint::new("public", "users", vec!["id".into()]),
            cardinality: schema_model::RelationshipCardinality::ManyToOne,
            status: schema_model::LogicalRelationshipStatus::Active,
            origin: schema_model::LogicalRelationshipOrigin::Manual,
            note: None,
            evidence: Vec::new(),
            created_at: now,
            updated_at: now,
        };
        let event = SyncQueueItem {
            id: Uuid::new_v4(),
            source_id,
            event_kind: "logical_relationship.save".into(),
            idempotency_key: "save".into(),
            payload: serde_json::to_value(&relationship).unwrap(),
            base_version: 0,
            attempts: 0,
            state: "pending".into(),
            created_at: now.to_rfc3339(),
        };
        (relationship, event)
    }

    #[tokio::test]
    async fn persists_and_isolates_logical_relationships() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let other_source = Uuid::new_v4();
        let mut old = snapshot(source_id, "previous");
        let current = snapshot(source_id, "current");
        old.captured_at = current.captured_at - chrono::TimeDelta::seconds(1);
        let other = snapshot(other_source, "other");
        for model in [&old, &current, &other] {
            store.save_snapshot(model).await.unwrap();
        }
        let (relationship, event) = relationship_fixture(source_id);
        for invalid in [old.id, other.id, Uuid::new_v4()] {
            assert!(matches!(
                store
                    .save_current_logical_relationship(invalid, &relationship, None, Some(&event))
                    .await,
                Err(SnapshotStoreError::ReviewConflict(_))
            ));
        }
        assert!(
            store
                .list_logical_relationships(source_id)
                .await
                .unwrap()
                .is_empty()
        );
        store
            .save_current_logical_relationship(current.id, &relationship, None, Some(&event))
            .await
            .unwrap();
        let stored = store.list_logical_relationships(source_id).await.unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0], relationship);
        let mut duplicate = relationship.clone();
        duplicate.id = Uuid::new_v4();
        assert!(store.save_logical_relationship(&duplicate).await.is_err());
        assert!(
            store
                .list_logical_relationships(other_source)
                .await
                .unwrap()
                .is_empty()
        );
        let deleted = SyncQueueItem {
            id: Uuid::new_v4(),
            event_kind: "logical_relationship.delete".into(),
            idempotency_key: "delete".into(),
            payload: serde_json::json!({ "relationshipId": relationship.id }),
            ..event.clone()
        };
        let original = &store
            .list_versioned_logical_relationships(source_id)
            .await
            .unwrap()[0];
        let mut edit = relationship.clone();
        edit.name = "new".into();
        assert!(
            store
                .save_current_logical_relationship(old.id, &edit, Some(original), Some(&event))
                .await
                .is_err()
        );
        assert!(
            store
                .delete_logical_relationship(
                    source_id,
                    relationship.id,
                    old.id,
                    original.edit_version,
                    &deleted
                )
                .await
                .is_err()
        );
        assert!(
            !store
                .delete_logical_relationship(
                    other_source,
                    relationship.id,
                    other.id,
                    0,
                    &SyncQueueItem {
                        source_id: other_source,
                        ..deleted.clone()
                    }
                )
                .await
                .unwrap()
        );
        assert_eq!(
            store.list_logical_relationships(source_id).await.unwrap(),
            vec![relationship.clone()]
        );
    }

    #[tokio::test]
    async fn a_pending_relationship_delete_cannot_discard_a_later_same_snapshot_edit() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source = Uuid::new_v4();
        let current = snapshot(source, "current");
        store.save_snapshot(&current).await.unwrap();
        let (original, event) = relationship_fixture(source);
        store.save_logical_relationship(&original).await.unwrap();
        let opened = &store
            .list_versioned_logical_relationships(source)
            .await
            .unwrap()[0];
        let mut edited = original.clone();
        edited.name = "Another window".into();
        store.save_logical_relationship(&edited).await.unwrap();
        let deleted = SyncQueueItem {
            event_kind: "logical_relationship.delete".into(),
            payload: serde_json::json!({ "relationshipId": original.id }),
            ..event
        };
        assert!(matches!(
            store
                .delete_logical_relationship(
                    source,
                    original.id,
                    current.id,
                    opened.edit_version,
                    &deleted
                )
                .await,
            Err(SnapshotStoreError::ReviewConflict(_))
        ));
        assert_eq!(
            store.list_logical_relationships(source).await.unwrap(),
            vec![edited.clone()]
        );
        // The exact same bytes returning later must not revalidate an old dialog.
        store.save_logical_relationship(&original).await.unwrap();
        assert!(
            store
                .save_current_logical_relationship(current.id, &edited, Some(opened), None)
                .await
                .is_err()
        );
        assert!(
            store
                .delete_logical_relationship(
                    source,
                    original.id,
                    current.id,
                    opened.edit_version,
                    &deleted
                )
                .await
                .is_err()
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM sync_queue")
                .fetch_one(&store.pool)
                .await
                .unwrap(),
            0
        );
        let latest = &store
            .list_versioned_logical_relationships(source)
            .await
            .unwrap()[0];
        assert!(latest.edit_version > opened.edit_version);
        assert!(
            store
                .delete_logical_relationship(
                    source,
                    original.id,
                    current.id,
                    latest.edit_version,
                    &deleted
                )
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn relationship_update_and_delete_on_two_connections_commit_exactly_one_intent() {
        let path = std::env::temp_dir().join(format!("nodal-edit-{}.sqlite", Uuid::new_v4()));
        let writer = LocalSnapshotStore::open_path(&path).await.unwrap();
        let remover = LocalSnapshotStore::open_path(&path).await.unwrap();
        let source = Uuid::new_v4();
        let model = snapshot(source, "current");
        writer.save_snapshot(&model).await.unwrap();
        let (original, event) = relationship_fixture(source);
        writer.save_logical_relationship(&original).await.unwrap();
        let read = &writer
            .list_versioned_logical_relationships(source)
            .await
            .unwrap()[0];
        let observed = &remover
            .list_versioned_logical_relationships(source)
            .await
            .unwrap()[0];
        let mut edit = original.clone();
        edit.name = "Edited".into();
        let update = SyncQueueItem {
            payload: serde_json::to_value(&edit).unwrap(),
            ..event
        };
        let delete = SyncQueueItem {
            id: Uuid::new_v4(),
            event_kind: "logical_relationship.delete".into(),
            idempotency_key: "delete".into(),
            payload: serde_json::json!({ "relationshipId": original.id }),
            ..update.clone()
        };
        let (saved, deleted) = tokio::join!(
            writer.save_current_logical_relationship(model.id, &edit, Some(read), Some(&update)),
            remover.delete_logical_relationship(
                source,
                original.id,
                model.id,
                observed.edit_version,
                &delete
            ),
        );
        let rows = writer
            .list_versioned_logical_relationships(source)
            .await
            .unwrap();
        let expected_kind = match (saved, deleted) {
            (Ok(version), Err(SnapshotStoreError::ReviewConflict(_))) => {
                assert_eq!(rows.len(), 1);
                assert_eq!(rows[0].relationship, edit);
                assert_eq!(rows[0].edit_version, version);
                update.event_kind
            }
            (Err(SnapshotStoreError::ReviewConflict(_)), Ok(true)) => {
                assert!(rows.is_empty());
                delete.event_kind
            }
            other => panic!("exactly one operation must commit: {other:?}"),
        };
        let events: Vec<String> = sqlx::query_scalar("SELECT event_kind FROM sync_queue")
            .fetch_all(&writer.pool)
            .await
            .unwrap();
        assert_eq!(events, [expected_kind]);
        writer.pool.close().await;
        remover.pool.close().await;
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn logical_relationship_sync_failure_rolls_back_and_late_status_cannot_resurrect() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let current = snapshot(source_id, "current");
        store.save_snapshot(&current).await.unwrap();
        let (relationship, event) = relationship_fixture(source_id);
        store
            .save_current_logical_relationship(current.id, &relationship, None, Some(&event))
            .await
            .unwrap();
        let deleted = SyncQueueItem {
            id: Uuid::new_v4(),
            event_kind: "logical_relationship.delete".into(),
            idempotency_key: "delete".into(),
            payload: serde_json::json!({ "relationshipId": relationship.id }),
            ..event
        };
        let original = &store
            .list_versioned_logical_relationships(source_id)
            .await
            .unwrap()[0];
        let mut edit = relationship.clone();
        edit.status = schema_model::LogicalRelationshipStatus::Orphaned;
        sqlx::query("CREATE TRIGGER reject_relationship_sync BEFORE INSERT ON sync_queue BEGIN SELECT RAISE(ABORT,'fixture failure'); END")
            .execute(&store.pool).await.unwrap();
        assert!(
            store
                .delete_logical_relationship(
                    source_id,
                    relationship.id,
                    current.id,
                    original.edit_version,
                    &deleted
                )
                .await
                .is_err()
        );
        assert_eq!(
            store.list_logical_relationships(source_id).await.unwrap(),
            vec![relationship.clone()]
        );
        sqlx::query("DROP TRIGGER reject_relationship_sync")
            .execute(&store.pool)
            .await
            .unwrap();
        assert!(
            store
                .delete_logical_relationship(
                    source_id,
                    relationship.id,
                    current.id,
                    original.edit_version,
                    &deleted
                )
                .await
                .unwrap()
        );
        // A delayed derived status refresh must not resurrect a deleted relationship.
        assert!(
            store
                .save_current_logical_relationship(current.id, &edit, Some(original), None)
                .await
                .is_err()
        );
        assert!(
            store
                .list_logical_relationships(source_id)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM sync_queue")
                .fetch_one(&store.pool)
                .await
                .unwrap(),
            2
        );
    }

    #[tokio::test]
    async fn persists_restores_and_isolates_ignored_candidates() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        let other_source = Uuid::new_v4();
        let current = snapshot(source_id, "current");
        let other = snapshot(other_source, "other");
        store.save_snapshot(&current).await.unwrap();
        store.save_snapshot(&other).await.unwrap();
        let ignored = IgnoredRelationshipInference {
            source_id,
            relationship_key: "public.orders[user_id]->public.users[id]".into(),
            ignored_at: Utc::now(),
        };
        assert!(
            store
                .save_ignored_relationship_inference(&ignored, other.id)
                .await
                .is_err()
        );
        store
            .save_ignored_relationship_inference(&ignored, current.id)
            .await
            .unwrap();
        assert_eq!(
            store
                .list_ignored_relationship_inferences(source_id)
                .await
                .unwrap(),
            std::slice::from_ref(&ignored)
        );
        let rule = IgnoredRelationshipInference {
            relationship_key: "rule:naming-id:public.orders.user_id".into(),
            ..ignored.clone()
        };
        store
            .save_ignored_relationship_inference(&rule, current.id)
            .await
            .unwrap();
        assert!(
            store
                .restore_relationship_inference(source_id, &ignored.relationship_key, other.id)
                .await
                .is_err()
        );
        assert!(
            !store
                .restore_relationship_inference(other_source, &ignored.relationship_key, other.id)
                .await
                .unwrap()
        );
        assert!(
            store
                .restore_relationship_inference(source_id, &ignored.relationship_key, current.id)
                .await
                .unwrap()
        );
        assert!(
            !store
                .restore_relationship_inference(source_id, &ignored.relationship_key, current.id)
                .await
                .unwrap()
        );
        assert_eq!(
            store
                .list_ignored_relationship_inferences(source_id)
                .await
                .unwrap(),
            std::slice::from_ref(&rule)
        );
        assert!(
            store
                .restore_relationship_inference(source_id, &rule.relationship_key, current.id)
                .await
                .unwrap()
        );
        assert!(
            store
                .list_ignored_relationship_inferences(source_id)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn saves_lists_clears_and_isolates_local_write_audit_log() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_a = Uuid::new_v4();
        let source_b = Uuid::new_v4();
        let first = WriteAuditLogEntry {
            id: Uuid::new_v4(),
            source_id: source_a,
            executed_at: "2026-12-01T10:00:00Z".into(),
            operation_kind: WriteAuditOperationKind::SchemaDdl,
            risk_level: WriteAuditRiskLevel::Medium,
            summary: "Create index on orders".into(),
            statement_preview: Some("CREATE INDEX idx_orders ON orders(id)".into()),
            rows_affected: None,
            duration_ms: 42,
            status: WriteAuditStatus::Succeeded,
            error_message: None,
        };
        let second = WriteAuditLogEntry {
            id: Uuid::new_v4(),
            source_id: source_a,
            executed_at: "2026-12-01T11:00:00Z".into(),
            operation_kind: WriteAuditOperationKind::SqliteTableSave,
            risk_level: WriteAuditRiskLevel::High,
            summary: "Table users: +1 / ~2 / -0".into(),
            statement_preview: None,
            rows_affected: Some(3),
            duration_ms: 19,
            status: WriteAuditStatus::Failed,
            error_message: Some("Database locked".into()),
        };
        let other = WriteAuditLogEntry {
            id: Uuid::new_v4(),
            source_id: source_b,
            executed_at: "2026-12-01T12:00:00Z".into(),
            operation_kind: WriteAuditOperationKind::CreateDatabase,
            risk_level: WriteAuditRiskLevel::Safe,
            summary: "Create database analytics".into(),
            statement_preview: Some("CREATE DATABASE `analytics`".into()),
            rows_affected: Some(0),
            duration_ms: 100,
            status: WriteAuditStatus::RolledBack,
            error_message: None,
        };

        store.save_write_audit_log(&first).await.unwrap();
        store.save_write_audit_log(&second).await.unwrap();
        store.save_write_audit_log(&other).await.unwrap();

        assert_eq!(
            store.list_write_audit_log(source_a, 100).await.unwrap(),
            vec![second.clone(), first.clone()]
        );
        assert_eq!(
            store.list_write_audit_log(source_a, 1).await.unwrap(),
            vec![second.clone()]
        );
        assert_eq!(
            store.list_write_audit_log(source_b, 100).await.unwrap(),
            vec![other.clone()]
        );

        assert_eq!(store.clear_write_audit_log(source_a).await.unwrap(), 2);
        assert!(
            store
                .list_write_audit_log(source_a, 100)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store.list_write_audit_log(source_b, 100).await.unwrap(),
            vec![other]
        );
    }

    #[tokio::test]
    async fn enforces_500_entry_retention_per_source_in_write_audit_log() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_a = Uuid::new_v4();
        let source_b = Uuid::new_v4();

        let other = WriteAuditLogEntry {
            id: Uuid::new_v4(),
            source_id: source_b,
            executed_at: "2026-12-01T00:00:00Z".into(),
            operation_kind: WriteAuditOperationKind::WriteSql,
            risk_level: WriteAuditRiskLevel::Medium,
            summary: "Other source".into(),
            statement_preview: None,
            rows_affected: Some(1),
            duration_ms: 1,
            status: WriteAuditStatus::Cancelled,
            error_message: None,
        };
        store.save_write_audit_log(&other).await.unwrap();

        for idx in 0_u32..505 {
            let entry = WriteAuditLogEntry {
                id: Uuid::new_v4(),
                source_id: source_a,
                executed_at: format!("2026-12-01T00:{:02}:{:02}Z", idx / 60, idx % 60),
                operation_kind: WriteAuditOperationKind::MysqlEventDdl,
                risk_level: WriteAuditRiskLevel::Medium,
                summary: format!("Entry {idx}"),
                statement_preview: None,
                rows_affected: None,
                duration_ms: u64::from(idx),
                status: WriteAuditStatus::Succeeded,
                error_message: None,
            };
            store.save_write_audit_log(&entry).await.unwrap();
        }

        let listed = store.list_write_audit_log(source_a, 600).await.unwrap();
        assert_eq!(listed.len(), 500);
        assert_eq!(listed[0].summary, "Entry 504");
        assert_eq!(listed[499].summary, "Entry 5");
        assert_eq!(
            store.list_write_audit_log(source_b, 10).await.unwrap(),
            vec![other]
        );
    }

    #[tokio::test]
    async fn cleans_up_write_audit_log_on_source_deletion_and_factory_reset() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_a = Uuid::new_v4();
        let source_b = Uuid::new_v4();
        store.save_data_source(&profile(source_a)).await.unwrap();
        store.save_data_source(&profile(source_b)).await.unwrap();

        let make_entry = |source_id| WriteAuditLogEntry {
            id: Uuid::new_v4(),
            source_id,
            executed_at: "2026-12-01T10:00:00Z".into(),
            operation_kind: WriteAuditOperationKind::NetworkTableSave,
            risk_level: WriteAuditRiskLevel::Medium,
            summary: "Table orders: +1 / ~0 / -0".into(),
            statement_preview: None,
            rows_affected: Some(1),
            duration_ms: 10,
            status: WriteAuditStatus::Succeeded,
            error_message: None,
        };
        store
            .save_write_audit_log(&make_entry(source_a))
            .await
            .unwrap();
        store
            .save_write_audit_log(&make_entry(source_b))
            .await
            .unwrap();

        store
            .delete_source_data(source_a, true, false, false)
            .await
            .unwrap();
        assert!(
            store
                .list_write_audit_log(source_a, 10)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store
                .list_write_audit_log(source_b, 10)
                .await
                .unwrap()
                .len(),
            1
        );

        store.factory_reset().await.unwrap();
        assert!(
            store
                .list_write_audit_log(source_b, 10)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn migrates_v9_database_to_v10_and_creates_write_audit_log() {
        let root = std::env::temp_dir().join(format!("nodalstudio-v9-to-v10-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");

        // Initialize a current store, then roll back its user_version to 9 and drop write_audit_log.
        let initial = LocalSnapshotStore::open_path(&database).await.unwrap();
        let source_id = Uuid::new_v4();
        let saved_profile = profile(source_id);
        initial.save_data_source(&saved_profile).await.unwrap();
        sqlx::query("DROP TABLE write_audit_log")
            .execute(&initial.pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM local_schema_migrations WHERE version >= 10")
            .execute(&initial.pool)
            .await
            .unwrap();
        sqlx::query("PRAGMA user_version = 9")
            .execute(&initial.pool)
            .await
            .unwrap();
        initial.close().await;

        let migrated = LocalSnapshotStore::open_path(&database).await.unwrap();
        let version = sqlx::query_scalar::<_, i64>("PRAGMA user_version")
            .fetch_one(&migrated.pool)
            .await
            .unwrap();
        assert_eq!(version, LOCAL_SCHEMA_VERSION);
        assert!(database.with_extension("pre-v9.bak").exists());
        assert_eq!(
            migrated.get_data_source(source_id).await.unwrap(),
            Some(saved_profile)
        );

        let entry = WriteAuditLogEntry {
            id: Uuid::new_v4(),
            source_id,
            executed_at: "2026-12-02T10:00:00Z".into(),
            operation_kind: WriteAuditOperationKind::SchemaDdl,
            risk_level: WriteAuditRiskLevel::Medium,
            summary: "Migrated store audit".into(),
            statement_preview: Some("CREATE TABLE t (id INT)".into()),
            rows_affected: None,
            duration_ms: 5,
            status: WriteAuditStatus::Succeeded,
            error_message: None,
        };
        migrated.save_write_audit_log(&entry).await.unwrap();
        assert_eq!(
            migrated.list_write_audit_log(source_id, 10).await.unwrap(),
            vec![entry]
        );
        migrated.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn persists_view_ddl_and_routine_ddl_write_audit_kinds() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source_id = Uuid::new_v4();
        store.save_data_source(&profile(source_id)).await.unwrap();

        let view_entry = WriteAuditLogEntry {
            id: Uuid::new_v4(),
            source_id,
            executed_at: "2026-12-03T10:00:00Z".into(),
            operation_kind: WriteAuditOperationKind::ViewDdl,
            risk_level: WriteAuditRiskLevel::Medium,
            summary: "Create view public.active_users".into(),
            statement_preview: Some("CREATE VIEW \"public\".\"active_users\" AS SELECT 1".into()),
            rows_affected: None,
            duration_ms: 12,
            status: WriteAuditStatus::Succeeded,
            error_message: None,
        };
        let routine_entry = WriteAuditLogEntry {
            id: Uuid::new_v4(),
            source_id,
            executed_at: "2026-12-03T10:01:00Z".into(),
            operation_kind: WriteAuditOperationKind::RoutineDdl,
            risk_level: WriteAuditRiskLevel::High,
            summary: "Drop function public.calc_tax".into(),
            statement_preview: Some("DROP FUNCTION \"public\".\"calc_tax\"(integer)".into()),
            rows_affected: None,
            duration_ms: 8,
            status: WriteAuditStatus::Succeeded,
            error_message: None,
        };
        store.save_write_audit_log(&view_entry).await.unwrap();
        store.save_write_audit_log(&routine_entry).await.unwrap();

        let logs = store.list_write_audit_log(source_id, 10).await.unwrap();
        assert_eq!(logs, vec![routine_entry, view_entry]);
        assert_eq!(WriteAuditOperationKind::ViewDdl.as_str(), "viewDdl");
        assert_eq!(WriteAuditOperationKind::RoutineDdl.as_str(), "routineDdl");
    }

    #[tokio::test]
    async fn wal_enabled_for_local_file_db_and_memory_db_stays_safe() {
        let memory = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let mem_mode: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(&memory.pool)
            .await
            .unwrap();
        assert_eq!(mem_mode.to_ascii_lowercase(), "memory");
        memory.close().await;

        let root = std::env::temp_dir().join(format!("nodalstudio-wal-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");
        let file_store = LocalSnapshotStore::open_path(&database).await.unwrap();
        let file_mode: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(&file_store.pool)
            .await
            .unwrap();
        assert_eq!(file_mode.to_ascii_lowercase(), "wal");
        file_store.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn v14_copy_upgrades_to_v15_with_vacuum_into_backup_and_concurrent_access() {
        let root = std::env::temp_dir().join(format!("nodalstudio-v14-to-v15-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");

        // Build a simulated v14 fixture database in an isolated temp dir.
        let initial = LocalSnapshotStore::open_path(&database).await.unwrap();
        let source_id = Uuid::new_v4();
        let saved_profile = profile(source_id);
        initial.save_data_source(&saved_profile).await.unwrap();
        sqlx::query("DROP VIEW IF EXISTS local_lead_permits")
            .execute(&initial.pool)
            .await
            .unwrap();
        sqlx::query(
            "CREATE VIEW local_lead_permits AS SELECT l.repo, l.task_id, l.plan, l.version FROM local_lead_requests l",
        )
        .execute(&initial.pool)
        .await
        .unwrap();
        sqlx::query("DROP TABLE IF EXISTS local_lead_idempotency")
            .execute(&initial.pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM local_schema_migrations WHERE version >= 15")
            .execute(&initial.pool)
            .await
            .unwrap();
        sqlx::query("PRAGMA user_version = 14")
            .execute(&initial.pool)
            .await
            .unwrap();
        initial.close().await;

        // Upgrade via open_path: creates verified VACUUM INTO pre-v14.bak and upgrades atomically to v15.
        let upgraded = LocalSnapshotStore::open_path(&database).await.unwrap();
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&upgraded.pool)
            .await
            .unwrap();
        assert_eq!(version, LOCAL_SCHEMA_VERSION);
        let backup = database.with_extension("pre-v14.bak");
        assert!(backup.exists());
        let backup_pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&backup)
                    .read_only(true),
            )
            .await
            .unwrap();
        let backup_check: String = sqlx::query_scalar("PRAGMA quick_check")
            .fetch_one(&backup_pool)
            .await
            .unwrap();
        let backup_version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&backup_pool)
            .await
            .unwrap();
        backup_pool.close().await;
        assert_eq!(backup_check, "ok");
        assert_eq!(backup_version, 14);

        let view_sql: String = sqlx::query_scalar(
            "SELECT sql FROM sqlite_master WHERE type='view' AND name='local_lead_permits'",
        )
        .fetch_one(&upgraded.pool)
        .await
        .unwrap();
        assert!(view_sql.contains("worktree_identity"));

        // Concurrent second handle on WAL database succeeds.
        let second = LocalSnapshotStore::open_path(&database).await.unwrap();
        let (a, b) = tokio::join!(
            upgraded.get_data_source(source_id),
            second.get_data_source(source_id)
        );
        assert_eq!(a.unwrap(), Some(saved_profile.clone()));
        assert_eq!(b.unwrap(), Some(saved_profile));

        second.close().await;
        upgraded.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn failed_migration_rolls_back_user_version_and_schema_atomically() {
        let root = std::env::temp_dir().join(format!("nodalstudio-rollback-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");

        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&database)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
        sqlx::query("CREATE TABLE local_lead_permits (id INTEGER PRIMARY KEY)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("PRAGMA user_version = 14")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;

        // DROP VIEW IF EXISTS local_lead_permits fails because a TABLE of that name exists;
        // the entire BEGIN IMMEDIATE migration transaction must roll back cleanly to version 14.
        assert!(LocalSnapshotStore::open_path(&database).await.is_err());

        let verify = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&database)
                    .read_only(true),
            )
            .await
            .unwrap();
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&verify)
            .await
            .unwrap();
        let has_idempotency: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_lead_idempotency')",
        )
        .fetch_one(&verify)
        .await
        .unwrap();
        verify.close().await;
        assert_eq!(version, 14);
        assert!(!has_idempotency);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn factory_reset_clears_local_pipeline_policy_and_p0_tables() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        store
            .set_pipeline_policy(
                "repo",
                &pipeline_store::PipelinePolicy {
                    revision: 0,
                    autonomy: Some("L3".into()),
                    rollout: "verify".into(),
                },
            )
            .await
            .unwrap();
        store
            .record_lead_idempotency("repo", "req-reset", "hash", "{}")
            .await
            .unwrap();
        store
            .save_requirement_snapshot(&lead_requests::RequirementSnapshotRecord {
                id: Uuid::new_v4().to_string(),
                repo_key: "repo".into(),
                repository_id: Some("repo-phys".into()),
                topic: Uuid::new_v4().to_string(),
                revision: 1,
                source_ids_json: "[]".into(),
                payload_json: "{}".into(),
                digest: "abc".into(),
                schema_version: 1,
                created_at: 1,
            })
            .await
            .unwrap();
        assert!(store.storage_usage().await.unwrap().settings_bytes > 0);
        store.factory_reset().await.unwrap();
        assert_eq!(store.pipeline_policy("repo").await.unwrap().revision, 0);
        assert!(
            store
                .lookup_lead_idempotency("repo", "req-reset", "hash")
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn upgrades_non_empty_v0_database_with_verified_pre_v0_backup() {
        let root = std::env::temp_dir().join(format!("nodalstudio-v0-backup-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");

        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&database)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
        sqlx::query("CREATE TABLE legacy_marker (id TEXT PRIMARY KEY)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO legacy_marker VALUES ('kept')")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;

        let store = LocalSnapshotStore::open_path(&database).await.unwrap();
        let backup = database.with_extension("pre-v0.bak");
        assert!(backup.exists());
        assert!(LocalSnapshotStore::verify_backup_integrity(&backup).await);
        let backup_pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&backup)
                    .read_only(true),
            )
            .await
            .unwrap();
        let marker: String = sqlx::query_scalar("SELECT id FROM legacy_marker")
            .fetch_one(&backup_pool)
            .await
            .unwrap();
        backup_pool.close().await;
        assert_eq!(marker, "kept");
        store.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn does_not_trust_corrupt_existing_backup_and_captures_uncheckpointed_wal() {
        let root = std::env::temp_dir().join(format!("nodalstudio-corrupt-bak-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");

        let initial = LocalSnapshotStore::open_path(&database).await.unwrap();
        let source_id = Uuid::new_v4();
        let saved_profile = profile(source_id);
        initial.save_data_source(&saved_profile).await.unwrap();
        sqlx::query("PRAGMA user_version = 14")
            .execute(&initial.pool)
            .await
            .unwrap();
        // Keep initial handle open while a corrupt pre-v14.bak already exists on disk.
        let corrupt_backup = database.with_extension("pre-v14.bak");
        std::fs::write(&corrupt_backup, b"not a valid sqlite database").unwrap();
        initial.close().await;

        let (a, b) = tokio::join!(
            LocalSnapshotStore::open_path(&database),
            LocalSnapshotStore::open_path(&database)
        );
        let store_a = a.unwrap();
        let store_b = b.unwrap();
        // Corrupt file was not blindly trusted; at least one verified sibling pre-v14.*.bak exists.
        let mut verified_siblings = 0;
        for entry in std::fs::read_dir(&root).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("local.pre-v14.bak.")
                && std::path::Path::new(&name)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("bak"))
            {
                assert!(LocalSnapshotStore::verify_backup_integrity(&entry.path()).await);
                verified_siblings += 1;
            }
        }
        assert!(verified_siblings >= 1);
        assert_eq!(
            store_a.get_data_source(source_id).await.unwrap(),
            Some(saved_profile)
        );
        store_b.close().await;
        store_a.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }
}
