use serde::{Deserialize, Serialize};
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
        .fetch_one(&self.pool)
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
        self.write_workspace_records(inputs, None).await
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
        self.write_workspace_records(inputs, replaced).await
    }

    async fn write_workspace_records(
        &self,
        inputs: &[UpsertWorkspaceRecord],
        replaced: Option<(&str, &str)>,
    ) -> Result<usize, SnapshotStoreError> {
        if inputs.is_empty() && replaced.is_none() {
            return Ok(0);
        }
        let now = chrono::Utc::now().to_rfc3339();
        let mut tx = self.pool.begin().await?;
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
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
