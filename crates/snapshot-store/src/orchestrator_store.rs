//! Purely local `SQLite` persistence for multi-agent orchestrator plans and artifacts.
//!
//! Intentionally excluded from `workspace_records` and `sync-engine` so local Git HEADs,
//! worktree paths, human approval flags, and private GitHub task prompts never leak
//! across devices or accept forged inbound approvals.

use std::cmp::Ordering;

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqliteConnection};

use crate::{LocalSnapshotStore, SnapshotStoreError};

pub const MAX_PLANS_PER_REPO: i64 = 50;
pub const MAX_ARTIFACTS_PER_REPO: i64 = 50;
pub const MAX_ARTIFACTS_GLOBAL: i64 = 200;
pub const ARTIFACT_RETENTION_DAYS: i64 = 30;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredOrchestratorPlanRow {
    pub id: String,
    pub repo_key: String,
    pub worktree_path: String,
    pub status: String,
    pub payload_json: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredOrchestratorArtifactRow {
    pub id: String,
    pub repo_key: String,
    pub plan_id: Option<String>,
    pub step_id: Option<String>,
    pub delegation_id: String,
    pub payload_json: String,
    pub content_bytes: i64,
    pub created_at: String,
}

fn plan_version(payload: &str) -> u64 {
    #[derive(Deserialize)]
    struct Revision {
        #[serde(default)]
        version: u64,
    }

    serde_json::from_str::<Revision>(payload).map_or(0, |revision| revision.version)
}

fn supersedes_plan_snapshot(
    payload_json: &str,
    updated_at: &str,
    saved_payload: &str,
    saved_updated_at: &str,
    saved_status: &str,
) -> bool {
    match plan_version(payload_json).cmp(&plan_version(saved_payload)) {
        Ordering::Greater => true,
        Ordering::Less => false,
        Ordering::Equal => {
            let updated_at = DateTime::parse_from_rfc3339(updated_at).ok();
            let saved_updated_at = DateTime::parse_from_rfc3339(saved_updated_at).ok();
            updated_at > saved_updated_at
                || (updated_at == saved_updated_at
                    && !matches!(saved_status, "accepted" | "blocked" | "needs_changes"))
        }
    }
}

pub(crate) async fn ensure_orchestrator_tables(
    conn: &mut SqliteConnection,
) -> Result<(), SnapshotStoreError> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS local_orchestrator_plans (
            id TEXT PRIMARY KEY NOT NULL,
            repo_key TEXT NOT NULL,
            worktree_path TEXT NOT NULL,
            status TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )",
    )
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_local_orch_plans_repo_updated
         ON local_orchestrator_plans (repo_key, updated_at DESC)",
    )
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS local_orchestrator_artifacts (
            id TEXT PRIMARY KEY NOT NULL,
            repo_key TEXT NOT NULL,
            plan_id TEXT,
            step_id TEXT,
            delegation_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            content_bytes INTEGER NOT NULL,
            created_at TEXT NOT NULL
        )",
    )
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_local_orch_artifacts_repo_created
         ON local_orchestrator_artifacts (repo_key, created_at DESC)",
    )
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_local_orch_artifacts_created
         ON local_orchestrator_artifacts (created_at DESC)",
    )
    .execute(&mut *conn)
    .await?;

    Ok(())
}

impl LocalSnapshotStore {
    /// Persists the latest orchestrator plan snapshot and enforces per-repo retention limits.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` persistence fails.
    #[allow(clippy::too_many_arguments, clippy::too_many_lines)]
    pub async fn upsert_orchestrator_plan(
        &self,
        id: &str,
        repo_key: &str,
        worktree_path: &str,
        status: &str,
        payload_json: &str,
        created_at: &str,
        updated_at: &str,
    ) -> Result<(), SnapshotStoreError> {
        // Serialize the comparison and update across connections, including out-of-order saves.
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let saved = sqlx::query_as::<_, (String, String, String)>(
            "SELECT payload_json, updated_at, status FROM local_orchestrator_plans WHERE id = ?1",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((saved_payload, saved_updated_at, saved_status)) = saved
            && !supersedes_plan_snapshot(
                payload_json,
                updated_at,
                &saved_payload,
                &saved_updated_at,
                &saved_status,
            )
        {
            tx.commit().await?;
            return Ok(());
        }
        sqlx::query(
            "INSERT INTO local_orchestrator_plans (
                id, repo_key, worktree_path, status, payload_json, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT (id) DO UPDATE SET
                repo_key = excluded.repo_key,
                worktree_path = excluded.worktree_path,
                status = excluded.status,
                payload_json = excluded.payload_json,
                updated_at = excluded.updated_at",
        )
        .bind(id)
        .bind(repo_key)
        .bind(worktree_path)
        .bind(status)
        .bind(payload_json)
        .bind(created_at)
        .bind(updated_at)
        .execute(&mut *tx)
        .await?;

        if let Ok(revision) = i64::try_from(plan_version(payload_json)) {
            crate::pipeline_store::retire_superseded_claims(&mut tx, id, revision).await?;
        }

        sqlx::query(
            "DELETE FROM local_orchestrator_plans
             WHERE repo_key = ?1
               AND NOT EXISTS (
                   SELECT 1 FROM local_pipeline_runs
                   WHERE plan_id = local_orchestrator_plans.id
                     AND (state IN ('awaiting_approval', 'queued', 'claimed', 'running')
                          OR (state = 'interrupted' AND recovered_at_ms IS NULL))
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_milestone_tasks mt
                   JOIN local_milestones m ON m.id = mt.milestone_id AND m.repo_key = mt.repo_key
                   WHERE m.cancelled = 0
                     AND mt.repo_key = local_orchestrator_plans.repo_key
                     AND mt.plan_id = local_orchestrator_plans.id
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_delivery_report_refs r
                   JOIN local_delivery_reports rep ON rep.id = r.report_id
                   WHERE rep.archived = 0
                     AND r.repo_key = local_orchestrator_plans.repo_key
                     AND r.ref_kind = 'plan'
                     AND r.ref_id = local_orchestrator_plans.id
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_lead_outbox_events oe
                   WHERE oe.repo_key = local_orchestrator_plans.repo_key
                     AND oe.plan_id = local_orchestrator_plans.id
                     AND oe.status IN ('pending', 'leased')
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_lead_assessments la
                   WHERE la.repo_key = local_orchestrator_plans.repo_key
                     AND la.plan_id = local_orchestrator_plans.id
                     AND la.status IN ('queued', 'running')
               )
               AND id NOT IN (
                   SELECT id FROM local_orchestrator_plans
                   WHERE repo_key = ?1
                   ORDER BY updated_at DESC, id DESC
                   LIMIT ?2
               )",
        )
        .bind(repo_key)
        .bind(MAX_PLANS_PER_REPO)
        .execute(&mut *tx)
        .await?;

        // Keep attempt and event history for retained plans and any run that
        // still owns a claim or requires recovery.
        sqlx::query(
            "DELETE FROM local_pipeline_plans
             WHERE repo_key = ?1
               AND NOT EXISTS (
                   SELECT 1 FROM local_orchestrator_plans
                   WHERE id = local_pipeline_plans.plan_id
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_pipeline_runs
                   WHERE plan_id = local_pipeline_plans.plan_id
                     AND plan_version = local_pipeline_plans.plan_version
                     AND (state IN ('awaiting_approval', 'queued', 'claimed', 'running')
                          OR (state = 'interrupted' AND recovered_at_ms IS NULL))
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_milestone_tasks mt
                   JOIN local_milestones m ON m.id = mt.milestone_id AND m.repo_key = mt.repo_key
                   WHERE m.cancelled = 0
                     AND mt.repo_key = local_pipeline_plans.repo_key
                     AND mt.plan_id = local_pipeline_plans.plan_id
                     AND mt.plan_version = local_pipeline_plans.plan_version
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_delivery_report_refs r
                   JOIN local_delivery_reports rep ON rep.id = r.report_id
                   WHERE rep.archived = 0
                     AND r.repo_key = local_pipeline_plans.repo_key
                     AND r.ref_kind = 'plan'
                     AND r.ref_id = local_pipeline_plans.plan_id
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_lead_outbox_events oe
                   WHERE oe.repo_key = local_pipeline_plans.repo_key
                     AND oe.plan_id = local_pipeline_plans.plan_id
                     AND oe.status IN ('pending', 'leased')
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_lead_assessments la
                   WHERE la.repo_key = local_pipeline_plans.repo_key
                     AND la.plan_id = local_pipeline_plans.plan_id
                     AND la.status IN ('queued', 'running')
               )",
        )
        .bind(repo_key)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(())
    }

    /// Loads a single locally persisted orchestrator plan by ID.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` fails.
    pub async fn get_orchestrator_plan(
        &self,
        id: &str,
    ) -> Result<Option<StoredOrchestratorPlanRow>, SnapshotStoreError> {
        let row = sqlx::query(
            "SELECT id, repo_key, worktree_path, status, payload_json, created_at, updated_at
             FROM local_orchestrator_plans
             WHERE id = ?1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;

        row.map(|r| -> Result<StoredOrchestratorPlanRow, sqlx::Error> {
            Ok(StoredOrchestratorPlanRow {
                id: r.try_get("id")?,
                repo_key: r.try_get("repo_key")?,
                worktree_path: r.try_get("worktree_path")?,
                status: r.try_get("status")?,
                payload_json: r.try_get("payload_json")?,
                created_at: r.try_get("created_at")?,
                updated_at: r.try_get("updated_at")?,
            })
        })
        .transpose()
        .map_err(SnapshotStoreError::from)
    }

    /// Lists locally persisted orchestrator plans, optionally filtered by repository key.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` fails.
    pub async fn list_orchestrator_plans(
        &self,
        repo_key: Option<&str>,
    ) -> Result<Vec<StoredOrchestratorPlanRow>, SnapshotStoreError> {
        let rows = sqlx::query(
            "SELECT id, repo_key, worktree_path, status, payload_json, created_at, updated_at
             FROM local_orchestrator_plans
             WHERE (?1 IS NULL OR repo_key = ?1)
             ORDER BY updated_at DESC, id DESC",
        )
        .bind(repo_key)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|r| -> Result<StoredOrchestratorPlanRow, sqlx::Error> {
                Ok(StoredOrchestratorPlanRow {
                    id: r.try_get("id")?,
                    repo_key: r.try_get("repo_key")?,
                    worktree_path: r.try_get("worktree_path")?,
                    status: r.try_get("status")?,
                    payload_json: r.try_get("payload_json")?,
                    created_at: r.try_get("created_at")?,
                    updated_at: r.try_get("updated_at")?,
                })
            })
            .collect::<Result<Vec<_>, _>>()
            .map_err(SnapshotStoreError::from)
    }

    /// Counts interrupted plans (0-token local awareness metric).
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` fails.
    pub async fn count_interrupted_orchestrator_plans(
        &self,
        repo_key: Option<&str>,
    ) -> Result<u64, SnapshotStoreError> {
        let row = sqlx::query(
            "SELECT COUNT(*) AS cnt
             FROM local_orchestrator_plans
             WHERE status = 'interrupted'
               AND (?1 IS NULL OR repo_key = ?1)",
        )
        .bind(repo_key)
        .fetch_one(&self.pool)
        .await?;
        let count: i64 = row.try_get("cnt")?;
        Ok(u64::try_from(count).unwrap_or(0))
    }

    /// Persists a specialist artifact locally and enforces per-repo, global, and 30-day LRU retention.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` persistence fails.
    #[allow(clippy::too_many_arguments, clippy::too_many_lines)]
    pub async fn upsert_orchestrator_artifact(
        &self,
        id: &str,
        repo_key: &str,
        plan_id: Option<&str>,
        step_id: Option<&str>,
        delegation_id: &str,
        payload_json: &str,
        created_at: &str,
    ) -> Result<(), SnapshotStoreError> {
        let content_bytes = i64::try_from(payload_json.len()).unwrap_or(i64::MAX);
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "INSERT INTO local_orchestrator_artifacts (
                id, repo_key, plan_id, step_id, delegation_id, payload_json, content_bytes, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT (id) DO UPDATE SET
                payload_json = excluded.payload_json,
                content_bytes = excluded.content_bytes",
        )
        .bind(id)
        .bind(repo_key)
        .bind(plan_id)
        .bind(step_id)
        .bind(delegation_id)
        .bind(payload_json)
        .bind(content_bytes)
        .bind(created_at)
        .execute(&mut *tx)
        .await?;

        let cutoff = (Utc::now() - Duration::days(ARTIFACT_RETENTION_DAYS)).to_rfc3339();
        sqlx::query(
            "DELETE FROM local_orchestrator_artifacts
             WHERE created_at < ?1
               AND NOT EXISTS (
                   SELECT 1 FROM local_milestone_tasks mt
                   JOIN local_milestones m ON m.id = mt.milestone_id AND m.repo_key = mt.repo_key
                   WHERE m.cancelled = 0
                     AND mt.repo_key = local_orchestrator_artifacts.repo_key
                     AND mt.plan_id IS NOT NULL
                     AND mt.plan_id = local_orchestrator_artifacts.plan_id
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_milestone_integrations mi
                   JOIN local_milestones m ON m.id = mi.milestone_id AND m.repo_key = mi.repo_key
                   WHERE m.cancelled = 0
                     AND mi.repo_key = local_orchestrator_artifacts.repo_key
                     AND mi.review_artifact_id = local_orchestrator_artifacts.id
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_delivery_report_refs r
                   JOIN local_delivery_reports rep ON rep.id = r.report_id
                   WHERE rep.archived = 0
                     AND r.repo_key = local_orchestrator_artifacts.repo_key
                     AND (
                       (r.ref_kind = 'artifact' AND r.ref_id = local_orchestrator_artifacts.id)
                       OR (r.ref_kind = 'plan' AND local_orchestrator_artifacts.plan_id IS NOT NULL AND r.ref_id = local_orchestrator_artifacts.plan_id)
                     )
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_lead_outbox_events oe
                   WHERE oe.repo_key = local_orchestrator_artifacts.repo_key
                     AND local_orchestrator_artifacts.plan_id IS NOT NULL
                     AND oe.plan_id = local_orchestrator_artifacts.plan_id
                     AND oe.status IN ('pending', 'leased')
               )",
        )
        .bind(cutoff)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "DELETE FROM local_orchestrator_artifacts
             WHERE repo_key = ?1
               AND NOT EXISTS (
                   SELECT 1 FROM local_milestone_tasks mt
                   JOIN local_milestones m ON m.id = mt.milestone_id AND m.repo_key = mt.repo_key
                   WHERE m.cancelled = 0
                     AND mt.repo_key = local_orchestrator_artifacts.repo_key
                     AND mt.plan_id IS NOT NULL
                     AND mt.plan_id = local_orchestrator_artifacts.plan_id
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_milestone_integrations mi
                   JOIN local_milestones m ON m.id = mi.milestone_id AND m.repo_key = mi.repo_key
                   WHERE m.cancelled = 0
                     AND mi.repo_key = local_orchestrator_artifacts.repo_key
                     AND mi.review_artifact_id = local_orchestrator_artifacts.id
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_delivery_report_refs r
                   JOIN local_delivery_reports rep ON rep.id = r.report_id
                   WHERE rep.archived = 0
                     AND r.repo_key = local_orchestrator_artifacts.repo_key
                     AND (
                       (r.ref_kind = 'artifact' AND r.ref_id = local_orchestrator_artifacts.id)
                       OR (r.ref_kind = 'plan' AND local_orchestrator_artifacts.plan_id IS NOT NULL AND r.ref_id = local_orchestrator_artifacts.plan_id)
                     )
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_lead_outbox_events oe
                   WHERE oe.repo_key = local_orchestrator_artifacts.repo_key
                     AND local_orchestrator_artifacts.plan_id IS NOT NULL
                     AND oe.plan_id = local_orchestrator_artifacts.plan_id
                     AND oe.status IN ('pending', 'leased')
               )
               AND id NOT IN (
                   SELECT id FROM local_orchestrator_artifacts
                   WHERE repo_key = ?1
                   ORDER BY created_at DESC, id DESC
                   LIMIT ?2
               )",
        )
        .bind(repo_key)
        .bind(MAX_ARTIFACTS_PER_REPO)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "DELETE FROM local_orchestrator_artifacts
             WHERE NOT EXISTS (
                 SELECT 1 FROM local_milestone_tasks mt
                 JOIN local_milestones m ON m.id = mt.milestone_id AND m.repo_key = mt.repo_key
                 WHERE m.cancelled = 0
                   AND mt.repo_key = local_orchestrator_artifacts.repo_key
                   AND mt.plan_id IS NOT NULL
                   AND mt.plan_id = local_orchestrator_artifacts.plan_id
             )
             AND NOT EXISTS (
                 SELECT 1 FROM local_milestone_integrations mi
                 JOIN local_milestones m ON m.id = mi.milestone_id AND m.repo_key = mi.repo_key
                 WHERE m.cancelled = 0
                   AND mi.repo_key = local_orchestrator_artifacts.repo_key
                   AND mi.review_artifact_id = local_orchestrator_artifacts.id
             )
             AND NOT EXISTS (
                 SELECT 1 FROM local_delivery_report_refs r
                 JOIN local_delivery_reports rep ON rep.id = r.report_id
                 WHERE rep.archived = 0
                   AND r.repo_key = local_orchestrator_artifacts.repo_key
                   AND (
                     (r.ref_kind = 'artifact' AND r.ref_id = local_orchestrator_artifacts.id)
                     OR (r.ref_kind = 'plan' AND local_orchestrator_artifacts.plan_id IS NOT NULL AND r.ref_id = local_orchestrator_artifacts.plan_id)
                   )
             )
             AND NOT EXISTS (
                 SELECT 1 FROM local_lead_outbox_events oe
                 WHERE oe.repo_key = local_orchestrator_artifacts.repo_key
                   AND local_orchestrator_artifacts.plan_id IS NOT NULL
                   AND oe.plan_id = local_orchestrator_artifacts.plan_id
                   AND oe.status IN ('pending', 'leased')
             )
             AND id NOT IN (
                 SELECT id FROM local_orchestrator_artifacts
                 ORDER BY created_at DESC, id DESC
                 LIMIT ?1
             )",
        )
        .bind(MAX_ARTIFACTS_GLOBAL)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(())
    }

    /// Loads a locally persisted specialist artifact by ID.
    ///
    /// # Errors
    ///
    /// Returns an error when `SQLite` fails.
    pub async fn get_orchestrator_artifact(
        &self,
        id: &str,
    ) -> Result<Option<StoredOrchestratorArtifactRow>, SnapshotStoreError> {
        let row = sqlx::query(
            "SELECT id, repo_key, plan_id, step_id, delegation_id, payload_json, content_bytes, created_at
             FROM local_orchestrator_artifacts
             WHERE id = ?1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;

        row.map(|r| -> Result<StoredOrchestratorArtifactRow, sqlx::Error> {
            Ok(StoredOrchestratorArtifactRow {
                id: r.try_get("id")?,
                repo_key: r.try_get("repo_key")?,
                plan_id: r.try_get("plan_id")?,
                step_id: r.try_get("step_id")?,
                delegation_id: r.try_get("delegation_id")?,
                payload_json: r.try_get("payload_json")?,
                content_bytes: r.try_get("content_bytes")?,
                created_at: r.try_get("created_at")?,
            })
        })
        .transpose()
        .map_err(SnapshotStoreError::from)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn older_revisions_and_delayed_snapshots_cannot_replace_the_current_plan() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let created_at = "2026-12-10T00:00:00Z";
        for (status, version, updated_at) in [
            ("blocked", 2, "2026-12-10T00:00:00.000000456Z"),
            ("in_progress", 1, "2026-12-10T00:00:01Z"),
            (
                "awaiting_approval",
                2,
                "2026-12-10T02:00:00.000000123+02:00",
            ),
            ("in_progress", 2, "2026-12-10T02:00:00.000000456+02:00"),
        ] {
            store
                .upsert_orchestrator_plan(
                    "plan_1",
                    "repo_a",
                    "/tmp/repo_a",
                    status,
                    &serde_json::json!({ "version": version, "status": status }).to_string(),
                    created_at,
                    updated_at,
                )
                .await
                .unwrap();
        }
        let latest = store
            .get_orchestrator_plan("plan_1")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.status, "blocked");
        assert_eq!(plan_version(&latest.payload_json), 2);
        assert_eq!(latest.updated_at, "2026-12-10T00:00:00.000000456Z");

        store
            .upsert_orchestrator_plan(
                "plan_1",
                "repo_a",
                "/tmp/repo_a",
                "in_progress",
                r#"{"version":3}"#,
                created_at,
                "2026-12-10T00:00:00Z",
            )
            .await
            .unwrap();
        store
            .upsert_orchestrator_plan(
                "plan_1",
                "repo_a",
                "/tmp/repo_a",
                "accepted",
                r#"{"version":3}"#,
                created_at,
                "2026-12-10T00:00:00.000000123Z",
            )
            .await
            .unwrap();
        let latest = store
            .get_orchestrator_plan("plan_1")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.status, "accepted");
        assert_eq!(plan_version(&latest.payload_json), 3);
    }

    #[tokio::test]
    async fn persists_plans_and_artifacts_with_lru_retention_and_factory_reset() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let now = Utc::now().to_rfc3339();

        store
            .upsert_orchestrator_plan(
                "plan_1",
                "repo_a",
                "/tmp/repo_a",
                "interrupted",
                r#"{"id":"plan_1"}"#,
                &now,
                &now,
            )
            .await
            .unwrap();
        store
            .upsert_orchestrator_artifact(
                "art_1",
                "repo_a",
                Some("plan_1"),
                Some("s1"),
                "dlg_1",
                r#"{"id":"art_1","content":"review findings"}"#,
                &now,
            )
            .await
            .unwrap();

        let loaded_plan = store
            .get_orchestrator_plan("plan_1")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded_plan.status, "interrupted");
        assert_eq!(
            store
                .count_interrupted_orchestrator_plans(Some("repo_a"))
                .await
                .unwrap(),
            1
        );

        let loaded_art = store
            .get_orchestrator_artifact("art_1")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded_art.delegation_id, "dlg_1");

        // Enforce per-repo artifact LRU cap.
        for i in 0..55 {
            let ts = (Utc::now() + Duration::seconds(i)).to_rfc3339();
            store
                .upsert_orchestrator_artifact(
                    &format!("art_cap_{i:02}"),
                    "repo_cap",
                    None,
                    None,
                    &format!("dlg_{i}"),
                    r#"{"ok":true}"#,
                    &ts,
                )
                .await
                .unwrap();
        }
        assert!(
            store
                .get_orchestrator_artifact("art_cap_00")
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .get_orchestrator_artifact("art_cap_54")
                .await
                .unwrap()
                .is_some()
        );

        // Factory reset must wipe both local orchestrator tables cleanly.
        store.factory_reset().await.unwrap();
        assert!(
            store
                .list_orchestrator_plans(None)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            store
                .get_orchestrator_artifact("art_1")
                .await
                .unwrap()
                .is_none()
        );
    }
}
