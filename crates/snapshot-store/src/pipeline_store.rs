//! Device-local execution claims and event history for approved project plans.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::{Sqlite, SqlitePool, Transaction};
use uuid::Uuid;

use crate::{LocalSnapshotStore, SnapshotStoreError};

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PipelinePlan {
    pub plan_id: String,
    pub plan_version: i64,
    pub repo_key: String,
    pub task_id: String,
    pub worktree_path: String,
    pub worktree_identity: String,
    #[serde(skip)]
    pub execution_json: String,
    pub paused: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(rename_all = "snake_case")]
pub enum PipelineRunState {
    AwaitingApproval,
    Queued,
    Claimed,
    Running,
    Completed,
    Failed,
    Blocked,
    Cancelled,
    Interrupted,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineMerge {
    pub task_id: String,
    pub task_revision: i64,
    pub plan_id: String,
    pub plan_version: i64,
    pub head_sha: String,
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub number: i64,
}

pub struct PipelineStep {
    pub id: String,
    pub engine: String,
    pub writes: bool,
    pub dependencies: Vec<String>,
    pub state: PipelineRunState,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PipelineRun {
    pub id: String,
    pub plan_id: String,
    pub plan_version: i64,
    pub step_id: String,
    pub attempt: i64,
    pub engine: String,
    pub writes: bool,
    pub state: PipelineRunState,
    #[serde(skip)]
    pub lease_token: Option<String>,
    #[serde(skip)]
    pub lease_until_ms: Option<i64>,
    pub decision_id: Option<String>,
    pub cancel_requested: bool,
    pub started_at_ms: Option<i64>,
    pub start_json: Option<String>,
    #[serde(skip)]
    pub process_id: Option<i64>,
    pub updated_at_ms: i64,
    pub recovered_at_ms: Option<i64>,
    pub result_json: Option<String>,
}

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PipelineEvent {
    pub sequence: i64,
    pub plan_id: String,
    pub plan_version: i64,
    pub run_id: Option<String>,
    pub kind: String,
    pub detail: Option<String>,
    pub at_ms: i64,
}

#[derive(Clone, Copy)]
pub struct PipelineClaimLimits {
    pub project: u32,
    pub engine: u32,
    pub lease_ms: i64,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct PipelineProjectLimits {
    pub project: u32,
    pub codex: u32,
    pub claude_code: u32,
    pub antigravity: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PipelineTestCommand {
    pub program: String,
    pub args: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PipelinePackagingConfig {
    pub workflow: String,
    pub artifacts: Vec<String>,
}

impl Default for PipelineProjectLimits {
    fn default() -> Self {
        Self {
            project: 2,
            codex: 2,
            claude_code: 2,
            antigravity: 2,
        }
    }
}

#[derive(Clone, Copy)]
pub enum PipelineOutcome {
    Completed,
    Failed,
    Blocked,
    Cancelled,
    Interrupted,
}

impl PipelineOutcome {
    fn state(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Blocked => "blocked",
            Self::Cancelled => "cancelled",
            Self::Interrupted => "interrupted",
        }
    }
}

pub(crate) async fn ensure_tables(pool: &SqlitePool) -> Result<(), SnapshotStoreError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::raw_sql(
        "CREATE TABLE IF NOT EXISTS local_pipeline_plans (
            plan_id TEXT NOT NULL,
            plan_version INTEGER NOT NULL,
            repo_key TEXT NOT NULL,
            task_id TEXT NOT NULL,
            worktree_path TEXT NOT NULL,
            worktree_identity TEXT NOT NULL,
            execution_json TEXT NOT NULL,
            paused INTEGER NOT NULL DEFAULT 0,
            submitted_at_ms INTEGER NOT NULL,
            PRIMARY KEY (plan_id, plan_version)
        );
        CREATE INDEX IF NOT EXISTS idx_local_pipeline_plans_repo
            ON local_pipeline_plans (repo_key, submitted_at_ms);
        CREATE TABLE IF NOT EXISTS local_pipeline_runs (
            id TEXT PRIMARY KEY NOT NULL,
            plan_id TEXT NOT NULL,
            plan_version INTEGER NOT NULL,
            step_id TEXT NOT NULL,
            attempt INTEGER NOT NULL,
            engine TEXT NOT NULL,
            writes INTEGER NOT NULL,
            dependencies_json TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN (
                'awaiting_approval', 'queued', 'claimed', 'running', 'completed',
                'failed', 'blocked', 'cancelled', 'interrupted'
            )),
            decision_id TEXT UNIQUE,
            cancel_requested INTEGER NOT NULL DEFAULT 0,
            lease_token TEXT,
            lease_until_ms INTEGER,
            started_at_ms INTEGER,
            start_json TEXT,
            process_id INTEGER,
            updated_at_ms INTEGER NOT NULL,
            recovered_at_ms INTEGER,
            result_json TEXT,
            UNIQUE (plan_id, plan_version, step_id, attempt),
            FOREIGN KEY (plan_id, plan_version)
                REFERENCES local_pipeline_plans (plan_id, plan_version) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_local_pipeline_runs_claim
            ON local_pipeline_runs (state, engine, updated_at_ms);
        CREATE TABLE IF NOT EXISTS local_pipeline_events (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            plan_id TEXT NOT NULL,
            plan_version INTEGER NOT NULL,
            run_id TEXT,
            kind TEXT NOT NULL,
            detail TEXT,
            at_ms INTEGER NOT NULL,
            FOREIGN KEY (plan_id, plan_version)
                REFERENCES local_pipeline_plans (plan_id, plan_version) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_local_pipeline_events_plan
            ON local_pipeline_events (plan_id, plan_version, sequence);
        CREATE TABLE IF NOT EXISTS local_pipeline_settings (
            repo_key TEXT PRIMARY KEY NOT NULL,
            limits_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS local_pipeline_test_commands (
            repo_key TEXT PRIMARY KEY NOT NULL,
            command_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS local_pipeline_packaging (
            repo_key TEXT PRIMARY KEY NOT NULL,
            config_json TEXT NOT NULL
        );",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn record_event(
    tx: &mut Transaction<'_, Sqlite>,
    plan_id: &str,
    plan_version: i64,
    run_id: Option<&str>,
    kind: &str,
    detail: Option<&str>,
    at_ms: i64,
) -> Result<(), SnapshotStoreError> {
    sqlx::query(
        "INSERT INTO local_pipeline_events (plan_id, plan_version, run_id, kind, detail, at_ms)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(plan_id)
    .bind(plan_version)
    .bind(run_id)
    .bind(kind)
    .bind(detail)
    .bind(at_ms)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn record_run_event(
    tx: &mut Transaction<'_, Sqlite>,
    run: &PipelineRun,
    kind: &str,
    detail: Option<&str>,
    at_ms: i64,
) -> Result<(), SnapshotStoreError> {
    record_event(
        tx,
        &run.plan_id,
        run.plan_version,
        Some(&run.id),
        kind,
        detail,
        at_ms,
    )
    .await
}

pub(crate) async fn retire_superseded_claims(
    tx: &mut Transaction<'_, Sqlite>,
    plan_id: &str,
    version: i64,
) -> Result<(), SnapshotStoreError> {
    let now = Utc::now().timestamp_millis();
    let runs: Vec<PipelineRun> = sqlx::query_as(
        "UPDATE local_pipeline_runs
         SET state = 'cancelled', lease_until_ms = NULL, updated_at_ms = ?1
         WHERE plan_id = ?2 AND plan_version < ?3
             AND state IN ('awaiting_approval', 'queued', 'claimed')
         RETURNING *",
    )
    .bind(now)
    .bind(plan_id)
    .bind(version)
    .fetch_all(&mut **tx)
    .await?;
    for run in &runs {
        record_run_event(tx, run, "superseded", None, now).await?;
    }
    Ok(())
}

async fn has_other_active_task(
    tx: &mut Transaction<'_, Sqlite>,
    plan: &PipelinePlan,
) -> Result<bool, SnapshotStoreError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (
            SELECT 1 FROM local_pipeline_plans plan
            JOIN local_pipeline_runs run USING (plan_id, plan_version)
            WHERE plan.repo_key = ? AND plan.task_id = ? AND plan.plan_id <> ?
                AND (run.state IN ('awaiting_approval', 'queued', 'claimed', 'running')
                    OR (run.state = 'interrupted' AND run.recovered_at_ms IS NULL))
         )",
    )
    .bind(&plan.repo_key)
    .bind(&plan.task_id)
    .bind(&plan.plan_id)
    .fetch_one(&mut **tx)
    .await?)
}

impl LocalSnapshotStore {
    /// Records a single queue submission for the current approved plan version.
    ///
    /// # Errors
    /// Returns an error if the plan was superseded before submission or persistence fails.
    pub async fn enqueue_pipeline(
        &self,
        plan: &PipelinePlan,
        steps: &[PipelineStep],
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().timestamp_millis();
        let approved: bool = sqlx::query_scalar(
            "SELECT EXISTS (
                SELECT 1 FROM local_orchestrator_plans
                WHERE id = ? AND repo_key = ?
                    AND json_extract(payload_json, '$.taskId') = ?
                    AND json_extract(payload_json, '$.version') = ?
                    AND json_extract(payload_json, '$.approvedVersion') = json_extract(payload_json, '$.version')
                    AND json_extract(payload_json, '$.approved') = 1
            )",
        )
        .bind(&plan.plan_id)
        .bind(&plan.repo_key)
        .bind(&plan.task_id)
        .bind(plan.plan_version)
        .fetch_one(&mut *tx)
        .await?;
        if !approved {
            return Err(SnapshotStoreError::OrchestratorConflict(
                "The approved plan is missing or has changed. Reload the task before queuing it."
                    .into(),
            ));
        }
        if has_other_active_task(&mut tx, plan).await? {
            return Err(SnapshotStoreError::OrchestratorConflict(
                "This task already has an active or interrupted plan.".into(),
            ));
        }
        let inserted = sqlx::query(
            "INSERT INTO local_pipeline_plans (
                plan_id, plan_version, repo_key, task_id, worktree_path,
                worktree_identity, execution_json, paused, submitted_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (plan_id, plan_version) DO NOTHING",
        )
        .bind(&plan.plan_id)
        .bind(plan.plan_version)
        .bind(&plan.repo_key)
        .bind(&plan.task_id)
        .bind(&plan.worktree_path)
        .bind(&plan.worktree_identity)
        .bind(&plan.execution_json)
        .bind(plan.paused)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        if inserted.rows_affected() == 0 {
            tx.commit().await?;
            return Ok(false);
        }
        for step in steps {
            let decision_id = (step.state == PipelineRunState::AwaitingApproval)
                .then(|| Uuid::new_v4().to_string());
            sqlx::query(
                "INSERT INTO local_pipeline_runs (
                    id, plan_id, plan_version, step_id, attempt, engine, writes,
                    dependencies_json, state, decision_id, updated_at_ms
                 ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&plan.plan_id)
            .bind(plan.plan_version)
            .bind(&step.id)
            .bind(&step.engine)
            .bind(step.writes)
            .bind(serde_json::to_string(&step.dependencies)?)
            .bind(step.state)
            .bind(decision_id)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }
        record_event(
            &mut tx,
            &plan.plan_id,
            plan.plan_version,
            None,
            "submitted",
            None,
            now,
        )
        .await?;
        tx.commit().await?;
        Ok(true)
    }

    /// Resolves only the same task revision and submission the caller just verified.
    /// Update the stage in place so concurrent edits are never overwritten.
    ///
    /// # Errors
    /// Returns an error if the task cannot be updated.
    pub async fn complete_pipeline_merge(
        &self,
        repo_key: &str,
        proof: &PipelineMerge,
    ) -> Result<bool, SnapshotStoreError> {
        let now = Utc::now().to_rfc3339();
        let result = sqlx::query(
            "UPDATE workspace_records SET status='resolved', updated_at=?1, version=version+1,
                payload_json=json_set(payload_json,'$.stage','done','$.updatedAt',?1)
             WHERE entity_type='agent_task' AND workspace_id='personal' AND scope_key=?2
               AND record_key=?3 AND deleted_at IS NULL AND status='open'
               AND json_extract(payload_json,'$.revision')=?4
               AND json_extract(payload_json,'$.externalRef.host')=?5
               AND json_extract(payload_json,'$.externalRef.owner')=?6
               AND json_extract(payload_json,'$.externalRef.repo')=?7
               AND json_extract(payload_json,'$.externalRef.linkedPrNumber')=?8
               AND (SELECT plan_id,plan_version FROM local_pipeline_plans
                    WHERE repo_key=?2 AND task_id=?3
                    ORDER BY submitted_at_ms DESC,plan_id,plan_version DESC LIMIT 1)=(?9,?10)
               AND EXISTS (SELECT 1 FROM local_orchestrator_plans
                    WHERE id=?9 AND repo_key=?2 AND json_extract(payload_json,'$.version')=?10
                    AND json_extract(payload_json,'$.approvedVersion')=?10
                    AND json_extract(payload_json,'$.approved')=1)",
        )
        .bind(now)
        .bind(repo_key)
        .bind(&proof.task_id)
        .bind(proof.task_revision)
        .bind(&proof.host)
        .bind(&proof.owner)
        .bind(&proof.repo)
        .bind(proof.number)
        .bind(&proof.plan_id)
        .bind(proof.plan_version)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    /// Loads the submission and its device-local execution configuration.
    ///
    /// # Errors
    /// Returns an error if the stored submission cannot be loaded.
    pub async fn get_pipeline_plan(
        &self,
        plan_id: &str,
        plan_version: i64,
    ) -> Result<Option<PipelinePlan>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT * FROM local_pipeline_plans WHERE plan_id = ? AND plan_version = ?",
        )
        .bind(plan_id)
        .bind(plan_version)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Claims the oldest eligible step for an engine with a new fencing token.
    ///
    /// # Errors
    /// Returns an error if the claim and its event cannot be saved.
    pub async fn claim_pipeline_run(
        &self,
        engine: &str,
        limits: PipelineClaimLimits,
    ) -> Result<Option<PipelineRun>, SnapshotStoreError> {
        if limits.lease_ms <= 0 || limits.project == 0 || limits.engine == 0 {
            return Ok(None);
        }
        let lease = Uuid::new_v4().to_string();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().timestamp_millis();
        let run: Option<PipelineRun> = sqlx::query_as(
            "UPDATE local_pipeline_runs
             SET state = 'claimed', lease_token = ?1, lease_until_ms = ?2, updated_at_ms = ?3
             WHERE id = (
                SELECT run.id
                FROM local_pipeline_runs run
                JOIN local_pipeline_plans queue USING (plan_id, plan_version)
                JOIN local_orchestrator_plans plan ON plan.id = run.plan_id
                LEFT JOIN local_pipeline_settings settings ON settings.repo_key = queue.repo_key
                WHERE run.state = 'queued' AND run.engine = ?4 AND queue.paused = 0
                  AND json_extract(plan.payload_json, '$.version') = run.plan_version
                  AND json_extract(plan.payload_json, '$.approvedVersion') = run.plan_version
                  AND json_extract(plan.payload_json, '$.approved') = 1
                  AND NOT EXISTS (
                    SELECT 1 FROM json_each(run.dependencies_json) dep
                    WHERE 'completed' IS NOT (
                        SELECT prior.state FROM local_pipeline_runs prior
                        WHERE prior.plan_id = run.plan_id AND prior.plan_version = run.plan_version
                          AND prior.step_id = dep.value
                        ORDER BY prior.attempt DESC LIMIT 1
                    )
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM local_pipeline_runs active
                    JOIN local_pipeline_plans scope USING (plan_id, plan_version)
                    WHERE (active.state IN ('claimed', 'running')
                        OR (active.state = 'interrupted' AND active.recovered_at_ms IS NULL))
                      AND (
                        active.plan_id = run.plan_id OR (
                          scope.worktree_path = queue.worktree_path AND (active.writes OR run.writes)
                        )
                      )
                  )
                  AND (
                    SELECT COUNT(*) FROM local_pipeline_runs active
                    JOIN local_pipeline_plans scope USING (plan_id, plan_version)
                    WHERE active.state IN ('claimed', 'running') AND scope.repo_key = queue.repo_key
                  ) < COALESCE(json_extract(settings.limits_json, '$.project'), ?5)
                  AND (
                    SELECT COUNT(*) FROM local_pipeline_runs active
                    JOIN local_pipeline_plans scope USING (plan_id, plan_version)
                    WHERE active.state IN ('claimed', 'running')
                      AND active.engine = run.engine AND scope.repo_key = queue.repo_key
                  ) < COALESCE(json_extract(settings.limits_json, '$.' || run.engine), ?6)
                ORDER BY run.updated_at_ms, queue.submitted_at_ms, run.rowid
                LIMIT 1
             )
             RETURNING *",
        )
        .bind(lease)
        .bind(now.saturating_add(limits.lease_ms))
        .bind(now)
        .bind(engine)
        .bind(i64::from(limits.project))
        .bind(i64::from(limits.engine))
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(ref run) = run {
            record_run_event(&mut tx, run, "claimed", None, now).await?;
        }
        tx.commit().await?;
        Ok(run)
    }

    /// Marks an owned claim as started before launch.
    ///
    /// # Errors
    /// Returns an error if the running state cannot be saved.
    pub async fn start_pipeline_run(
        &self,
        id: &str,
        lease: &str,
        start_json: &str,
        task_start_limit: u32,
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().timestamp_millis();
        let run: Option<PipelineRun> = sqlx::query_as(
            "UPDATE local_pipeline_runs
             SET state = 'running', started_at_ms = ?1, updated_at_ms = ?1, start_json = ?4
             WHERE id = ?2 AND state = 'claimed' AND lease_token = ?3 AND lease_until_ms > ?1
               AND EXISTS (
                   SELECT 1 FROM local_pipeline_plans queue
                   JOIN local_orchestrator_plans plan ON plan.id = queue.plan_id
                   WHERE queue.plan_id = local_pipeline_runs.plan_id
                     AND queue.plan_version = local_pipeline_runs.plan_version
                     AND json_extract(plan.payload_json, '$.version') = queue.plan_version
                     AND json_extract(plan.payload_json, '$.approvedVersion') = queue.plan_version
                     AND json_extract(plan.payload_json, '$.approved') = 1
                     AND (
                         SELECT COUNT(*) FROM local_pipeline_runs attempt
                         JOIN local_pipeline_plans prior USING (plan_id, plan_version)
                         WHERE prior.repo_key = queue.repo_key AND prior.task_id = queue.task_id
                           AND attempt.started_at_ms IS NOT NULL
                     ) < ?5
               )
             RETURNING *",
        )
        .bind(now)
        .bind(id)
        .bind(lease)
        .bind(start_json)
        .bind(i64::from(task_start_limit))
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(ref run) = run {
            record_run_event(&mut tx, run, "started", None, now).await?;
        }
        tx.commit().await?;
        Ok(run.is_some())
    }

    /// Renews a claim and reports whether the owner should interrupt the process.
    ///
    /// # Errors
    /// Returns an error if the heartbeat cannot be saved.
    pub async fn renew_pipeline_run(
        &self,
        id: &str,
        lease: &str,
        lease_ms: i64,
    ) -> Result<Option<bool>, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().timestamp_millis();
        let requested = sqlx::query_scalar(
            "UPDATE local_pipeline_runs SET lease_until_ms = ?1
             WHERE id = ?2 AND lease_token = ?3 AND lease_until_ms > ?4
                 AND state IN ('claimed', 'running')
             RETURNING cancel_requested",
        )
        .bind(now.saturating_add(lease_ms))
        .bind(id)
        .bind(lease)
        .bind(now)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(requested)
    }

    /// Serializes acceptance of a worker's result with cancellation, before writing
    /// the plan or publishing evidence. Keep the lease until both are saved.
    /// Returns the cancellation flag, or None if this worker lost its claim.
    ///
    /// # Errors
    /// Returns an error if the result cannot be reserved.
    pub async fn begin_pipeline_result(
        &self,
        id: &str,
        lease: &str,
        lease_ms: i64,
    ) -> Result<Option<bool>, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().timestamp_millis();
        let cancelled = sqlx::query_scalar(
            "UPDATE local_pipeline_runs SET lease_until_ms = ?1,
                result_json = json_object('status', 'finalizing')
             WHERE id = ?2 AND lease_token = ?3 AND lease_until_ms > ?4
               AND state IN ('claimed', 'running') AND result_json IS NULL
             RETURNING cancel_requested",
        )
        .bind(now.saturating_add(lease_ms))
        .bind(id)
        .bind(lease)
        .bind(now)
        .fetch_optional(&mut *tx)
        .await?;
        // Cancellation can also win while the plan is preparing to spawn.
        // The queue already closed that claim, but its plan still needs the same outcome.
        let cancelled = if cancelled.is_none() {
            sqlx::query_scalar(
                "SELECT cancel_requested FROM local_pipeline_runs WHERE id=? AND lease_token=?
                 AND state='cancelled' AND cancel_requested=1 AND started_at_ms IS NULL",
            )
            .bind(id)
            .bind(lease)
            .fetch_optional(&mut *tx)
            .await?
        } else {
            cancelled
        };
        tx.commit().await?;
        Ok(cancelled)
    }

    /// Records the native child process for an owned running step.
    ///
    /// # Errors
    /// Returns an error if the launch cannot be associated with its claim.
    pub async fn set_pipeline_process(
        &self,
        id: &str,
        lease: &str,
        process_id: u32,
    ) -> Result<bool, SnapshotStoreError> {
        let now = Utc::now().timestamp_millis();
        let result = sqlx::query(
            "UPDATE local_pipeline_runs SET process_id = ?1
             WHERE id = ?2 AND lease_token = ?3 AND lease_until_ms > ?4
               AND state = 'running' AND process_id IS NULL",
        )
        .bind(i64::from(process_id))
        .bind(id)
        .bind(lease)
        .bind(now)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    /// Saves a result only while the claim is current. A late result is historical evidence.
    ///
    /// # Errors
    /// Returns an error if the result and event cannot be saved.
    pub async fn finish_pipeline_run(
        &self,
        id: &str,
        lease: &str,
        outcome: PipelineOutcome,
        result_json: &str,
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().timestamp_millis();
        let run: Option<PipelineRun> = sqlx::query_as(
            "UPDATE local_pipeline_runs
             SET state = CASE WHEN cancel_requested AND ?1 <> 'interrupted' THEN 'cancelled' ELSE ?1 END,
                 result_json = CASE WHEN cancel_requested AND ?1 NOT IN ('cancelled', 'interrupted')
                     THEN json_object('status', 'cancelled', 'error', 'cancelled::The pipeline step was cancelled.')
                     ELSE ?2 END,
                 updated_at_ms = ?3, lease_until_ms = NULL
             WHERE id = ?4 AND lease_token = ?5 AND lease_until_ms > ?3
                 AND (state = 'running' OR (state = 'claimed' AND ?1 <> 'completed'))
             RETURNING *",
        )
        .bind(outcome.state())
        .bind(result_json)
        .bind(now)
        .bind(id)
        .bind(lease)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(ref run) = run {
            let kind = if run.state == PipelineRunState::Cancelled { "cancelled" } else { outcome.state() };
            record_run_event(&mut tx, run, kind, None, now).await?;
        } else if let Some(late) = sqlx::query_as::<_, PipelineRun>(
            "SELECT * FROM local_pipeline_runs
             WHERE id = ? AND lease_token = ?
               AND (state = 'interrupted' OR (state IN ('claimed', 'running') AND lease_until_ms <= ?))",
        )
        .bind(id)
        .bind(lease)
        .bind(now)
        .fetch_optional(&mut *tx)
        .await?
        {
            record_run_event(&mut tx, &late, "late_result", Some(result_json), now).await?;
        }
        tx.commit().await?;
        Ok(run.is_some())
    }

    /// Conservatively interrupts expired claims. They continue to fence their worktree.
    ///
    /// # Errors
    /// Returns an error if interruption cannot be journaled.
    pub async fn interrupt_expired_pipeline_runs(&self) -> Result<u64, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().timestamp_millis();
        let runs: Vec<PipelineRun> = sqlx::query_as(
            "UPDATE local_pipeline_runs SET state = 'interrupted', updated_at_ms = ?1
             WHERE state IN ('claimed', 'running') AND lease_until_ms <= ?1 RETURNING *",
        )
        .bind(now)
        .fetch_all(&mut *tx)
        .await?;
        for run in &runs {
            record_run_event(&mut tx, run, "interrupted", None, now).await?;
        }
        tx.commit().await?;
        Ok(u64::try_from(runs.len()).unwrap_or(u64::MAX))
    }

    /// Releases an interrupted claim after the caller verifies process exit and checkout state.
    /// A retry creates a separate attempt and requires a new per-step approval when applicable.
    ///
    /// # Errors
    /// Returns an error if the recovery and its event cannot be saved.
    pub async fn recover_pipeline_run(
        &self,
        repo_key: &str,
        run_id: &str,
        retry: bool,
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().timestamp_millis();
        let run: Option<PipelineRun> = sqlx::query_as(
            "UPDATE local_pipeline_runs
             SET recovered_at_ms = ?1
             WHERE id = ?2 AND state = 'interrupted' AND recovered_at_ms IS NULL
               AND EXISTS (
                   SELECT 1 FROM local_pipeline_plans queue
                   LEFT JOIN local_orchestrator_plans plan ON plan.id = queue.plan_id
                   WHERE queue.plan_id = local_pipeline_runs.plan_id
                     AND queue.plan_version = local_pipeline_runs.plan_version
                     AND queue.repo_key = ?3
                     AND (NOT ?4 OR (
                         json_extract(plan.payload_json, '$.version') = queue.plan_version
                         AND json_extract(plan.payload_json, '$.approvedVersion') = queue.plan_version
                         AND json_extract(plan.payload_json, '$.approved') = 1
                     ))
               )
             RETURNING *",
        )
        .bind(now)
        .bind(run_id)
        .bind(repo_key)
        .bind(retry)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(run) = run else {
            tx.commit().await?;
            return Ok(false);
        };
        record_run_event(&mut tx, &run, "recovered", None, now).await?;
        if retry {
            let next_id = Uuid::new_v4().to_string();
            let decision_id = run
                .decision_id
                .is_some()
                .then(|| Uuid::new_v4().to_string());
            let next: PipelineRun = sqlx::query_as(
                "INSERT INTO local_pipeline_runs (
                    id, plan_id, plan_version, step_id, attempt, engine, writes, dependencies_json,
                    state, decision_id, updated_at_ms
                 )
                 SELECT ?1, plan_id, plan_version, step_id, attempt + 1, engine, writes,
                     dependencies_json, CASE WHEN ?2 IS NULL THEN 'queued' ELSE 'awaiting_approval' END,
                     ?2, ?3
                 FROM local_pipeline_runs WHERE id = ?4
                 RETURNING *",
            )
            .bind(next_id)
            .bind(decision_id)
            .bind(now)
            .bind(run_id)
            .fetch_one(&mut *tx)
            .await?;
            record_run_event(&mut tx, &next, "retried", None, now).await?;
        }
        tx.commit().await?;
        Ok(true)
    }

    /// Records the first response to a pending step approval.
    ///
    /// # Errors
    /// Returns an error if the decision cannot be journaled.
    pub async fn resolve_pipeline_decision(
        &self,
        repo_key: &str,
        decision_id: &str,
        approved: bool,
    ) -> Result<bool, SnapshotStoreError> {
        let now = Utc::now().timestamp_millis();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let run: Option<PipelineRun> = sqlx::query_as(
            "UPDATE local_pipeline_runs
             SET state = ?1, updated_at_ms = ?2
             WHERE decision_id = ?3 AND state = 'awaiting_approval'
               AND EXISTS (
                   SELECT 1 FROM local_pipeline_plans queue
                   JOIN local_orchestrator_plans plan ON plan.id = queue.plan_id
                   WHERE queue.plan_id = local_pipeline_runs.plan_id
                     AND queue.plan_version = local_pipeline_runs.plan_version AND queue.repo_key = ?4
                     AND json_extract(plan.payload_json, '$.version') = queue.plan_version
                     AND json_extract(plan.payload_json, '$.approvedVersion') = queue.plan_version
                     AND json_extract(plan.payload_json, '$.approved') = 1
               )
             RETURNING *",
        )
        .bind(if approved { "queued" } else { "cancelled" })
        .bind(now)
        .bind(decision_id)
        .bind(repo_key)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(ref run) = run {
            let kind = if approved { "approved" } else { "declined" };
            record_run_event(&mut tx, run, kind, None, now).await?;
        }
        tx.commit().await?;
        Ok(run.is_some())
    }

    /// Stops or resumes claims for a submission without interrupting execution.
    ///
    /// # Errors
    /// Returns an error if the change and its event cannot be saved.
    pub async fn set_pipeline_paused(
        &self,
        repo_key: &str,
        plan_id: &str,
        plan_version: i64,
        pause: bool,
    ) -> Result<bool, SnapshotStoreError> {
        let now = Utc::now().timestamp_millis();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let changed = sqlx::query(
            "UPDATE local_pipeline_plans SET paused = ?1
             WHERE repo_key = ?2 AND plan_id = ?3 AND plan_version = ?4 AND paused <> ?1",
        )
        .bind(pause)
        .bind(repo_key)
        .bind(plan_id)
        .bind(plan_version)
        .execute(&mut *tx)
        .await?
        .rows_affected()
            == 1;
        if changed {
            let kind = if pause { "paused" } else { "unpaused" };
            record_event(&mut tx, plan_id, plan_version, None, kind, None, now).await?;
        }
        tx.commit().await?;
        Ok(changed)
    }

    /// Cancels an unstarted step or requests cancellation by its active worker.
    ///
    /// # Errors
    /// Returns an error if the request cannot be journaled.
    pub async fn cancel_pipeline_run(
        &self,
        repo_key: &str,
        run_id: &str,
    ) -> Result<bool, SnapshotStoreError> {
        let now = Utc::now().timestamp_millis();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let run: Option<PipelineRun> = sqlx::query_as(
            "UPDATE local_pipeline_runs
             SET state = CASE WHEN state = 'running' THEN state ELSE 'cancelled' END,
                 cancel_requested = 1, updated_at_ms = ?1
             WHERE id = ?2 AND cancel_requested = 0 AND result_json IS NULL
               AND state IN ('awaiting_approval', 'queued', 'claimed', 'running')
               AND EXISTS (SELECT 1 FROM local_pipeline_plans plan
                   WHERE plan.plan_id = local_pipeline_runs.plan_id
                     AND plan.plan_version = local_pipeline_runs.plan_version AND plan.repo_key = ?3)
             RETURNING *",
        )
        .bind(now)
        .bind(run_id)
        .bind(repo_key)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(ref run) = run {
            let kind = if run.state == PipelineRunState::Running {
                "cancel_requested"
            } else {
                "cancelled"
            };
            record_run_event(&mut tx, run, kind, None, now).await?;
        }
        tx.commit().await?;
        Ok(run.is_some())
    }

    /// Reads a project's stored attempts, newest first.
    ///
    /// # Errors
    /// Returns an error if the attempts cannot be loaded.
    pub async fn list_pipeline_runs(
        &self,
        repo_key: &str,
    ) -> Result<Vec<PipelineRun>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT run.* FROM local_pipeline_runs run
             JOIN local_pipeline_plans plan USING (plan_id, plan_version)
             WHERE plan.repo_key = ? ORDER BY run.updated_at_ms DESC, run.rowid DESC",
        )
        .bind(repo_key)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Reads a single run addressed by both project and run ID.
    ///
    /// # Errors
    /// Returns an error if the run cannot be loaded.
    pub async fn get_pipeline_run(
        &self,
        repo_key: &str,
        run_id: &str,
    ) -> Result<Option<PipelineRun>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT run.* FROM local_pipeline_runs run
             JOIN local_pipeline_plans plan USING (plan_id, plan_version)
             WHERE plan.repo_key = ? AND run.id = ?",
        )
        .bind(repo_key)
        .bind(run_id)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Reads the queue submissions for a project without exposing their execution context.
    ///
    /// # Errors
    /// Returns an error if the submissions cannot be loaded.
    pub async fn list_pipeline_plans(
        &self,
        repo_key: &str,
    ) -> Result<Vec<PipelinePlan>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT * FROM local_pipeline_plans WHERE repo_key = ?
             ORDER BY submitted_at_ms DESC, plan_id, plan_version DESC",
        )
        .bind(repo_key)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Loads the per-project capacity settings, falling back to the first-run defaults.
    ///
    /// # Errors
    /// Returns an error if the saved settings cannot be loaded.
    pub async fn pipeline_project_limits(
        &self,
        repo_key: &str,
    ) -> Result<PipelineProjectLimits, SnapshotStoreError> {
        let json: Option<String> = sqlx::query_scalar(
            "SELECT limits_json FROM local_pipeline_settings WHERE repo_key = ?",
        )
        .bind(repo_key)
        .fetch_optional(&self.pool)
        .await?;
        Ok(match json {
            Some(json) => serde_json::from_str(&json)?,
            None => PipelineProjectLimits::default(),
        })
    }

    /// Saves device-local capacity settings for a project.
    ///
    /// # Errors
    /// Returns an error when values are zero or persistence fails.
    pub async fn set_pipeline_project_limits(
        &self,
        repo_key: &str,
        limits: PipelineProjectLimits,
    ) -> Result<(), SnapshotStoreError> {
        if [
            limits.project,
            limits.codex,
            limits.claude_code,
            limits.antigravity,
        ]
        .contains(&0)
        {
            return Err(SnapshotStoreError::OrchestratorConflict(
                "Pipeline concurrency limits must be positive.".into(),
            ));
        }
        sqlx::query(
            "INSERT INTO local_pipeline_settings (repo_key, limits_json) VALUES (?, ?)
             ON CONFLICT(repo_key) DO UPDATE SET limits_json = excluded.limits_json",
        )
        .bind(repo_key)
        .bind(serde_json::to_string(&limits)?)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Loads the command explicitly configured on this device.
    ///
    /// # Errors
    /// Returns an error when the saved configuration cannot be loaded or decoded.
    pub async fn pipeline_test_command(
        &self,
        repo_key: &str,
    ) -> Result<Option<PipelineTestCommand>, SnapshotStoreError> {
        let json: Option<String> = sqlx::query_scalar(
            "SELECT command_json FROM local_pipeline_test_commands WHERE repo_key = ?",
        )
        .bind(repo_key)
        .fetch_optional(&self.pool)
        .await?;
        json.map(|json| serde_json::from_str(&json))
            .transpose()
            .map_err(Into::into)
    }

    /// Saves or clears the local command used by new pipeline plans.
    ///
    /// # Errors
    /// Returns an error when the executable or arguments are invalid, or persistence fails.
    pub async fn set_pipeline_test_command(
        &self,
        repo_key: &str,
        command: Option<&PipelineTestCommand>,
    ) -> Result<(), SnapshotStoreError> {
        if let Some(command) = command {
            if command.program.trim().is_empty()
                || command.program.contains(['\0', '\r', '\n'])
                || command.args.iter().any(|arg| arg.contains('\0'))
            {
                return Err(SnapshotStoreError::OrchestratorConflict(
                    "The test command has an invalid executable or argument.".into(),
                ));
            }
            sqlx::query(
                "INSERT INTO local_pipeline_test_commands (repo_key, command_json) VALUES (?, ?)
                 ON CONFLICT(repo_key) DO UPDATE SET command_json = excluded.command_json",
            )
            .bind(repo_key)
            .bind(serde_json::to_string(command)?)
            .execute(&self.pool)
            .await?;
        } else {
            sqlx::query("DELETE FROM local_pipeline_test_commands WHERE repo_key = ?")
                .bind(repo_key)
                .execute(&self.pool)
                .await?;
        }
        Ok(())
    }

    /// Reads the packaging workflow and required artifacts configured for a project.
    ///
    /// # Errors
    /// Returns an error when the saved configuration cannot be loaded or decoded.
    pub async fn pipeline_packaging(
        &self,
        repo_key: &str,
    ) -> Result<Option<PipelinePackagingConfig>, SnapshotStoreError> {
        let json: Option<String> = sqlx::query_scalar(
            "SELECT config_json FROM local_pipeline_packaging WHERE repo_key = ?",
        )
        .bind(repo_key)
        .fetch_optional(&self.pool)
        .await?;
        json.map(|json| serde_json::from_str(&json))
            .transpose()
            .map_err(Into::into)
    }

    /// Saves or clears the local packaging configuration.
    ///
    /// # Errors
    /// Returns an error when the workflow or artifact names are invalid, or persistence fails.
    pub async fn set_pipeline_packaging(
        &self,
        repo_key: &str,
        config: Option<&PipelinePackagingConfig>,
    ) -> Result<(), SnapshotStoreError> {
        if let Some(config) = config {
            let workflow = &config.workflow;
            if workflow.len() > 128
                || !std::path::Path::new(workflow)
                    .extension()
                    .is_some_and(|suffix| {
                        suffix.eq_ignore_ascii_case("yml") || suffix.eq_ignore_ascii_case("yaml")
                    })
                || !workflow
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
                || config.artifacts.is_empty()
                || config.artifacts.iter().any(|name| {
                    name.trim().is_empty() || name.len() > 255 || name.chars().any(char::is_control)
                })
                || config
                    .artifacts
                    .iter()
                    .collect::<std::collections::HashSet<_>>()
                    .len()
                    != config.artifacts.len()
            {
                return Err(SnapshotStoreError::OrchestratorConflict(
                    "Enter a GitHub workflow filename and distinct artifact names.".into(),
                ));
            }
            sqlx::query(
                "INSERT INTO local_pipeline_packaging (repo_key, config_json) VALUES (?, ?)
                 ON CONFLICT(repo_key) DO UPDATE SET config_json = excluded.config_json",
            )
            .bind(repo_key)
            .bind(serde_json::to_string(config)?)
            .execute(&self.pool)
            .await?;
        } else {
            sqlx::query("DELETE FROM local_pipeline_packaging WHERE repo_key = ?")
                .bind(repo_key)
                .execute(&self.pool)
                .await?;
        }
        Ok(())
    }

    /// Reads the next page of durable events after a project's last applied cursor.
    ///
    /// # Errors
    /// Returns an error if the event page cannot be loaded.
    pub async fn list_pipeline_events(
        &self,
        repo_key: &str,
        after: i64,
    ) -> Result<Vec<PipelineEvent>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT event.* FROM local_pipeline_events event
             JOIN local_pipeline_plans plan USING (plan_id, plan_version)
             WHERE plan.repo_key = ? AND event.sequence > ?
             ORDER BY event.sequence LIMIT 200",
        )
        .bind(repo_key)
        .bind(after)
        .fetch_all(&self.pool)
        .await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: PipelineClaimLimits = PipelineClaimLimits {
        project: 2,
        engine: 2,
        lease_ms: 60_000,
    };

    async fn approve_plan(
        store: &LocalSnapshotStore,
        id: &str,
        path: &str,
        version: i64,
    ) -> PipelinePlan {
        let task = format!("task_{id}");
        let now = Utc::now().to_rfc3339();
        let payload = serde_json::json!({
            "taskId": task,
            "version": version,
            "approvedVersion": version,
            "approved": true,
        });
        store
            .upsert_orchestrator_plan(
                id,
                "repo",
                path,
                "in_progress",
                &payload.to_string(),
                &now,
                &now,
            )
            .await
            .unwrap();
        PipelinePlan {
            plan_id: id.into(),
            plan_version: version,
            repo_key: "repo".into(),
            task_id: task,
            worktree_path: path.into(),
            worktree_identity: path.into(),
            execution_json: "{}".into(),
            paused: false,
        }
    }

    fn implementation(state: PipelineRunState) -> PipelineStep {
        PipelineStep {
            id: "implement".into(),
            engine: "claude_code".into(),
            writes: true,
            dependencies: vec![],
            state,
        }
    }

    async fn claim(store: &LocalSnapshotStore, engine: &str) -> Option<PipelineRun> {
        store.claim_pipeline_run(engine, LIMITS).await.unwrap()
    }

    #[tokio::test]
    async fn evicts_terminal_history_with_retired_plans_but_retains_unfinished_work() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let old = approve_plan(&store, "old", "/worktrees/old", 1).await;
        store
            .enqueue_pipeline(&old, &[implementation(PipelineRunState::Completed)])
            .await
            .unwrap();
        let active = approve_plan(&store, "active", "/worktrees/active", 1).await;
        store
            .enqueue_pipeline(&active, &[implementation(PipelineRunState::Queued)])
            .await
            .unwrap();

        for index in 0..crate::orchestrator_store::MAX_PLANS_PER_REPO {
            approve_plan(&store, &format!("new_{index}"), "/worktrees/new", 1).await;
        }
        let remaining = store.list_pipeline_runs("repo").await.unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].plan_id, "active");
        let events = store.list_pipeline_events("repo", 0).await.unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].plan_id, "active");
    }

    #[tokio::test]
    async fn claims_are_unique_and_release_fresh_dependencies() {
        let path = std::env::temp_dir().join(format!("nodal-pipeline-{}.sqlite3", Uuid::new_v4()));
        let store = LocalSnapshotStore::open_path(&path).await.unwrap();
        let second_connection = LocalSnapshotStore::open_path(&path).await.unwrap();
        let plan = approve_plan(&store, "plan", "/worktrees/plan", 1).await;
        let steps = [
            implementation(PipelineRunState::Queued),
            PipelineStep {
                id: "review".into(),
                engine: "codex".into(),
                writes: false,
                dependencies: vec!["implement".into()],
                state: PipelineRunState::Queued,
            },
        ];
        assert!(store.enqueue_pipeline(&plan, &steps).await.unwrap());
        assert!(
            !second_connection
                .enqueue_pipeline(&plan, &steps)
                .await
                .unwrap()
        );
        assert!(claim(&store, "codex").await.is_none());
        let (first, second) = tokio::join!(
            claim(&store, "claude_code"),
            claim(&second_connection, "claude_code")
        );
        assert_ne!(first.is_some(), second.is_some());
        let run = first.or(second).unwrap();
        assert!(
            !store
                .start_pipeline_run(&run.id, "wrong-lease", "{}", 16)
                .await
                .unwrap()
        );
        let lease = run.lease_token.as_deref().unwrap();
        assert!(
            store
                .start_pipeline_run(&run.id, lease, "{}", 16)
                .await
                .unwrap()
        );
        assert!(
            second_connection
                .finish_pipeline_run(&run.id, lease, PipelineOutcome::Completed, "{}")
                .await
                .unwrap()
        );
        assert_eq!(claim(&store, "codex").await.unwrap().step_id, "review");
        let events = store.list_pipeline_events("repo", 0).await.unwrap();
        assert_eq!(
            events
                .iter()
                .map(|event| event.kind.as_str())
                .collect::<Vec<_>>(),
            ["submitted", "claimed", "started", "completed", "claimed"]
        );
        assert_eq!(
            store
                .list_pipeline_events("repo", events[3].sequence)
                .await
                .unwrap()
                .len(),
            1
        );
        store.close().await;
        second_connection.close().await;
        std::fs::remove_file(&path).unwrap();
    }

    #[tokio::test]
    async fn merge_only_closes_the_current_linked_task_revision_and_plan() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let plan = approve_plan(&store, "plan", "/task", 1).await;
        store
            .enqueue_pipeline(&plan, &[implementation(PipelineRunState::Completed)])
            .await
            .unwrap();
        let payload = serde_json::json!({
            "revision": 2, "stage": "develop", "title": "Updated title",
            "externalRef": {"host":"github.com","owner":"org","repo":"project","linkedPrNumber":9}
        });
        store
            .upsert_workspace_record(&crate::UpsertWorkspaceRecord {
                id: None,
                entity_type: "agent_task".into(),
                scope_key: "repo".into(),
                record_key: plan.task_id.clone(),
                workspace_id: None,
                owner_id: None,
                visibility: None,
                status: None,
                payload_json: payload.to_string(),
                external_ref_json: None,
            })
            .await
            .unwrap();
        let mut proof = PipelineMerge {
            task_id: plan.task_id,
            task_revision: 1,
            plan_id: plan.plan_id,
            plan_version: 1,
            host: "github.com".into(),
            owner: "org".into(),
            repo: "project".into(),
            number: 9,
            head_sha: "head".into(),
        };
        assert!(!store.complete_pipeline_merge("repo", &proof).await.unwrap());
        proof.task_revision = 2;
        proof.number = 10;
        assert!(!store.complete_pipeline_merge("repo", &proof).await.unwrap());
        proof.number = 9;
        proof.plan_version = 2;
        assert!(!store.complete_pipeline_merge("repo", &proof).await.unwrap());
        proof.plan_version = 1;
        assert!(store.complete_pipeline_merge("repo", &proof).await.unwrap());
        assert!(!store.complete_pipeline_merge("repo", &proof).await.unwrap());
        let row = &store
            .list_workspace_records(Some("agent_task"), Some("repo"), false)
            .await
            .unwrap()[0];
        let saved: serde_json::Value = serde_json::from_str(&row.payload_json).unwrap();
        assert_eq!(saved["title"], "Updated title");
        assert_eq!(saved["stage"], "done");
    }

    #[tokio::test]
    async fn cancellation_wins_before_result_acceptance_and_keeps_dependencies_waiting() {
        for cancel_first in [true, false] {
            let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
            let plan = approve_plan(&store, "plan", "/task", 1).await;
            let steps = [
                implementation(PipelineRunState::Queued),
                PipelineStep {
                    id: "review".into(),
                    engine: "codex".into(),
                    writes: false,
                    dependencies: vec!["implement".into()],
                    state: PipelineRunState::Queued,
                },
            ];
            store.enqueue_pipeline(&plan, &steps).await.unwrap();
            let run = claim(&store, "claude_code").await.unwrap();
            let lease = run.lease_token.as_deref().unwrap();
            assert!(
                store
                    .start_pipeline_run(&run.id, lease, "{}", 16)
                    .await
                    .unwrap()
            );
            if cancel_first {
                assert!(store.cancel_pipeline_run("repo", &run.id).await.unwrap());
            }
            assert_eq!(
                store
                    .begin_pipeline_result(&run.id, lease, 30000)
                    .await
                    .unwrap(),
                Some(cancel_first)
            );
            assert!(!store.cancel_pipeline_run("repo", &run.id).await.unwrap());
            assert!(
                store
                    .finish_pipeline_run(
                        &run.id,
                        lease,
                        PipelineOutcome::Completed,
                        r#"{"status":"completed"}"#
                    )
                    .await
                    .unwrap()
            );
            let saved = store
                .get_pipeline_run("repo", &run.id)
                .await
                .unwrap()
                .unwrap();
            let events = store.list_pipeline_events("repo", 0).await.unwrap();
            if cancel_first {
                assert_eq!(saved.state, PipelineRunState::Cancelled);
                assert!(!saved.result_json.unwrap().contains("completed"));
                assert_eq!(events.last().unwrap().kind, "cancelled");
                assert!(claim(&store, "codex").await.is_none());
            } else {
                assert_eq!(saved.state, PipelineRunState::Completed);
                assert!(claim(&store, "codex").await.is_some());
            }
        }
    }

    #[tokio::test]
    async fn paused_and_unapproved_steps_never_consume_claims() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let plan = approve_plan(&store, "plan", "/worktrees/plan", 1).await;
        store
            .enqueue_pipeline(&plan, &[implementation(PipelineRunState::AwaitingApproval)])
            .await
            .unwrap();
        let run = store
            .list_pipeline_runs("repo")
            .await
            .unwrap()
            .pop()
            .unwrap();
        let decision_id = run.decision_id.as_deref().unwrap();
        assert!(claim(&store, "claude_code").await.is_none());
        assert!(
            !store
                .resolve_pipeline_decision("other", decision_id, true)
                .await
                .unwrap()
        );
        assert!(
            store
                .set_pipeline_paused("repo", "plan", 1, true)
                .await
                .unwrap()
        );
        assert!(
            store
                .resolve_pipeline_decision("repo", decision_id, true)
                .await
                .unwrap()
        );
        assert!(
            !store
                .resolve_pipeline_decision("repo", decision_id, false)
                .await
                .unwrap()
        );
        assert!(claim(&store, "claude_code").await.is_none());
        assert!(
            store
                .set_pipeline_paused("repo", "plan", 1, false)
                .await
                .unwrap()
        );
        let owned = claim(&store, "claude_code").await.unwrap();
        assert!(store.cancel_pipeline_run("repo", &run.id).await.unwrap());
        assert_eq!(
            store
                .begin_pipeline_result(&run.id, owned.lease_token.as_deref().unwrap(), 30000)
                .await
                .unwrap(),
            Some(true)
        );
        assert!(
            !store
                .start_pipeline_run(&run.id, owned.lease_token.as_deref().unwrap(), "{}", 16)
                .await
                .unwrap()
        );
        assert_eq!(
            store.list_pipeline_runs("repo").await.unwrap()[0].state,
            PipelineRunState::Cancelled
        );
    }

    #[tokio::test]
    async fn replacing_a_plan_fences_an_unstarted_claim() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let plan = approve_plan(&store, "plan", "/worktrees/plan", 1).await;
        let steps = [implementation(PipelineRunState::Queued)];
        store.enqueue_pipeline(&plan, &steps).await.unwrap();
        let old_claim = claim(&store, "claude_code").await.unwrap();
        let revised = approve_plan(&store, "plan", "/worktrees/plan", 2).await;
        assert!(
            !store
                .start_pipeline_run(
                    &old_claim.id,
                    old_claim.lease_token.as_deref().unwrap(),
                    "{}",
                    16
                )
                .await
                .unwrap()
        );
        assert!(store.enqueue_pipeline(&plan, &steps).await.is_err());
        store.enqueue_pipeline(&revised, &steps).await.unwrap();
        assert_eq!(claim(&store, "claude_code").await.unwrap().plan_version, 2);
        assert!(
            store
                .list_pipeline_events("repo", 0)
                .await
                .unwrap()
                .into_iter()
                .any(|event| event.plan_version == 1 && event.kind == "superseded")
        );
    }

    #[tokio::test]
    async fn an_approved_revision_does_not_reset_the_task_start_budget() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let steps = [implementation(PipelineRunState::Queued)];
        let initial = approve_plan(&store, "plan", "/worktrees/plan", 1).await;
        store.enqueue_pipeline(&initial, &steps).await.unwrap();
        let first = claim(&store, "claude_code").await.unwrap();
        let first_lease = first.lease_token.as_deref().unwrap();
        assert!(
            store
                .start_pipeline_run(&first.id, first_lease, "{}", 1)
                .await
                .unwrap()
        );
        assert!(
            store
                .finish_pipeline_run(&first.id, first_lease, PipelineOutcome::Failed, "{}")
                .await
                .unwrap()
        );
        let revised = approve_plan(&store, "plan", "/worktrees/plan", 2).await;
        store.enqueue_pipeline(&revised, &steps).await.unwrap();
        let retry = claim(&store, "claude_code").await.unwrap();
        let retry_lease = retry.lease_token.as_deref().unwrap();
        assert!(
            !store
                .start_pipeline_run(&retry.id, retry_lease, "{}", 1)
                .await
                .unwrap()
        );
        assert!(
            store
                .start_pipeline_run(&retry.id, retry_lease, "{}", 2)
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn project_and_engine_limits_apply_across_independent_worktrees() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let mut capacity = PipelineProjectLimits {
            project: 1,
            claude_code: 1,
            ..Default::default()
        };
        store
            .set_pipeline_project_limits("repo", capacity)
            .await
            .unwrap();
        for (id, engine) in [
            ("one", "claude_code"),
            ("two", "claude_code"),
            ("three", "antigravity"),
        ] {
            let plan = approve_plan(&store, id, &format!("/worktrees/{id}"), 1).await;
            let mut step = implementation(PipelineRunState::Queued);
            step.engine = engine.into();
            store.enqueue_pipeline(&plan, &[step]).await.unwrap();
        }
        assert!(claim(&store, "claude_code").await.is_some());
        assert!(claim(&store, "antigravity").await.is_none());
        capacity.project = 3;
        store
            .set_pipeline_project_limits("repo", capacity)
            .await
            .unwrap();
        assert!(claim(&store, "claude_code").await.is_none());
        assert!(claim(&store, "antigravity").await.is_some());
        assert_eq!(
            store.pipeline_project_limits("repo").await.unwrap().project,
            3
        );
        store.factory_reset().await.unwrap();
        assert_eq!(
            store.pipeline_project_limits("repo").await.unwrap().project,
            2
        );
    }

    #[tokio::test]
    async fn expired_writes_keep_the_worktree_fenced_and_late_results_are_historical() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let plan = approve_plan(&store, "plan", "/worktrees/shared", 1).await;
        store
            .enqueue_pipeline(&plan, &[implementation(PipelineRunState::Queued)])
            .await
            .unwrap();
        let run = claim(&store, "claude_code").await.unwrap();
        let lease = run.lease_token.as_deref().unwrap();
        assert!(
            store
                .start_pipeline_run(&run.id, lease, "{}", 16)
                .await
                .unwrap()
        );
        sqlx::query("UPDATE local_pipeline_runs SET lease_until_ms = 0 WHERE id = ?")
            .bind(&run.id)
            .execute(&store.pool)
            .await
            .unwrap();
        assert_eq!(store.interrupt_expired_pipeline_runs().await.unwrap(), 1);
        assert!(
            !store
                .finish_pipeline_run(&run.id, lease, PipelineOutcome::Completed, "{}")
                .await
                .unwrap()
        );
        let other = approve_plan(&store, "other", "/worktrees/shared", 1).await;
        store
            .enqueue_pipeline(&other, &[implementation(PipelineRunState::Queued)])
            .await
            .unwrap();
        assert!(claim(&store, "claude_code").await.is_none());
        store
            .set_pipeline_paused("repo", &other.plan_id, 1, true)
            .await
            .unwrap();
        let separate = approve_plan(&store, "separate", "/worktrees/separate", 1).await;
        store
            .enqueue_pipeline(&separate, &[implementation(PipelineRunState::Queued)])
            .await
            .unwrap();
        assert_eq!(
            claim(&store, "claude_code").await.unwrap().plan_id,
            "separate"
        );
        let interrupted = store
            .list_pipeline_runs("repo")
            .await
            .unwrap()
            .into_iter()
            .find(|entry| entry.id == run.id)
            .unwrap();
        assert_eq!(interrupted.state, PipelineRunState::Interrupted);
        assert!(interrupted.result_json.is_none());
        assert!(
            store
                .list_pipeline_events("repo", 0)
                .await
                .unwrap()
                .into_iter()
                .any(
                    |entry| entry.run_id.as_deref() == Some(&run.id) && entry.kind == "late_result"
                )
        );
        assert!(
            store
                .recover_pipeline_run("repo", &run.id, true)
                .await
                .unwrap()
        );
        assert!(
            !store
                .recover_pipeline_run("repo", &run.id, true)
                .await
                .unwrap()
        );
        let recovered = claim(&store, "claude_code").await.unwrap();
        assert_eq!(recovered.plan_id, run.plan_id);
        assert_eq!(recovered.attempt, 2);
        assert_ne!(recovered.lease_token, run.lease_token);
        assert!(
            !store
                .finish_pipeline_run(&run.id, lease, PipelineOutcome::Completed, "{}")
                .await
                .unwrap()
        );
        store.factory_reset().await.unwrap();
        assert!(store.list_pipeline_runs("repo").await.unwrap().is_empty());
        assert!(
            store
                .list_pipeline_events("repo", 0)
                .await
                .unwrap()
                .is_empty()
        );
    }
}
