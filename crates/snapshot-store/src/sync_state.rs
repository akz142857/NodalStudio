//! Structured local persistence for entity-level folder sync state, applied batches,
//! tombstones, and pending conflict/security review items, committed in a single `SQLite` transaction.
use chrono::Utc;
use schema_model::{DataSourceProfile, LogicalRelationship};
use semantic_model::SavedView;
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqliteConnection};
use uuid::Uuid;

use crate::{LocalSnapshotStore, SnapshotStoreError, WorkspaceRecord};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSyncEntityState {
    pub entity_kind: String,
    pub entity_id: String,
    pub local_ref_id: Option<String>,
    pub base_rev_id: Option<String>,
    pub base_hlc: Option<String>,
    pub base_payload_json: Option<String>,
    pub base_deleted: bool,
    pub head_rev_id: Option<String>,
    pub head_hlc: Option<String>,
    pub tombstone_at: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAppliedBatch {
    pub batch_id: String,
    pub library_id: String,
    pub key_epoch: i64,
    pub kind: String,
    pub applied_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredPendingReview {
    pub review_id: String,
    pub entity_kind: String,
    pub entity_id: String,
    pub payload_json: String,
    pub created_at: String,
}

/// All `SQLite` mutations for a single sync pull/apply/resolution cycle, committed atomically.
#[derive(Debug, Default)]
pub struct SyncTransactionBatch {
    pub binding_json: Option<String>,
    pub added_profiles: Vec<DataSourceProfile>,
    pub updated_profiles: Vec<DataSourceProfile>,
    pub deleted_profile_ids: Vec<Uuid>,
    pub saved_views: Vec<SavedView>,
    pub deleted_views: Vec<(Uuid, Uuid)>,
    pub saved_relationships: Vec<LogicalRelationship>,
    pub deleted_relationships: Vec<(Uuid, Uuid)>,
    pub merged_workspace_records: Vec<WorkspaceRecord>,
    pub upsert_entity_states: Vec<StoredSyncEntityState>,
    pub delete_entity_states: Vec<(String, String)>,
    pub applied_batches: Vec<StoredAppliedBatch>,
    pub prune_applied_batches: Vec<String>,
    pub upsert_pending_reviews: Vec<StoredPendingReview>,
    pub delete_pending_review_ids: Vec<String>,
}

pub(crate) async fn ensure_sync_state_schema(
    conn: &mut SqliteConnection,
) -> Result<(), SnapshotStoreError> {
    sqlx::query(
        r"
        CREATE TABLE IF NOT EXISTS sync_folder_binding (
            singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
            payload_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        ",
    )
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        r"
        CREATE TABLE IF NOT EXISTS sync_entity_state (
            entity_kind TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            local_ref_id TEXT,
            base_rev_id TEXT,
            base_hlc TEXT,
            base_payload_json TEXT,
            base_deleted INTEGER NOT NULL DEFAULT 0,
            head_rev_id TEXT,
            head_hlc TEXT,
            tombstone_at TEXT,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (entity_kind, entity_id)
        )
        ",
    )
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        r"
        CREATE TABLE IF NOT EXISTS sync_applied_batches (
            batch_id TEXT PRIMARY KEY NOT NULL,
            library_id TEXT NOT NULL,
            key_epoch INTEGER NOT NULL,
            kind TEXT NOT NULL,
            applied_at TEXT NOT NULL
        )
        ",
    )
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        r"
        CREATE TABLE IF NOT EXISTS sync_pending_reviews (
            review_id TEXT PRIMARY KEY NOT NULL,
            entity_kind TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE (entity_kind, entity_id)
        )
        ",
    )
    .execute(&mut *conn)
    .await?;

    Ok(())
}

impl LocalSnapshotStore {
    /// Loads the persisted folder sync binding JSON (if connected).
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails.
    pub async fn load_sync_folder_binding(&self) -> Result<Option<String>, SnapshotStoreError> {
        Ok(sqlx::query_scalar(
            "SELECT payload_json FROM sync_folder_binding WHERE singleton_id = 1",
        )
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Saves or updates the folder sync binding JSON.
    ///
    /// # Errors
    /// Returns an error when `SQLite` write fails.
    pub async fn save_sync_folder_binding(
        &self,
        payload_json: &str,
    ) -> Result<(), SnapshotStoreError> {
        let now = Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO sync_folder_binding (singleton_id, payload_json, updated_at)
             VALUES (1, ?, ?)
             ON CONFLICT(singleton_id) DO UPDATE SET
                payload_json = excluded.payload_json,
                updated_at = excluded.updated_at",
        )
        .bind(payload_json)
        .bind(&now)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Lists all persisted per-entity sync baselines.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails.
    pub async fn list_sync_entity_states(
        &self,
    ) -> Result<Vec<StoredSyncEntityState>, SnapshotStoreError> {
        let rows = sqlx::query(
            "SELECT entity_kind, entity_id, local_ref_id, base_rev_id, base_hlc,
                    base_payload_json, base_deleted, head_rev_id, head_hlc, tombstone_at, updated_at
             FROM sync_entity_state
             ORDER BY entity_kind, entity_id",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|row| StoredSyncEntityState {
                entity_kind: row.get("entity_kind"),
                entity_id: row.get("entity_id"),
                local_ref_id: row.get("local_ref_id"),
                base_rev_id: row.get("base_rev_id"),
                base_hlc: row.get("base_hlc"),
                base_payload_json: row.get("base_payload_json"),
                base_deleted: row.get::<i64, _>("base_deleted") != 0,
                head_rev_id: row.get("head_rev_id"),
                head_hlc: row.get("head_hlc"),
                tombstone_at: row.get("tombstone_at"),
                updated_at: row.get("updated_at"),
            })
            .collect())
    }

    /// Lists applied batch / checkpoint records for a given library and epoch (if specified).
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails.
    pub async fn list_sync_applied_batches_for_epoch(
        &self,
        library_id: &str,
        key_epoch: i64,
    ) -> Result<Vec<StoredAppliedBatch>, SnapshotStoreError> {
        let rows = sqlx::query(
            "SELECT batch_id, library_id, key_epoch, kind, applied_at
             FROM sync_applied_batches
             WHERE library_id = ? AND key_epoch = ?
             ORDER BY applied_at ASC",
        )
        .bind(library_id)
        .bind(key_epoch)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|row| StoredAppliedBatch {
                batch_id: row.get("batch_id"),
                library_id: row.get("library_id"),
                key_epoch: row.get("key_epoch"),
                kind: row.get("kind"),
                applied_at: row.get("applied_at"),
            })
            .collect())
    }

    /// Prunes applied batch rows from epochs strictly older than `active_epoch`.
    ///
    /// # Errors
    /// Returns an error when `SQLite` delete fails.
    pub async fn prune_sync_applied_batches_before_epoch(
        &self,
        library_id: &str,
        active_epoch: i64,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query("DELETE FROM sync_applied_batches WHERE library_id = ? AND key_epoch < ?")
            .bind(library_id)
            .bind(active_epoch)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Lists all applied batch / checkpoint records for a given library.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails.
    pub async fn list_sync_applied_batches(
        &self,
        library_id: &str,
    ) -> Result<Vec<StoredAppliedBatch>, SnapshotStoreError> {
        let rows = sqlx::query(
            "SELECT batch_id, library_id, key_epoch, kind, applied_at
             FROM sync_applied_batches
             WHERE library_id = ?
             ORDER BY applied_at ASC",
        )
        .bind(library_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|row| StoredAppliedBatch {
                batch_id: row.get("batch_id"),
                library_id: row.get("library_id"),
                key_epoch: row.get("key_epoch"),
                kind: row.get("kind"),
                applied_at: row.get("applied_at"),
            })
            .collect())
    }

    /// Lists all persisted pending conflict / security boundary review items.
    ///
    /// # Errors
    /// Returns an error when `SQLite` access fails.
    pub async fn list_sync_pending_reviews(
        &self,
    ) -> Result<Vec<StoredPendingReview>, SnapshotStoreError> {
        let rows = sqlx::query(
            "SELECT review_id, entity_kind, entity_id, payload_json, created_at
             FROM sync_pending_reviews
             ORDER BY created_at ASC, review_id ASC",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|row| StoredPendingReview {
                review_id: row.get("review_id"),
                entity_kind: row.get("entity_kind"),
                entity_id: row.get("entity_id"),
                payload_json: row.get("payload_json"),
                created_at: row.get("created_at"),
            })
            .collect())
    }

    /// Clears all folder sync metadata tables (used on disconnect/unbind without touching user data).
    ///
    /// # Errors
    /// Returns an error when the transaction fails.
    pub async fn clear_sync_folder_state(&self) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        for stmt in [
            "DELETE FROM sync_folder_binding",
            "DELETE FROM sync_entity_state",
            "DELETE FROM sync_applied_batches",
            "DELETE FROM sync_pending_reviews",
            "DELETE FROM app_settings WHERE settings_key = 'connection-folder'",
        ] {
            sqlx::query(stmt).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Removes only the legacy v1.7.10 `app_settings['connection-folder']` row after migrating
    /// to `sync_folder_binding`.
    ///
    /// # Errors
    /// Returns an error when the `SQLite` statement fails.
    pub async fn clear_legacy_connection_folder_state(&self) -> Result<(), SnapshotStoreError> {
        sqlx::query("DELETE FROM app_settings WHERE settings_key = 'connection-folder'")
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Atomically applies all `SQLite` business mutations and sync cursor updates in a single
    /// `BEGIN IMMEDIATE` transaction so partial failures can never advance cursors silently.
    ///
    /// # Errors
    /// Returns an error when serialization or any `SQLite` statement fails (rolling back all changes).
    #[allow(clippy::too_many_lines)]
    pub async fn apply_sync_transaction(
        &self,
        batch: &SyncTransactionBatch,
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().to_rfc3339();

        Self::insert_connection_profiles_in(&mut tx, &batch.added_profiles).await?;

        for profile in &batch.updated_profiles {
            Self::save_profile_in(&mut tx, profile).await?;
            crate::knowledge::states_in(&mut tx, profile.id).await?;
        }

        for profile_id in &batch.deleted_profile_ids {
            let source = profile_id.to_string();
            for stmt in [
                "DELETE FROM saved_views WHERE source_id = ?",
                "DELETE FROM canvas_layouts WHERE source_id = ?",
                "DELETE FROM logical_relationships WHERE source_id = ?",
                "DELETE FROM write_audit_log WHERE source_id = ?",
                "DELETE FROM data_source_settings WHERE source_id = ?",
                "DELETE FROM data_sources WHERE id = ?",
            ] {
                sqlx::query(stmt).bind(&source).execute(&mut *tx).await?;
            }
        }

        for view in &batch.saved_views {
            sqlx::query(
                r"
                INSERT INTO saved_views (id, source_id, updated_at, payload_json)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    source_id = excluded.source_id,
                    updated_at = excluded.updated_at,
                    payload_json = excluded.payload_json
                ",
            )
            .bind(view.id.to_string())
            .bind(view.source_id.to_string())
            .bind(view.updated_at.to_rfc3339())
            .bind(serde_json::to_string(view)?)
            .execute(&mut *tx)
            .await?;
        }

        for (source_id, view_id) in &batch.deleted_views {
            sqlx::query("DELETE FROM saved_views WHERE source_id = ? AND id = ?")
                .bind(source_id.to_string())
                .bind(view_id.to_string())
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM canvas_layouts WHERE source_id = ? AND layout_key = ?")
                .bind(source_id.to_string())
                .bind(view_id.to_string())
                .execute(&mut *tx)
                .await?;
        }

        for rel in &batch.saved_relationships {
            let rel_key = rel.relationship_key();
            // Prevent UNIQUE(source_id, relationship_key) collision when two devices independently
            // created the same logical relationship under different UUIDs.
            sqlx::query(
                "DELETE FROM logical_relationships
                 WHERE source_id = ? AND relationship_key = ? AND id != ?",
            )
            .bind(rel.source_id.to_string())
            .bind(&rel_key)
            .bind(rel.id.to_string())
            .execute(&mut *tx)
            .await?;
            sqlx::query(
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
                ",
            )
            .bind(rel.id.to_string())
            .bind(rel.source_id.to_string())
            .bind(&rel_key)
            .bind(format!("{:?}", rel.status).to_lowercase())
            .bind(rel.updated_at.to_rfc3339())
            .bind(serde_json::to_string(rel)?)
            .execute(&mut *tx)
            .await?;
        }

        for (source_id, rel_id) in &batch.deleted_relationships {
            sqlx::query("DELETE FROM logical_relationships WHERE source_id = ? AND id = ?")
                .bind(source_id.to_string())
                .bind(rel_id.to_string())
                .execute(&mut *tx)
                .await?;
        }

        for record in &batch.merged_workspace_records {
            let id = if record.id.trim().is_empty() {
                Uuid::new_v4().to_string()
            } else {
                record.id.clone()
            };
            sqlx::query(
                "INSERT INTO workspace_records (
                    id, entity_type, scope_key, record_key, workspace_id, owner_id, visibility,
                    status, version, payload_json, external_ref_json, created_at, updated_at, deleted_at
                 )
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (entity_type, scope_key, record_key, workspace_id) DO UPDATE SET
                    owner_id = excluded.owner_id,
                    visibility = excluded.visibility,
                    status = excluded.status,
                    version = excluded.version,
                    payload_json = excluded.payload_json,
                    external_ref_json = excluded.external_ref_json,
                    updated_at = excluded.updated_at,
                    deleted_at = excluded.deleted_at",
            )
            .bind(&id)
            .bind(&record.entity_type)
            .bind(&record.scope_key)
            .bind(&record.record_key)
            .bind(&record.workspace_id)
            .bind(&record.owner_id)
            .bind(&record.visibility)
            .bind(&record.status)
            .bind(record.version)
            .bind(&record.payload_json)
            .bind(&record.external_ref_json)
            .bind(&record.created_at)
            .bind(&record.updated_at)
            .bind(&record.deleted_at)
            .execute(&mut *tx)
            .await?;
        }

        for state in &batch.upsert_entity_states {
            sqlx::query(
                "INSERT INTO sync_entity_state (
                    entity_kind, entity_id, local_ref_id, base_rev_id, base_hlc,
                    base_payload_json, base_deleted, head_rev_id, head_hlc, tombstone_at, updated_at
                 )
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (entity_kind, entity_id) DO UPDATE SET
                    local_ref_id = excluded.local_ref_id,
                    base_rev_id = excluded.base_rev_id,
                    base_hlc = excluded.base_hlc,
                    base_payload_json = excluded.base_payload_json,
                    base_deleted = excluded.base_deleted,
                    head_rev_id = excluded.head_rev_id,
                    head_hlc = excluded.head_hlc,
                    tombstone_at = excluded.tombstone_at,
                    updated_at = excluded.updated_at",
            )
            .bind(&state.entity_kind)
            .bind(&state.entity_id)
            .bind(&state.local_ref_id)
            .bind(&state.base_rev_id)
            .bind(&state.base_hlc)
            .bind(&state.base_payload_json)
            .bind(i64::from(state.base_deleted))
            .bind(&state.head_rev_id)
            .bind(&state.head_hlc)
            .bind(&state.tombstone_at)
            .bind(&state.updated_at)
            .execute(&mut *tx)
            .await?;
        }

        for (kind, entity_id) in &batch.delete_entity_states {
            sqlx::query("DELETE FROM sync_entity_state WHERE entity_kind = ? AND entity_id = ?")
                .bind(kind)
                .bind(entity_id)
                .execute(&mut *tx)
                .await?;
        }

        for applied in &batch.applied_batches {
            sqlx::query(
                "INSERT OR IGNORE INTO sync_applied_batches (batch_id, library_id, key_epoch, kind, applied_at)
                 VALUES (?, ?, ?, ?, ?)",
            )
            .bind(&applied.batch_id)
            .bind(&applied.library_id)
            .bind(applied.key_epoch)
            .bind(&applied.kind)
            .bind(&applied.applied_at)
            .execute(&mut *tx)
            .await?;
        }

        for batch_id in &batch.prune_applied_batches {
            sqlx::query("DELETE FROM sync_applied_batches WHERE batch_id = ?")
                .bind(batch_id)
                .execute(&mut *tx)
                .await?;
        }

        for review in &batch.upsert_pending_reviews {
            sqlx::query(
                "INSERT INTO sync_pending_reviews (review_id, entity_kind, entity_id, payload_json, created_at)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT (entity_kind, entity_id) DO UPDATE SET
                    review_id = excluded.review_id,
                    payload_json = excluded.payload_json,
                    created_at = excluded.created_at",
            )
            .bind(&review.review_id)
            .bind(&review.entity_kind)
            .bind(&review.entity_id)
            .bind(&review.payload_json)
            .bind(&review.created_at)
            .execute(&mut *tx)
            .await?;
        }

        for review_id in &batch.delete_pending_review_ids {
            sqlx::query("DELETE FROM sync_pending_reviews WHERE review_id = ?")
                .bind(review_id)
                .execute(&mut *tx)
                .await?;
        }

        if let Some(binding_json) = &batch.binding_json {
            sqlx::query(
                "INSERT INTO sync_folder_binding (singleton_id, payload_json, updated_at)
                 VALUES (1, ?, ?)
                 ON CONFLICT(singleton_id) DO UPDATE SET
                    payload_json = excluded.payload_json,
                    updated_at = excluded.updated_at",
            )
            .bind(binding_json)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
        }

        tx.commit().await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use schema_model::{ConnectionSecurity, DatabaseType, ObjectKey, SslMode};

    #[tokio::test]
    async fn applies_profiles_views_reviews_and_sync_state_in_one_atomic_transaction() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let now = Utc::now();
        let profile = DataSourceProfile {
            server_source_id: None,
            environment: None,
            read_only_lock: false,
            id: Uuid::new_v4(),
            display_name: "Synced DB".into(),
            host: "db.example".into(),
            port: 5432,
            database: "app".into(),
            username: "reader".into(),
            database_type: DatabaseType::PostgreSql,
            ssl_mode: SslMode::VerifyFull,
            sqlite: None,
            connection_sync: None,
            security: ConnectionSecurity::default(),
            created_at: now,
            updated_at: now,
        };
        let view = SavedView {
            id: Uuid::new_v4(),
            source_id: profile.id,
            name: "Core".into(),
            root_table_keys: vec![ObjectKey::table("public", "users")],
            relationship_depth: 1,
            updated_at: now,
        };
        let mut tx_batch = SyncTransactionBatch {
            binding_json: Some(r#"{"library":"abc"}"#.into()),
            added_profiles: vec![profile.clone()],
            saved_views: vec![view.clone()],
            upsert_entity_states: vec![StoredSyncEntityState {
                entity_kind: "connection".into(),
                entity_id: profile.id.to_string(),
                local_ref_id: Some(profile.id.to_string()),
                base_rev_id: Some(Uuid::new_v4().to_string()),
                base_hlc: Some("0000000000000001-00000000-00000000000000000000000000000001".into()),
                base_payload_json: Some("{}".into()),
                base_deleted: false,
                head_rev_id: None,
                head_hlc: None,
                tombstone_at: None,
                updated_at: now.to_rfc3339(),
            }],
            applied_batches: vec![StoredAppliedBatch {
                batch_id: "b1".into(),
                library_id: "lib1".into(),
                key_epoch: 1,
                kind: "delta".into(),
                applied_at: now.to_rfc3339(),
            }],
            upsert_pending_reviews: vec![StoredPendingReview {
                review_id: "r1".into(),
                entity_kind: "ssh_host".into(),
                entity_id: "h1".into(),
                payload_json: r#"{"reason":"securityBoundary"}"#.into(),
                created_at: now.to_rfc3339(),
            }],
            ..SyncTransactionBatch::default()
        };

        store.apply_sync_transaction(&tx_batch).await.unwrap();
        assert_eq!(store.list_data_sources().await.unwrap().len(), 1);
        assert_eq!(store.list_views(profile.id).await.unwrap().len(), 1);
        assert_eq!(store.list_sync_entity_states().await.unwrap().len(), 1);
        assert_eq!(
            store.list_sync_applied_batches("lib1").await.unwrap().len(),
            1
        );
        assert_eq!(store.list_sync_pending_reviews().await.unwrap().len(), 1);
        assert_eq!(
            store.load_sync_folder_binding().await.unwrap().as_deref(),
            Some(r#"{"library":"abc"}"#)
        );

        // Verify rollback when inserting a duplicate profile ID fails inside the transaction.
        tx_batch.binding_json = Some(r#"{"library":"should-not-commit"}"#.into());
        assert!(store.apply_sync_transaction(&tx_batch).await.is_err());
        assert_eq!(
            store.load_sync_folder_binding().await.unwrap().as_deref(),
            Some(r#"{"library":"abc"}"#)
        );

        // Disconnect clears sync metadata but preserves user data sources and views.
        store.clear_sync_folder_state().await.unwrap();
        assert!(store.load_sync_folder_binding().await.unwrap().is_none());
        assert!(store.list_sync_entity_states().await.unwrap().is_empty());
        assert!(store.list_sync_pending_reviews().await.unwrap().is_empty());
        assert_eq!(store.list_data_sources().await.unwrap().len(), 1);
        assert_eq!(store.list_views(profile.id).await.unwrap().len(), 1);
    }
}
