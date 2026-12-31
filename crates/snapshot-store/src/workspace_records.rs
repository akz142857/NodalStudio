use serde::{Deserialize, Serialize};
use sqlx::{Sqlite, SqliteConnection, Transaction};
use uuid::Uuid;

use crate::{LocalSnapshotStore, SnapshotStoreError};

/// Unified sync-ready record stored in `workspace_records`.
///
/// Serves personal cross-device sync (UI preferences, saved queries, SQL drafts,
/// Preflight reviews, Code review notes & line comments, and Agent workspace records)
/// while pre-provisioning `workspace_id`, `owner_id`, `visibility`, `version`,
/// `deleted_at`, and `external_ref_json` for future team collaboration and GitHub sync.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRecord {
    pub id: String,
    pub entity_type: String,
    pub scope_key: String,
    pub record_key: String,
    pub workspace_id: String,
    pub owner_id: String,
    pub visibility: String,
    pub status: String,
    pub version: i64,
    pub payload_json: String,
    pub external_ref_json: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
}

/// Input for creating or updating a record in `workspace_records`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertWorkspaceRecord {
    pub id: Option<String>,
    pub entity_type: String,
    pub scope_key: String,
    pub record_key: String,
    pub workspace_id: Option<String>,
    pub owner_id: Option<String>,
    pub visibility: Option<String>,
    pub status: Option<String>,
    pub payload_json: String,
    pub external_ref_json: Option<String>,
}

pub(crate) async fn ensure_workspace_records_schema(
    conn: &mut sqlx::SqliteConnection,
) -> Result<(), SnapshotStoreError> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS workspace_records (
            id TEXT PRIMARY KEY NOT NULL,
            entity_type TEXT NOT NULL,
            scope_key TEXT NOT NULL,
            record_key TEXT NOT NULL,
            workspace_id TEXT NOT NULL DEFAULT 'personal',
            owner_id TEXT NOT NULL DEFAULT 'local',
            visibility TEXT NOT NULL DEFAULT 'personal',
            status TEXT NOT NULL DEFAULT 'open',
            version INTEGER NOT NULL DEFAULT 1,
            payload_json TEXT NOT NULL,
            external_ref_json TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT,
            UNIQUE(entity_type, scope_key, record_key, workspace_id)
        )",
    )
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_workspace_records_lookup
         ON workspace_records (entity_type, scope_key, deleted_at)",
    )
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_workspace_records_sync
         ON workspace_records (workspace_id, updated_at)",
    )
    .execute(&mut *conn)
    .await?;

    Ok(())
}

type WorkspaceRecordRow = (
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    i64,
    String,
    Option<String>,
    String,
    String,
    Option<String>,
);

fn row_to_record(row: WorkspaceRecordRow) -> WorkspaceRecord {
    WorkspaceRecord {
        id: row.0,
        entity_type: row.1,
        scope_key: row.2,
        record_key: row.3,
        workspace_id: row.4,
        owner_id: row.5,
        visibility: row.6,
        status: row.7,
        version: row.8,
        payload_json: row.9,
        external_ref_json: row.10,
        created_at: row.11,
        updated_at: row.12,
        deleted_at: row.13,
    }
}

impl LocalSnapshotStore {
    /// A missing row identifies an installation which has never been reset.
    ///
    /// # Errors
    /// Returns any error reading the local reset state.
    pub async fn workspace_reset_generation(&self) -> Result<Option<String>, SnapshotStoreError> {
        Ok(
            sqlx::query_scalar("SELECT generation FROM local_reset_state WHERE id = 1")
                .fetch_optional(&self.pool)
                .await?,
        )
    }

    // Acquire the writer slot before checking. A concurrent reset either
    // clears this write afterwards, or commits first and makes the check fail.
    pub(super) async fn webview_write(
        &self,
        generation: Option<&str>,
    ) -> Result<Transaction<'static, Sqlite>, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let current: Option<String> =
            sqlx::query_scalar("SELECT generation FROM local_reset_state WHERE id = 1")
                .fetch_optional(&mut *tx)
                .await?;
        if current.as_deref() != generation {
            return Err(SnapshotStoreError::StaleWorkspace);
        }
        Ok(tx)
    }

    /// Writes a record only if the originating `WebView` is still current.
    ///
    /// # Errors
    /// Rejects pre-reset writes and propagates database errors.
    pub async fn upsert_webview_record(
        &self,
        input: &UpsertWorkspaceRecord,
        generation: Option<&str>,
    ) -> Result<WorkspaceRecord, SnapshotStoreError> {
        let mut tx = self.webview_write(generation).await?;
        let row = Self::upsert_record_in(&mut tx, input).await?;
        tx.commit().await?;
        Ok(row)
    }

    /// Migrates cached records only from the current `WebView` generation.
    ///
    /// # Errors
    /// Rejects pre-reset batches and propagates database errors.
    pub async fn batch_upsert_webview_records(
        &self,
        inputs: &[UpsertWorkspaceRecord],
        generation: Option<&str>,
    ) -> Result<usize, SnapshotStoreError> {
        let tx = self.webview_write(generation).await?;
        Self::write_workspace_records(tx, inputs, None).await
    }

    /// Refuses a late deletion targeting a record recreated after reset.
    ///
    /// # Errors
    /// Rejects pre-reset deletions and propagates database errors.
    pub async fn delete_webview_record(
        &self,
        entity_type: &str,
        scope_key: &str,
        record_key: &str,
        workspace_id: Option<&str>,
        generation: Option<&str>,
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.webview_write(generation).await?;
        let deleted =
            Self::delete_record_in(&mut tx, entity_type, scope_key, record_key, workspace_id)
                .await?;
        tx.commit().await?;
        Ok(deleted)
    }

    /// Loads the personal task used by the local runner and handoff commands.
    /// Same-key team records must never supply a local execution binding.
    ///
    /// # Errors
    /// Returns a database error if the record cannot be read.
    pub async fn agent_task_payload(
        &self,
        repo_key: &str,
        task_id: &str,
        include_resolved: bool,
    ) -> Result<Option<String>, SnapshotStoreError> {
        Ok(sqlx::query_scalar(
            "SELECT payload_json FROM workspace_records
             WHERE entity_type='agent_task' AND scope_key=? AND record_key=?
               AND workspace_id='personal' AND deleted_at IS NULL AND (? OR status='open')",
        )
        .bind(repo_key)
        .bind(task_id)
        .bind(include_resolved)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Clears only the checkout of the exact personal, completed task inspected
    /// before PR cleanup. A concurrent task revision or rebind wins.
    ///
    /// # Errors
    /// Returns an error if the conditional write fails.
    pub async fn detach_completed_task_checkout(
        &self,
        repo_key: &str,
        record_id: &str,
        version: i64,
        path: &str,
    ) -> Result<bool, SnapshotStoreError> {
        let result = sqlx::query(
            "UPDATE workspace_records SET version=version+1, updated_at=?1,
             payload_json=json_set(payload_json,'$.deviceWorktreePath',NULL,'$.updatedAt',?1)
             WHERE id=?2 AND entity_type='agent_task' AND scope_key=?3 AND version=?4
               AND workspace_id='personal' AND status='resolved' AND deleted_at IS NULL
               AND json_extract(payload_json,'$.stage')='done'
               AND json_extract(payload_json,'$.deviceWorktreePath')=?5",
        )
        .bind(chrono::Utc::now().to_rfc3339())
        .bind(record_id)
        .bind(repo_key)
        .bind(version)
        .bind(path)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    /// Lists records in `workspace_records`, optionally filtered by `entity_type` and `scope_key`.
    ///
    /// # Errors
    /// Returns any `SQLite` query error.
    pub async fn list_workspace_records(
        &self,
        entity_type: Option<&str>,
        scope_key: Option<&str>,
        include_deleted: bool,
    ) -> Result<Vec<WorkspaceRecord>, SnapshotStoreError> {
        let rows = sqlx::query_as::<_, WorkspaceRecordRow>(
            "SELECT id, entity_type, scope_key, record_key, workspace_id, owner_id, visibility,
                    status, version, payload_json, external_ref_json, created_at, updated_at, deleted_at
             FROM workspace_records
             WHERE (?1 IS NULL OR entity_type = ?1)
               AND (?2 IS NULL OR scope_key = ?2)
               AND (?3 = 1 OR deleted_at IS NULL)
             ORDER BY updated_at ASC, id ASC",
        )
        .bind(entity_type)
        .bind(scope_key)
        .bind(i64::from(include_deleted))
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(row_to_record).collect())
    }

    /// Inserts or updates a single workspace record, incrementing `version` on conflict.
    ///
    /// # Errors
    /// Returns any `SQLite` write error.
    pub async fn upsert_workspace_record(
        &self,
        input: &UpsertWorkspaceRecord,
    ) -> Result<WorkspaceRecord, SnapshotStoreError> {
        let mut conn = self.pool.acquire().await?;
        Self::upsert_record_in(&mut conn, input).await
    }

    async fn upsert_record_in(
        conn: &mut SqliteConnection,
        input: &UpsertWorkspaceRecord,
    ) -> Result<WorkspaceRecord, SnapshotStoreError> {
        let now = chrono::Utc::now().to_rfc3339();
        let id = input
            .id
            .clone()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let workspace_id = input
            .workspace_id
            .as_deref()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or("personal");
        let owner_id = input
            .owner_id
            .as_deref()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or("local");
        let visibility = input
            .visibility
            .as_deref()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or("personal");
        let status = input
            .status
            .as_deref()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or("open");

        let clear_external_ref = input.external_ref_json.as_deref() == Some("");
        let external_ref_param = input.external_ref_json.as_deref().filter(|s| !s.is_empty());

        let row: WorkspaceRecordRow = sqlx::query_as(
            "INSERT INTO workspace_records (
                id, entity_type, scope_key, record_key, workspace_id, owner_id, visibility,
                status, version, payload_json, external_ref_json, created_at, updated_at, deleted_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL)
             ON CONFLICT (entity_type, scope_key, record_key, workspace_id) DO UPDATE SET
                owner_id = excluded.owner_id,
                visibility = excluded.visibility,
                status = excluded.status,
                version = workspace_records.version + 1,
                payload_json = excluded.payload_json,
                external_ref_json = CASE
                    WHEN ? THEN NULL
                    ELSE COALESCE(excluded.external_ref_json, workspace_records.external_ref_json)
                END,
                updated_at = excluded.updated_at,
                deleted_at = NULL
             RETURNING id, entity_type, scope_key, record_key, workspace_id, owner_id, visibility,
                       status, version, payload_json, external_ref_json, created_at, updated_at, deleted_at",
        )
        .bind(&id)
        .bind(&input.entity_type)
        .bind(&input.scope_key)
        .bind(&input.record_key)
        .bind(workspace_id)
        .bind(owner_id)
        .bind(visibility)
        .bind(status)
        .bind(&input.payload_json)
        .bind(external_ref_param)
        .bind(&now)
        .bind(&now)
        .bind(clear_external_ref)
        .fetch_one(conn)
        .await?;

        Ok(row_to_record(row))
    }

    /// Upserts a batch of workspace records inside a single transaction.
    ///
    /// # Errors
    /// Returns any `SQLite` transaction or write error.
    pub async fn batch_upsert_workspace_records(
        &self,
        inputs: &[UpsertWorkspaceRecord],
    ) -> Result<usize, SnapshotStoreError> {
        Self::write_workspace_records(self.pool.begin().await?, inputs, None).await
    }

    /// Saves personal alias edges and atomically tombstones a replaced edge.
    ///
    /// # Errors
    /// Returns any `SQLite` write error.
    pub async fn write_search_aliases(
        &self,
        inputs: &[UpsertWorkspaceRecord],
        replaced: Option<(&str, &str)>,
    ) -> Result<usize, SnapshotStoreError> {
        Self::write_workspace_records(self.pool.begin().await?, inputs, replaced).await
    }

    async fn write_workspace_records(
        mut tx: Transaction<'_, Sqlite>,
        inputs: &[UpsertWorkspaceRecord],
        replaced: Option<(&str, &str)>,
    ) -> Result<usize, SnapshotStoreError> {
        let now = chrono::Utc::now().to_rfc3339();
        for input in inputs {
            let id = input
                .id
                .clone()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            let workspace_id = input
                .workspace_id
                .as_deref()
                .filter(|v| !v.trim().is_empty())
                .unwrap_or("personal");
            let owner_id = input
                .owner_id
                .as_deref()
                .filter(|v| !v.trim().is_empty())
                .unwrap_or("local");
            let visibility = input
                .visibility
                .as_deref()
                .filter(|v| !v.trim().is_empty())
                .unwrap_or("personal");
            let status = input
                .status
                .as_deref()
                .filter(|v| !v.trim().is_empty())
                .unwrap_or("open");

            let clear_external_ref = input.external_ref_json.as_deref() == Some("");
            let external_ref_param = input.external_ref_json.as_deref().filter(|s| !s.is_empty());

            sqlx::query(
                "INSERT INTO workspace_records (
                    id, entity_type, scope_key, record_key, workspace_id, owner_id, visibility,
                    status, version, payload_json, external_ref_json, created_at, updated_at, deleted_at
                 )
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL)
                 ON CONFLICT (entity_type, scope_key, record_key, workspace_id) DO UPDATE SET
                    owner_id = excluded.owner_id,
                    visibility = excluded.visibility,
                    status = excluded.status,
                    version = workspace_records.version + 1,
                    payload_json = excluded.payload_json,
                    external_ref_json = CASE
                        WHEN ? THEN NULL
                        ELSE COALESCE(excluded.external_ref_json, workspace_records.external_ref_json)
                    END,
                    updated_at = excluded.updated_at,
                    deleted_at = NULL",
            )
            .bind(&id)
            .bind(&input.entity_type)
            .bind(&input.scope_key)
            .bind(&input.record_key)
            .bind(workspace_id)
            .bind(owner_id)
            .bind(visibility)
            .bind(status)
            .bind(&input.payload_json)
            .bind(external_ref_param)
            .bind(&now)
            .bind(&now)
            .bind(clear_external_ref)
            .execute(&mut *tx)
            .await?;
        }
        if let Some((scope, key)) = replaced {
            sqlx::query(
                "UPDATE workspace_records SET deleted_at = ?1, updated_at = ?1, version = version + 1
                 WHERE entity_type = 'search_alias' AND scope_key = ?2 AND record_key = ?3
                   AND workspace_id = 'personal' AND visibility = 'personal' AND deleted_at IS NULL",
            )
            .bind(&now)
            .bind(scope)
            .bind(key)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(inputs.len())
    }

    /// Lists active personal aliases for one data source scope.
    ///
    /// # Errors
    /// Returns any `SQLite` query error.
    pub async fn list_personal_search_aliases(
        &self,
        scope: &str,
    ) -> Result<Vec<WorkspaceRecord>, SnapshotStoreError> {
        let rows = sqlx::query_as::<_, WorkspaceRecordRow>(
            "SELECT id, entity_type, scope_key, record_key, workspace_id, owner_id, visibility,
                    status, version, payload_json, external_ref_json, created_at, updated_at, deleted_at
             FROM workspace_records
             WHERE entity_type = 'search_alias' AND scope_key = ? AND workspace_id = 'personal'
               AND visibility = 'personal' AND deleted_at IS NULL
             ORDER BY created_at ASC, id ASC",
        ).bind(scope).fetch_all(&self.pool).await?;
        Ok(rows.into_iter().map(row_to_record).collect())
    }

    /// Rebinds the local `SQLite` aliases when a portable source identity is assigned.
    ///
    /// # Errors
    /// Returns any `SQLite` write error.
    pub async fn rebind_personal_search_aliases(
        &self,
        from: &str,
        to: &str,
    ) -> Result<(), SnapshotStoreError> {
        if from == to {
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "DELETE FROM workspace_records
             WHERE entity_type = 'search_alias' AND scope_key = ?1
               AND workspace_id = 'personal' AND visibility = 'personal'
               AND deleted_at IS NOT NULL
               AND record_key IN (
                   SELECT record_key FROM workspace_records
                   WHERE entity_type = 'search_alias' AND scope_key = ?2
                     AND workspace_id = 'personal' AND visibility = 'personal'
                     AND deleted_at IS NULL
               )",
        )
        .bind(to)
        .bind(from)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE OR IGNORE workspace_records SET scope_key = ?1
             WHERE entity_type = 'search_alias' AND scope_key = ?2 AND workspace_id = 'personal' AND visibility = 'personal'",
        )
        .bind(to)
        .bind(from)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "DELETE FROM workspace_records
             WHERE entity_type = 'search_alias' AND scope_key = ? AND workspace_id = 'personal' AND visibility = 'personal'",
        )
        .bind(from)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Upserts a synced workspace record preserving its exact remote `version`, `updated_at`,
    /// `status`, and `deleted_at` tombstone for idempotent multi-device LWW convergence.
    ///
    /// # Errors
    /// Returns any `SQLite` write error.
    pub async fn merge_synced_workspace_record(
        &self,
        record: &WorkspaceRecord,
    ) -> Result<(), SnapshotStoreError> {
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
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Soft-deletes a workspace record so offline deletions can sync cleanly.
    ///
    /// # Errors
    /// Returns any `SQLite` write error.
    pub async fn delete_workspace_record(
        &self,
        entity_type: &str,
        scope_key: &str,
        record_key: &str,
        workspace_id: Option<&str>,
    ) -> Result<bool, SnapshotStoreError> {
        let mut conn = self.pool.acquire().await?;
        Self::delete_record_in(&mut conn, entity_type, scope_key, record_key, workspace_id).await
    }

    async fn delete_record_in(
        conn: &mut SqliteConnection,
        entity_type: &str,
        scope_key: &str,
        record_key: &str,
        workspace_id: Option<&str>,
    ) -> Result<bool, SnapshotStoreError> {
        let now = chrono::Utc::now().to_rfc3339();
        let workspace_id = workspace_id
            .filter(|v| !v.trim().is_empty())
            .unwrap_or("personal");
        let result = sqlx::query(
            "UPDATE workspace_records
             SET deleted_at = ?, updated_at = ?, version = version + 1
             WHERE entity_type = ? AND scope_key = ? AND record_key = ? AND workspace_id = ? AND deleted_at IS NULL",
        )
        .bind(&now)
        .bind(&now)
        .bind(entity_type)
        .bind(scope_key)
        .bind(record_key)
        .bind(workspace_id)
        .execute(conn)
        .await?;
        Ok(result.rows_affected() > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cache_entry(entity: &str) -> UpsertWorkspaceRecord {
        UpsertWorkspaceRecord {
            id: None,
            entity_type: entity.into(),
            scope_key: "repo".into(),
            record_key: "record".into(),
            workspace_id: None,
            owner_id: None,
            visibility: None,
            status: None,
            payload_json: "[]".into(),
            external_ref_json: None,
        }
    }

    #[tokio::test]
    async fn v21_upgrade_allows_legacy_migration_and_rollback_keeps_the_generation() {
        let root = std::env::temp_dir().join(format!("nodal-webview-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let path = root.join("local.sqlite");
        let rows = [
            "code_review_line_comment",
            "preflight_review",
            "query_draft",
        ]
        .map(cache_entry);
        let old = LocalSnapshotStore::open_path(&path).await.unwrap();
        old.upsert_workspace_record(&rows[0]).await.unwrap();
        for statement in [
            "DROP TABLE local_reset_state",
            "DROP TRIGGER block_pending_credential_restore",
            "DROP TABLE pending_credential_deletions",
            "DROP TABLE github_pending_token_deletions",
            "DROP TABLE github_credential_accounts",
            "DELETE FROM local_schema_migrations WHERE version >= 22",
            "PRAGMA user_version = 21",
        ] {
            sqlx::query(statement).execute(&old.pool).await.unwrap();
        }
        old.close().await;
        let store = LocalSnapshotStore::open_path(&path).await.unwrap();
        assert!(path.with_extension("pre-v21.bak").exists());
        assert_eq!(store.workspace_reset_generation().await.unwrap(), None);
        assert_eq!(
            store
                .batch_upsert_webview_records(&rows[1..], None)
                .await
                .unwrap(),
            2
        );
        sqlx::query("CREATE TRIGGER fail_reset BEFORE DELETE ON workspace_records BEGIN SELECT RAISE(ABORT, 'rollback'); END")
            .execute(&store.pool).await.unwrap();
        assert!(store.factory_reset().await.is_err());
        assert_eq!(store.workspace_reset_generation().await.unwrap(), None);
        assert_eq!(
            store
                .list_workspace_records(None, None, false)
                .await
                .unwrap()
                .len(),
            3
        );
        store.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn stale_webview_writes_are_rejected_after_restart_and_another_reset() {
        let root = std::env::temp_dir().join(format!("nodal-stale-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let path = root.join("local.sqlite");
        let rows = [
            "code_review_line_comment",
            "preflight_review",
            "query_draft",
        ]
        .map(cache_entry);
        let store = LocalSnapshotStore::open_path(&path).await.unwrap();
        store
            .batch_upsert_webview_records(&rows, None)
            .await
            .unwrap();
        store.factory_reset().await.unwrap();
        let first = store.workspace_reset_generation().await.unwrap().unwrap();
        store.close().await;

        let store = LocalSnapshotStore::open_path(&path).await.unwrap();
        assert_eq!(
            store.workspace_reset_generation().await.unwrap().as_ref(),
            Some(&first)
        );
        assert!(
            store
                .list_workspace_records(None, None, true)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(matches!(
            store.batch_upsert_webview_records(&rows, None).await,
            Err(SnapshotStoreError::StaleWorkspace)
        ));
        store
            .upsert_webview_record(&rows[0], Some(&first))
            .await
            .unwrap();
        store.factory_reset().await.unwrap();
        let next = store.workspace_reset_generation().await.unwrap().unwrap();
        assert_ne!(next, first);
        assert_eq!(
            store
                .batch_upsert_webview_records(&rows, Some(&next))
                .await
                .unwrap(),
            3
        );
        let expected = store
            .list_workspace_records(None, None, true)
            .await
            .unwrap();
        for stale in [None, Some(first.as_str())] {
            assert!(matches!(
                store.upsert_webview_record(&rows[0], stale).await,
                Err(SnapshotStoreError::StaleWorkspace)
            ));
            assert!(matches!(
                store.batch_upsert_webview_records(&rows, stale).await,
                Err(SnapshotStoreError::StaleWorkspace)
            ));
            assert!(matches!(
                store
                    .delete_webview_record("query_draft", "repo", "record", None, stale)
                    .await,
                Err(SnapshotStoreError::StaleWorkspace)
            ));
        }
        assert_eq!(
            store
                .list_workspace_records(None, None, true)
                .await
                .unwrap(),
            expected
        );
        assert!(
            store
                .delete_webview_record("query_draft", "repo", "record", None, Some(&next))
                .await
                .unwrap()
        );
        store.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn reset_clears_a_webview_write_that_already_owns_the_writer_lock() {
        let root = std::env::temp_dir().join(format!("nodal-writer-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let store = LocalSnapshotStore::open_path(root.join("local.sqlite"))
            .await
            .unwrap();
        let mut tx = store.webview_write(None).await.unwrap();
        LocalSnapshotStore::upsert_record_in(&mut tx, &cache_entry("preflight_review"))
            .await
            .unwrap();
        let reset = store.factory_reset();
        tokio::pin!(reset);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(30), &mut reset)
                .await
                .is_err()
        );
        tx.commit().await.unwrap();
        reset.await.unwrap();
        assert!(
            store
                .list_workspace_records(None, None, true)
                .await
                .unwrap()
                .is_empty()
        );
        store.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn closeout_detaches_only_the_exact_completed_checkout() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        sqlx::query("INSERT INTO workspace_records
            (id,entity_type,scope_key,record_key,workspace_id,payload_json,status,version,created_at,updated_at)
            VALUES('id','agent_task','repo','task','personal',
                json_object('stage','done','deviceWorktreePath','/tree','goal','orders'),'resolved',4,'1','1')")
            .execute(&store.pool).await.unwrap();
        for (repo, version, path) in [
            ("other", 4, "/tree"),
            ("repo", 3, "/tree"),
            ("repo", 4, "/different"),
        ] {
            assert!(
                !store
                    .detach_completed_task_checkout(repo, "id", version, path)
                    .await
                    .unwrap()
            );
        }
        assert!(
            store
                .detach_completed_task_checkout("repo", "id", 4, "/tree")
                .await
                .unwrap()
        );
        let json = store
            .agent_task_payload("repo", "task", true)
            .await
            .unwrap()
            .unwrap();
        let saved: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(saved["deviceWorktreePath"].is_null());
        assert_eq!(saved["goal"], "orders");
        assert_eq!(saved["stage"], "done");
    }

    #[tokio::test]
    async fn local_task_binding_is_personal_and_respects_deletion_and_status() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        sqlx::query("INSERT INTO workspace_records
            (id,entity_type,scope_key,record_key,workspace_id,payload_json,status,created_at,updated_at,deleted_at) VALUES
            ('a','agent_task','repo','task','team','team','open','1','1',NULL),
            ('b','agent_task','repo','task','personal','personal','resolved','2','2',NULL),
            ('c','agent_task','other','task','personal','other','open','1','1',NULL),
            ('d','agent_task','repo','deleted','personal','gone','open','1','1','3')")
            .execute(&store.pool).await.unwrap();
        assert!(
            store
                .agent_task_payload("repo", "task", false)
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            store
                .agent_task_payload("repo", "task", true)
                .await
                .unwrap()
                .as_deref(),
            Some("personal")
        );
        assert!(
            store
                .agent_task_payload("repo", "deleted", true)
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            store
                .agent_task_payload("other", "task", false)
                .await
                .unwrap()
                .as_deref(),
            Some("other")
        );
    }

    #[tokio::test]
    #[ignore = "local task binding benchmark"]
    async fn benchmark_agent_task_binding() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        for count in [50, 1000] {
            sqlx::query("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<?)
                INSERT INTO workspace_records (id,entity_type,scope_key,record_key,payload_json,created_at,updated_at)
                SELECT x,'agent_task','repo','task'||x,json_object('goal',hex(zeroblob(512)),'id',x),'1','1' FROM n")
                .bind(count).execute(&store.pool).await.unwrap();
            let id = format!("task{count}");
            let mut times = [Vec::new(), Vec::new()];
            for round in 0..52 {
                let mut data = [None, None];
                for mode in [round % 2, 1 - round % 2] {
                    let start = std::time::Instant::now();
                    data[mode] = if mode == 0 {
                        store
                            .list_workspace_records(Some("agent_task"), Some("repo"), false)
                            .await
                            .unwrap()
                            .into_iter()
                            .find(|row| row.record_key == id && row.status == "open")
                            .map(|row| row.payload_json)
                    } else {
                        store.agent_task_payload("repo", &id, false).await.unwrap()
                    };
                    if round >= 2 {
                        times[mode].push(start.elapsed().as_micros());
                    }
                }
                assert!(data[0].is_some());
                assert_eq!(data[0], data[1]);
            }
            for samples in &mut times {
                samples.sort_unstable();
            }
            eprintln!(
                "tasks={count} old p50/p95={} / {} us, new={} / {} us",
                times[0][24], times[0][47], times[1][24], times[1][47]
            );
            sqlx::query("DELETE FROM workspace_records")
                .execute(&store.pool)
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn personal_alias_edges_coexist_rebind_and_remain_separate_from_team_records() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let edge = |key: &str, workspace: &str| UpsertWorkspaceRecord {
            id: None,
            entity_type: "search_alias".into(),
            scope_key: "db:sqlite:local".into(),
            record_key: key.into(),
            workspace_id: Some(workspace.into()),
            owner_id: None,
            visibility: Some(workspace.into()),
            status: None,
            payload_json: "{}".into(),
            external_ref_json: None,
        };
        store
            .write_search_aliases(
                &[
                    edge("alias:table-a", "personal"),
                    edge("alias:table-b", "personal"),
                ],
                None,
            )
            .await
            .unwrap();
        store
            .upsert_workspace_record(&edge("alias:table-c", "team"))
            .await
            .unwrap();
        assert_eq!(
            store
                .list_personal_search_aliases("db:sqlite:local")
                .await
                .unwrap()
                .len(),
            2
        );
        store
            .rebind_personal_search_aliases("db:sqlite:local", "db:sqlite:portable")
            .await
            .unwrap();
        let remaining = store
            .list_personal_search_aliases("db:sqlite:portable")
            .await
            .unwrap();
        assert_eq!(remaining.len(), 2);
        assert!(
            store
                .list_personal_search_aliases("db:sqlite:local")
                .await
                .unwrap()
                .is_empty()
        );
        store
            .write_search_aliases(&[], Some(("db:sqlite:portable", "alias:table-a")))
            .await
            .unwrap();
        let remaining = store
            .list_personal_search_aliases("db:sqlite:portable")
            .await
            .unwrap();
        assert_eq!(remaining[0].record_key, "alias:table-b");
        store
            .delete_source_data_with_aliases(
                Uuid::new_v4(),
                true,
                false,
                false,
                &["db:sqlite:portable".into()],
            )
            .await
            .unwrap();
        assert!(
            store
                .list_personal_search_aliases("db:sqlite:portable")
                .await
                .unwrap()
                .is_empty()
        );
        let untouched = store
            .list_workspace_records(Some("search_alias"), None, true)
            .await
            .unwrap();
        assert_eq!(untouched.len(), 1);
        assert_eq!(untouched[0].workspace_id, "team");
    }

    #[tokio::test]
    async fn rebind_personal_search_aliases_is_noop_for_same_scope_and_overwrites_target_tombstones()
     {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let make = |scope: &str, key: &str, payload: &str| UpsertWorkspaceRecord {
            id: None,
            entity_type: "search_alias".into(),
            scope_key: scope.into(),
            record_key: key.into(),
            workspace_id: Some("personal".into()),
            owner_id: None,
            visibility: Some("personal".into()),
            status: None,
            payload_json: payload.into(),
            external_ref_json: None,
        };
        store
            .write_search_aliases(
                &[
                    make("db:sqlite:local", "k-tombstoned", r#"{"from":"active"}"#),
                    make("db:sqlite:local", "k-conflict", r#"{"from":"loses"}"#),
                ],
                None,
            )
            .await
            .unwrap();
        // Self-rebind must not wipe existing aliases.
        store
            .rebind_personal_search_aliases("db:sqlite:local", "db:sqlite:local")
            .await
            .unwrap();
        assert_eq!(
            store
                .list_personal_search_aliases("db:sqlite:local")
                .await
                .unwrap()
                .len(),
            2
        );

        // Target has a soft-deleted tombstone for `k-tombstoned` and an active row for `k-conflict`.
        store
            .write_search_aliases(
                &[
                    make("db:sqlite:portable", "k-tombstoned", r#"{"to":"old"}"#),
                    make("db:sqlite:portable", "k-conflict", r#"{"to":"wins"}"#),
                ],
                None,
            )
            .await
            .unwrap();
        store
            .write_search_aliases(&[], Some(("db:sqlite:portable", "k-tombstoned")))
            .await
            .unwrap();

        store
            .rebind_personal_search_aliases("db:sqlite:local", "db:sqlite:portable")
            .await
            .unwrap();

        assert!(
            store
                .list_personal_search_aliases("db:sqlite:local")
                .await
                .unwrap()
                .is_empty()
        );
        let portable = store
            .list_personal_search_aliases("db:sqlite:portable")
            .await
            .unwrap();
        assert_eq!(portable.len(), 2);
        let tombstoned = portable
            .iter()
            .find(|r| r.record_key == "k-tombstoned")
            .expect("active row from source should replace target tombstone");
        assert_eq!(tombstoned.payload_json, r#"{"from":"active"}"#);
        let conflict = portable
            .iter()
            .find(|r| r.record_key == "k-conflict")
            .expect("existing active row in target should be preserved");
        assert_eq!(conflict.payload_json, r#"{"to":"wins"}"#);
    }

    #[tokio::test]
    async fn upserts_lists_and_soft_deletes_workspace_records() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let first = store
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                entity_type: "saved_query".into(),
                scope_key: "source-1".into(),
                record_key: "q-1".into(),
                workspace_id: None,
                owner_id: None,
                visibility: None,
                status: None,
                payload_json: r#"{"name":"Orders","sql":"SELECT 1"}"#.into(),
                external_ref_json: None,
            })
            .await
            .unwrap();
        assert_eq!(first.version, 1);
        assert_eq!(first.workspace_id, "personal");
        assert_eq!(first.status, "open");
        assert!(first.deleted_at.is_none());

        let updated = store
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                entity_type: "saved_query".into(),
                scope_key: "source-1".into(),
                record_key: "q-1".into(),
                workspace_id: None,
                owner_id: None,
                visibility: Some("team".into()),
                status: Some("committed".into()),
                payload_json: r#"{"name":"Orders v2","sql":"SELECT 2"}"#.into(),
                external_ref_json: Some(r#"{"githubPr":42}"#.into()),
            })
            .await
            .unwrap();
        assert_eq!(updated.id, first.id);
        assert_eq!(updated.version, 2);
        assert_eq!(updated.visibility, "team");
        assert_eq!(updated.status, "committed");
        assert_eq!(
            updated.external_ref_json.as_deref(),
            Some(r#"{"githubPr":42}"#)
        );

        let listed = store
            .list_workspace_records(Some("saved_query"), Some("source-1"), false)
            .await
            .unwrap();
        assert_eq!(listed.len(), 1);

        assert!(
            store
                .delete_workspace_record("saved_query", "source-1", "q-1", None)
                .await
                .unwrap()
        );
        assert!(
            store
                .list_workspace_records(Some("saved_query"), Some("source-1"), false)
                .await
                .unwrap()
                .is_empty()
        );
        let with_deleted = store
            .list_workspace_records(Some("saved_query"), Some("source-1"), true)
            .await
            .unwrap();
        assert_eq!(with_deleted.len(), 1);
        assert_eq!(with_deleted[0].version, 3);
        assert!(with_deleted[0].deleted_at.is_some());
    }
}
