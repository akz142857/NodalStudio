//! Device-local execution claims and event history for approved project plans.

use chrono::Utc;
use serde::{Deserialize, Serialize};
#[cfg(test)]
use sqlx::SqlitePool;
use sqlx::{Sqlite, Transaction};
use uuid::Uuid;

use crate::{
    LocalSnapshotStore, SnapshotStoreError,
    lead_follow_up::{
        NewLeadOutboxEvent, OutboxPriority, check_requirement_rework_budget_in,
        check_requirement_start_budget_in, emit_outbox_event_in, record_requirement_rework_in,
        record_requirement_run_usage_in, record_requirement_start_in,
        resolve_or_register_requirement_root_in, sha256_hex,
    },
};

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PipelinePlan {
    pub plan_id: String,
    pub plan_version: i64,
    pub repo_key: String,
    pub task_id: String,
    pub worktree_path: String,
    #[serde(skip)]
    pub worktree_identity: String,
    #[serde(skip)]
    pub execution_json: String,
    pub paused: bool,
}

/// Board projection independent of the rolling activity window.
#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PipelineBoardPlan {
    pub plan_id: String,
    pub plan_version: i64,
    pub repo_key: String,
    pub task_id: String,
    pub task_revision: Option<i64>,
    pub worktree_path: String,
    pub paused: bool,
    pub task_cancelled: bool,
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
    #[serde(skip)]
    pub start_json: Option<String>,
    #[serde(skip)]
    pub process_id: Option<i64>,
    #[serde(skip)]
    pub process_identity: Option<String>,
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
    #[serde(skip)]
    pub detail: Option<String>,
    pub at_ms: i64,
}

#[derive(Clone, Copy)]
pub struct PipelineClaimLimits {
    pub project: u32,
    pub engine: u32,
    pub lease_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct PipelinePolicy {
    pub revision: i64,
    pub autonomy: Option<String>,
    pub rollout: String,
}

impl PipelinePolicy {
    /// Only an untouched project inherits Lead's scoped review loop.
    /// Saving even the "observe" setting is an explicit project choice.
    pub fn default_lead_rework(&self) -> bool {
        self.revision == 0 && self.autonomy.is_none() && self.rollout == "observe"
    }
}

async fn advance_policy(
    tx: &mut Transaction<'_, Sqlite>,
    repo: &str,
    expected: Option<i64>,
) -> Result<(), SnapshotStoreError> {
    let changed=sqlx::query("INSERT INTO local_pipeline_policy(repo_key,revision)
        SELECT ?1,1 WHERE ?2 IS NULL OR ?2=0 OR EXISTS (SELECT 1 FROM local_pipeline_policy WHERE repo_key=?1)
        ON CONFLICT(repo_key) DO UPDATE SET revision=revision+1 WHERE ?2 IS NULL OR revision=?2")
        .bind(repo).bind(expected).execute(&mut **tx).await?;
    if changed.rows_affected() != 1 {
        return Err(SnapshotStoreError::OrchestratorConflict(
            "Project settings changed. Reload before saving.".into(),
        ));
    }
    Ok(())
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

/// A scoped correction within the approved plan. The queue commits this plan snapshot and all new
/// attempts with the failed check, or keeps just the original failure.
pub struct PipelineRework {
    pub expected_plan: String,
    pub updated_plan: String,
    pub writer_step: String,
}

pub const DEPENDENCY_STEP: &str = "nodal-dependencies";
pub const REPLAN_STEP: &str = "nodal-replan";

/// Hints from the desktop runtime. Authorization and scheduling share the failure transaction.
#[derive(Clone, Copy)]
pub enum PipelineRecovery {
    Dependencies(&'static str),
    Replan(&'static str),
    Fallback,
    Engine(&'static str),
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

#[cfg(test)]
async fn ensure_tables(pool: &SqlitePool) -> Result<(), SnapshotStoreError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    ensure_tables_in(&mut tx).await?;
    tx.commit().await?;
    Ok(())
}

pub(crate) async fn ensure_tables_in(
    tx: &mut Transaction<'_, Sqlite>,
) -> Result<(), SnapshotStoreError> {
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
        CREATE INDEX IF NOT EXISTS idx_local_pipeline_task
            ON local_pipeline_plans (repo_key, task_id, submitted_at_ms DESC, plan_id, plan_version DESC);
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
            process_identity TEXT,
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
        CREATE INDEX IF NOT EXISTS idx_local_pipeline_cancelled
            ON local_pipeline_events (plan_id, plan_version) WHERE kind = 'task_cancelled';
        CREATE TABLE IF NOT EXISTS local_pipeline_policy (
            repo_key TEXT PRIMARY KEY NOT NULL,
            revision INTEGER NOT NULL, autonomy TEXT, rollout TEXT NOT NULL DEFAULT 'observe'
        );
        CREATE TABLE IF NOT EXISTS local_pipeline_seats (
            token TEXT PRIMARY KEY NOT NULL, repo_key TEXT NOT NULL, engine TEXT NOT NULL,
            kind TEXT NOT NULL, expires_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_pipeline_seats_repo ON local_pipeline_seats(repo_key,engine);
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
    .execute(&mut **tx)
    .await?;
    let has_process_identity: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_pipeline_runs') WHERE name='process_identity')",
    )
    .fetch_one(&mut **tx)
    .await?;
    if !has_process_identity {
        sqlx::query("ALTER TABLE local_pipeline_runs ADD COLUMN process_identity TEXT")
            .execute(&mut **tx)
            .await?;
    }
    // Repair history left behind by an older desktop that missed the terminal event.
    reconcile_run_receipts(tx, None).await?;
    Ok(())
}

// A crash or renderer reload can lose delegation_completed. Reconcile only
// matching running receipts. Never synthesize test evidence or replace a report.
async fn reconcile_run_receipts(
    tx: &mut Transaction<'_, Sqlite>,
    run_id: Option<&str>,
) -> Result<(), SnapshotStoreError> {
    let mut query =
        sqlx::QueryBuilder::<Sqlite>::new("UPDATE workspace_records AS w SET updated_at=");
    query.push_bind(Utc::now().to_rfc3339()).push(
        ", version=w.version+1,
            status=CASE WHEN r.state='completed' THEN 'resolved' ELSE 'open' END,
            payload_json=json_set(w.payload_json, '$.status',
                CASE WHEN r.state='blocked' THEN 'failed' ELSE r.state END,
                '$.completedAt', strftime('%Y-%m-%dT%H:%M:%fZ', r.updated_at_ms/1000.0, 'unixepoch'))
         FROM local_pipeline_runs r JOIN local_pipeline_plans p USING(plan_id, plan_version)
         WHERE r.state IN ('interrupted','completed','failed','blocked','cancelled')
           AND w.entity_type='agent_run' AND w.workspace_id='personal'
           AND w.record_key=r.id AND w.scope_key=p.repo_key AND w.deleted_at IS NULL
           AND CASE WHEN json_valid(w.payload_json) THEN
               json_extract(w.payload_json,'$.status')='running'
               AND json_extract(w.payload_json,'$.id')=r.id
               AND json_extract(w.payload_json,'$.taskId')=p.task_id
               AND json_extract(w.payload_json,'$.repoKey')=p.repo_key
           END",
    );
    if let Some(id) = run_id {
        query.push(" AND r.id=").push_bind(id);
    }
    query.build().execute(&mut **tx).await?;
    Ok(())
}

async fn record_event_seq(
    tx: &mut Transaction<'_, Sqlite>,
    plan_id: &str,
    plan_version: i64,
    run_id: Option<&str>,
    kind: &str,
    detail: Option<&str>,
    at_ms: i64,
) -> Result<i64, SnapshotStoreError> {
    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO local_pipeline_events (plan_id, plan_version, run_id, kind, detail, at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         RETURNING sequence",
    )
    .bind(plan_id)
    .bind(plan_version)
    .bind(run_id)
    .bind(kind)
    .bind(detail)
    .bind(at_ms)
    .fetch_one(&mut **tx)
    .await?;
    Ok(seq)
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
    let _ = record_event_seq(tx, plan_id, plan_version, run_id, kind, detail, at_ms).await?;
    Ok(())
}

async fn record_run_event_seq(
    tx: &mut Transaction<'_, Sqlite>,
    run: &PipelineRun,
    kind: &str,
    detail: Option<&str>,
    at_ms: i64,
) -> Result<i64, SnapshotStoreError> {
    record_event_seq(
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

async fn record_run_event(
    tx: &mut Transaction<'_, Sqlite>,
    run: &PipelineRun,
    kind: &str,
    detail: Option<&str>,
    at_ms: i64,
) -> Result<(), SnapshotStoreError> {
    let _ = record_run_event_seq(tx, run, kind, detail, at_ms).await?;
    Ok(())
}

async fn next_attempt(
    tx: &mut Transaction<'_, Sqlite>,
    run: &PipelineRun,
    now: i64,
) -> Result<PipelineRun, SnapshotStoreError> {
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
            .bind(&run.id)
            .fetch_one(&mut **tx)
            .await?;
    Ok(next)
}

// Extract optional token usage & source from a pipeline step's result JSON.
fn extract_run_token_usage(result_json: Option<&str>) -> (Option<i64>, &'static str) {
    let Some(raw) = result_json else {
        return (None, "unknown");
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
        return (None, "unknown");
    };
    let direct = val
        .get("tokensUsed")
        .or_else(|| val.get("totalTokens"))
        .and_then(serde_json::Value::as_i64);
    let nested = val
        .get("tokenUsage")
        .or_else(|| val.get("usage"))
        .and_then(|u| {
            u.get("totalTokens")
                .or_else(|| u.get("total_tokens"))
                .and_then(serde_json::Value::as_i64)
                .or_else(|| {
                    let inp = u
                        .get("inputTokens")
                        .or_else(|| u.get("input_tokens"))
                        .and_then(serde_json::Value::as_i64)?;
                    let out = u
                        .get("outputTokens")
                        .or_else(|| u.get("output_tokens"))
                        .and_then(serde_json::Value::as_i64)?;
                    Some(inp.saturating_add(out))
                })
        });
    let tokens = direct.or(nested).filter(|t| *t >= 0);
    if tokens.is_some() {
        let source = match val
            .get("tokenSource")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("reported")
        {
            "estimated" => "estimated",
            _ => "reported",
        };
        (tokens, source)
    } else {
        (None, "unknown")
    }
}

// Helper to resolve repo_key, task_id, milestone_id, topic, and root_requirement_id for a plan.
async fn resolve_plan_outbox_context(
    tx: &mut Transaction<'_, Sqlite>,
    plan_id: &str,
    plan_version: i64,
    now_ms: i64,
) -> Result<Option<(String, String, Option<String>, Option<String>, String)>, SnapshotStoreError> {
    let plan_row: Option<(String, String)> = sqlx::query_as(
        "SELECT repo_key, task_id FROM local_pipeline_plans
         WHERE plan_id = ?1 AND plan_version = ?2",
    )
    .bind(plan_id)
    .bind(plan_version)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((repo_key, task_id)) = plan_row else {
        return Ok(None);
    };
    let milestone_id: Option<String> = sqlx::query_scalar(
        "SELECT milestone_id FROM local_milestone_tasks
         WHERE repo_key = ?1 AND task_id = ?2 LIMIT 1",
    )
    .bind(&repo_key)
    .bind(&task_id)
    .fetch_optional(&mut **tx)
    .await?;
    let mut topic: Option<String> = sqlx::query_scalar(
        "SELECT topic FROM local_lead_requests WHERE repo = ?1 AND task_id = ?2 LIMIT 1",
    )
    .bind(&repo_key)
    .bind(&task_id)
    .fetch_optional(&mut **tx)
    .await?
    .filter(|s: &String| !s.trim().is_empty());
    if topic.is_none()
        && let Some(ref mid) = milestone_id
    {
        topic = sqlx::query_scalar(
            "SELECT parent_topic FROM local_milestones WHERE repo_key = ?1 AND id = ?2 LIMIT 1",
        )
        .bind(&repo_key)
        .bind(mid)
        .fetch_optional(&mut **tx)
        .await?
        .filter(|s: &String| !s.trim().is_empty());
    }
    let root_id = resolve_or_register_requirement_root_in(
        tx,
        &repo_key,
        Some(&task_id),
        Some(plan_id),
        topic.as_deref(),
        milestone_id.as_deref(),
        None,
        now_ms,
    )
    .await?;
    Ok(Some((repo_key, task_id, milestone_id, topic, root_id)))
}

// An older task may have explicitly disabled or restricted automatic fixes.
// For new tasks, do not repeat an already failed check on the same checkout.
async fn allow_rework(
    tx: &mut Transaction<'_, Sqlite>,
    failed: &PipelineRun,
    now: i64,
) -> Result<bool, SnapshotStoreError> {
    let (repo_key, _task_id, raw): (String, String, String) = sqlx::query_as(
        "SELECT repo_key, task_id, execution_json FROM local_pipeline_plans WHERE plan_id=? AND plan_version=?",
    )
    .bind(&failed.plan_id)
    .bind(failed.plan_version)
    .fetch_one(&mut **tx)
    .await?;
    // Enforce non-prunable root requirement rework budget across plan versions and replacement tasks,
    // while retaining all existing stricter per-plan/per-task limits below.
    if let Some((_, _, _, _, root_id)) =
        resolve_plan_outbox_context(tx, &failed.plan_id, failed.plan_version, now).await?
        && !check_requirement_rework_budget_in(tx, &repo_key, &root_id).await?
    {
        record_run_event(
            tx,
            failed,
            "rework_exhausted",
            Some("root_requirement_budget"),
            now,
        )
        .await?;
        return Ok(false);
    }
    let config = serde_json::from_str::<serde_json::Value>(&raw).unwrap_or_default();
    let evidence = failed
        .result_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        .unwrap_or_default();
    let options = &config["options"];
    // A changing checkout is not proof of progress. Bound consecutive Lead
    // corrections even when each attempt generates different report files.
    if config["turnV2"]["leadRunId"].is_string() {
        let used: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM local_pipeline_events WHERE plan_id=? AND plan_version=? AND kind='rework'",
        )
        .bind(&failed.plan_id)
        .bind(failed.plan_version)
        .fetch_one(&mut **tx)
        .await?;
        if used >= 2 {
            record_run_event(tx, failed, "rework_exhausted", None, now).await?;
            return Ok(false);
        }
    }
    if !options.is_object() || options.get("budget").is_some() {
        let max = if evidence["verification"]["progress"] == true {
            4
        } else {
            2
        };
        let limit = options["budget"].as_i64().unwrap_or(2).clamp(0, max);
        let used: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM local_pipeline_events e
             JOIN local_pipeline_plans p USING(plan_id,plan_version)
             JOIN local_pipeline_plans q ON q.plan_id=? AND q.plan_version=?
             WHERE p.task_id=q.task_id AND p.repo_key=q.repo_key AND e.kind='rework'",
        )
        .bind(&failed.plan_id)
        .bind(failed.plan_version)
        .fetch_one(&mut **tx)
        .await?;
        return Ok(used < limit);
    }
    let fingerprint = evidence["afterFingerprint"].as_str().unwrap_or_default();
    let stalled = matches!(fingerprint, "" | "unavailable")
        || sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM local_pipeline_runs
             WHERE plan_id=? AND plan_version=? AND step_id=? AND attempt<?
             AND state='failed' AND json_valid(result_json)
             AND json_extract(result_json,'$.afterFingerprint')=?)",
        )
        .bind(&failed.plan_id)
        .bind(failed.plan_version)
        .bind(&failed.step_id)
        .bind(failed.attempt)
        .bind(fingerprint)
        .fetch_one(&mut **tx)
        .await?;
    if stalled {
        record_run_event(tx, failed, "rework_stalled", None, now).await?;
    }
    Ok(!stalled)
}

// Re-read the rollout switch under the same write lock as the follow-up.
// Clients predating verification have no policy snapshot and retain their original gates.
async fn can_automate(
    tx: &mut Transaction<'_, Sqlite>,
    run: &PipelineRun,
) -> Result<bool, SnapshotStoreError> {
    Ok(sqlx::query_scalar(
        "SELECT CASE WHEN NOT json_valid(q.execution_json) THEN 0
            WHEN json_type(q.execution_json, '$.policy') IS NULL
              THEN json_extract(a.payload_json,'$.autonomyLevel')='L4'
            ELSE COALESCE(json_extract(q.execution_json,'$.policy.rollout')='auto'
              AND p.rollout='auto'
              AND (p.autonomy IS NULL OR p.autonomy >= json_extract(a.payload_json,'$.autonomyLevel'))
              AND (json_extract(a.payload_json,'$.autonomyLevel')='L4'
                OR (json_extract(q.execution_json,'$.approvedPlanRework')=1
                  AND (json_extract(a.payload_json,'$.autonomyLevel')='L3'
                    OR (json_extract(a.payload_json,'$.autonomyLevel')='L2'
                      AND json_extract(a.payload_json,'$.approvedByHuman')=1)))),0) END
         FROM local_pipeline_plans q JOIN local_orchestrator_plans a ON a.id=q.plan_id
         LEFT JOIN local_pipeline_policy p ON p.repo_key=q.repo_key
         WHERE q.plan_id=? AND q.plan_version=?",
    )
    .bind(&run.plan_id)
    .bind(run.plan_version)
    .fetch_optional(&mut **tx)
    .await?
    .unwrap_or(false))
}

async fn retry_environment(
    tx: &mut Transaction<'_, Sqlite>,
    run: &PipelineRun,
    now: i64,
) -> Result<bool, SnapshotStoreError> {
    // Never replay a writer with a potentially partial side effect.
    if (run.writes && run.engine != "local_test")
        || run.cancel_requested
        || run.decision_id.is_some()
        || run.started_at_ms.is_none()
    {
        return Ok(false);
    }
    let Some(result) = run
        .result_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
    else {
        return Ok(false);
    };
    if result["contractViolation"] == true
        || result["mutatedWorkspace"] == true
        || !(matches!(
            result["providerFailure"].as_str(),
            Some("connection" | "rate_limit")
        ) || result["error"]
            .as_str()
            .is_some_and(|e| e.starts_with("timeout::")))
    {
        return Ok(false);
    }
    let retries:Option<i64>=sqlx::query_scalar("SELECT (SELECT COUNT(*) FROM local_pipeline_events e JOIN local_pipeline_plans p USING(plan_id,plan_version)
        WHERE p.repo_key=q.repo_key AND p.task_id=q.task_id AND e.kind='environment_retry')
        FROM local_pipeline_plans q JOIN local_orchestrator_plans a ON a.id=q.plan_id
        WHERE q.plan_id=? AND q.plan_version=? AND json_valid(q.execution_json)
          AND json_extract(q.execution_json,'$.policy.rollout')='auto'
          AND json_extract(a.payload_json,'$.autonomyLevel')='L4' AND json_extract(a.payload_json,'$.approvedVersion')=q.plan_version
          AND json_extract(a.payload_json,'$.version')=q.plan_version AND json_extract(a.payload_json,'$.approved')=1")
        .bind(&run.plan_id).bind(run.plan_version).fetch_optional(&mut **tx).await?;
    if let Some(count @ 0..=1) = retries
        && can_automate(tx, run).await?
    {
        let next = next_attempt(tx, run, now + 5_000 * (1 + count)).await?;
        record_run_event(tx, &next, "environment_retry", Some(&run.id), now).await?;
        return Ok(true);
    }
    Ok(false)
}

// Extra work is opt-in for new L4 tasks. Old submissions cannot acquire new powers on upgrade.
async fn recovery_enabled(
    tx: &mut Transaction<'_, Sqlite>,
    run: &PipelineRun,
) -> Result<bool, SnapshotStoreError> {
    Ok(!run.cancel_requested
        && run.started_at_ms.is_some()
        && run.decision_id.is_none()
        && can_automate(tx, run).await?
        && sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM local_pipeline_plans q
              JOIN local_orchestrator_plans a ON a.id=q.plan_id
              JOIN local_pipeline_policy p ON p.repo_key=q.repo_key
              WHERE q.plan_id=?1 AND q.plan_version=?2
                AND json_extract(q.execution_json,'$.options.autonomousRecovery')=1
                AND json_extract(q.execution_json,'$.policy.revision')=p.revision
                AND json_extract(q.execution_json,'$.policy.rollout')='auto'
                AND json_extract(a.payload_json,'$.autonomyLevel')='L4'
                AND json_extract(a.payload_json,'$.approvedVersion')=?2
                AND json_extract(a.payload_json,'$.version')=?2
                AND json_extract(a.payload_json,'$.approved')=1
                AND NOT EXISTS(SELECT 1 FROM local_pipeline_runs r
                    WHERE r.plan_id=q.plan_id AND r.plan_version=q.plan_version
                      AND (r.cancel_requested OR r.state IN ('cancelled','interrupted'))))",
        )
        .bind(&run.plan_id)
        .bind(run.plan_version)
        .fetch_one(&mut **tx)
        .await?)
}

// An auxiliary run holds its own lease, process ID and budget slot. A failed or
// cancelled prerequisite can never release the original test or the next writer.
async fn prerequisite(
    tx: &mut Transaction<'_, Sqlite>,
    failed: &PipelineRun,
    next: &PipelineRun,
    step: &str,
    engine: &str,
    now: i64,
) -> Result<(), SnapshotStoreError> {
    let helper: PipelineRun = sqlx::query_as(
        "INSERT INTO local_pipeline_runs
            (id,plan_id,plan_version,step_id,attempt,engine,writes,dependencies_json,state,updated_at_ms)
         VALUES (?1,?2,?3,?4,1+(SELECT COALESCE(MAX(attempt),0) FROM local_pipeline_runs
             WHERE plan_id=?2 AND plan_version=?3 AND step_id=?4),?5,?6,'[]','queued',?7)
         RETURNING *")
        .bind(Uuid::new_v4().to_string()).bind(&failed.plan_id).bind(failed.plan_version)
        .bind(step).bind(engine).bind(step == DEPENDENCY_STEP).bind(now)
        .fetch_one(&mut **tx).await?;
    sqlx::query(
        "UPDATE local_pipeline_runs SET dependencies_json=json_insert(dependencies_json,'$[#]',?1)
        WHERE id=?2 AND NOT EXISTS (SELECT 1 FROM json_each(dependencies_json) WHERE value=?1)",
    )
    .bind(step)
    .bind(&next.id)
    .execute(&mut **tx)
    .await?;
    record_run_event(tx, &helper, step, Some(&failed.id), now).await
}

async fn switch_engine(
    tx: &mut Transaction<'_, Sqlite>,
    run: &PipelineRun,
    engine: &str,
    now: i64,
) -> Result<bool, SnapshotStoreError> {
    if !matches!(engine, "codex" | "claude_code" | "antigravity")
        || (engine == "antigravity" && !run.writes)
        || run.engine == "local_test"
    {
        return Ok(false);
    }
    let allowed:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM local_pipeline_plans p
        WHERE p.plan_id=?1 AND p.plan_version=?2
        AND json_extract(p.execution_json,'$.options.crossEngineRecovery')=1
        AND json_extract(p.execution_json,'$.options.collaboration') IS NULL
        AND NOT EXISTS(SELECT 1 FROM local_pipeline_runs r WHERE r.plan_id=?1 AND r.plan_version=?2 AND r.step_id=?3 AND r.engine=?4))")
        .bind(&run.plan_id).bind(run.plan_version).bind(&run.step_id).bind(engine).fetch_one(&mut **tx).await?;
    if !allowed {
        return Ok(false);
    }
    let mut next = next_attempt(tx, run, now).await?;
    sqlx::query("UPDATE local_pipeline_runs SET engine=? WHERE id=?")
        .bind(engine)
        .bind(&next.id)
        .execute(&mut **tx)
        .await?;
    next.engine = engine.into();
    record_run_event(tx, &next, "engine_fallback", Some(&run.id), now).await?;
    Ok(true)
}

async fn recover_blocker(
    tx: &mut Transaction<'_, Sqlite>,
    run: &PipelineRun,
    recovery: PipelineRecovery,
    now: i64,
) -> Result<bool, SnapshotStoreError> {
    if !recovery_enabled(tx, run).await? {
        return Ok(false);
    }
    if let PipelineRecovery::Engine(engine) = recovery {
        return switch_engine(tx, run, engine, now).await;
    }
    let kind = match recovery {
        PipelineRecovery::Dependencies(_) => DEPENDENCY_STEP,
        PipelineRecovery::Fallback => "model_fallback",
        PipelineRecovery::Replan(_) | PipelineRecovery::Engine(_) => return Ok(false),
    };
    let used:bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM local_pipeline_events e JOIN local_pipeline_runs r ON e.run_id=r.id
            WHERE e.plan_id=? AND e.plan_version=? AND e.kind=? AND (? OR r.step_id=?))")
        .bind(&run.plan_id).bind(run.plan_version).bind(kind).bind(kind==DEPENDENCY_STEP)
        .bind(&run.step_id).fetch_one(&mut **tx).await?;
    if used {
        return Ok(false);
    }
    let next = next_attempt(tx, run, now).await?;
    if let PipelineRecovery::Dependencies(engine) = recovery {
        prerequisite(tx, run, &next, DEPENDENCY_STEP, engine, now).await?;
        record_run_event(tx, &next, "retried", Some(&run.id), now).await?;
    } else {
        record_run_event(tx, &next, kind, Some(&run.id), now).await?;
    }
    Ok(true)
}

// The default is local to a live Lead receipt. It never enables project-wide
// automation, fallback engines, dependency installation or rerunning a test job.
async fn can_rework(
    tx: &mut Transaction<'_, Sqlite>,
    failed: &PipelineRun,
    requested: bool,
) -> Result<bool, SnapshotStoreError> {
    let (lead, permitted, inherited, read_only_retry): (bool, bool, bool, bool) = sqlx::query_as(
        "SELECT q.task_id LIKE 'lead-%',
          EXISTS(SELECT 1 FROM local_lead_permits l JOIN local_lead_requests r
            ON l.repo=r.repo AND l.task_id=r.task_id AND r.plan=l.plan AND r.version=l.version
            WHERE l.repo=q.repo_key AND l.task_id=q.task_id AND l.plan=q.plan_id AND l.version=q.plan_version
              AND r.run=json_extract(q.execution_json,'$.turnV2.leadRunId') AND r.identity=q.worktree_identity),
          COALESCE(json_extract(q.execution_json,'$.approvedPlanRework')=1
            AND json_extract(q.execution_json,'$.policy.rollout')='observe'
            AND json_extract(q.execution_json,'$.policy.revision')=0
            AND json_extract(q.execution_json,'$.options.confirmEach')=0
            AND NOT EXISTS (SELECT 1 FROM local_pipeline_policy WHERE repo_key=q.repo_key)
            AND json_extract(a.payload_json,'$.autonomyLevel') IN ('L3','L4'),0),
          EXISTS(SELECT 1 FROM local_pipeline_events WHERE run_id=? AND kind='retried' AND detail IS NULL)
         FROM local_pipeline_plans q JOIN local_orchestrator_plans a ON a.id=q.plan_id
         WHERE q.plan_id=? AND q.plan_version=?",
    )
    .bind(&failed.id)
    .bind(&failed.plan_id)
    .bind(failed.plan_version)
    .fetch_one(&mut **tx)
    .await?;
    if lead && (!permitted || (read_only_retry && !requested)) {
        return Ok(false);
    }
    if lead && inherited && !failed.writes && failed.engine != "local_test" {
        return Ok(true);
    }
    can_automate(tx, failed).await
}

async fn queue_rework(
    tx: &mut Transaction<'_, Sqlite>,
    failed: &PipelineRun,
    fix: &PipelineRework,
    recovery: Option<PipelineRecovery>,
    requested: bool,
    now: i64,
) -> Result<bool, SnapshotStoreError> {
    // Only latest attempts count. Never reactivate cancelled, interrupted,
    // declined or blocked work. The scheduler still observes the pause flag.
    let latest: Vec<PipelineRun> = sqlx::query_as(
        "SELECT r.* FROM local_pipeline_runs r
         WHERE r.plan_id = ? AND r.plan_version = ?
           AND NOT EXISTS (SELECT 1 FROM local_pipeline_runs newer
             WHERE newer.plan_id=r.plan_id AND newer.plan_version=r.plan_version
               AND newer.step_id=r.step_id AND newer.attempt>r.attempt)",
    )
    .bind(&failed.plan_id)
    .bind(failed.plan_version)
    .fetch_all(&mut **tx)
    .await?;
    if !can_rework(tx, failed, requested).await?
        || !latest.iter().any(|r| r.id == failed.id)
        || !latest.iter().any(|r| {
            r.step_id == fix.writer_step
                && r.writes
                && r.engine != "local_test"
                && r.state == PipelineRunState::Completed
        })
        || latest.iter().any(|r| {
            r.cancel_requested
                || r.decision_id.is_some()
                || (r.id != failed.id
                    && !matches!(
                        r.state,
                        PipelineRunState::Completed | PipelineRunState::Queued
                    ))
        })
    {
        return Ok(false);
    }
    if !allow_rework(tx, failed, now).await? {
        return Ok(false);
    }
    let changed = sqlx::query(
        "UPDATE local_orchestrator_plans
         SET payload_json = ?1, updated_at = json_extract(?1, '$.updatedAt')
         WHERE id = ?2 AND payload_json = ?3
           AND json_extract(payload_json, '$.version') = ?4
           AND json_extract(payload_json, '$.approvedVersion') = ?4
           AND json_extract(payload_json, '$.approved') = 1",
    )
    .bind(&fix.updated_plan)
    .bind(&failed.plan_id)
    .bind(&fix.expected_plan)
    .bind(failed.plan_version)
    .execute(&mut **tx)
    .await?;
    if changed.rows_affected() == 0 {
        return Ok(false);
    }
    for old in latest {
        let writer = old.step_id == fix.writer_step;
        if matches!(
            old.step_id.as_str(),
            "project-baseline" | DEPENDENCY_STEP | REPLAN_STEP
        ) || old.state == PipelineRunState::Queued
            || (!writer && old.writes && old.engine != "local_test")
        {
            continue;
        }
        let next = next_attempt(tx, &old, now).await?;
        if writer
            && let Some(PipelineRecovery::Replan(engine)) = recovery
            && recovery_enabled(tx, failed).await?
        {
            prerequisite(tx, failed, &next, REPLAN_STEP, engine, now).await?;
        }
        let kind = if writer { "rework" } else { "retried" };
        record_run_event(tx, &next, kind, Some(&failed.id), now).await?;
    }
    if let Some((repo_key, task_id, _, _, root_id)) =
        resolve_plan_outbox_context(tx, &failed.plan_id, failed.plan_version, now).await?
    {
        record_requirement_rework_in(tx, &repo_key, &root_id, now).await?;
        crate::milestones::invalidate_milestone_downstream_in(
            tx,
            &repo_key,
            &task_id,
            "upstream_rework_queued",
            now,
        )
        .await?;
    }
    Ok(true)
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

async fn check_policy_revision(
    tx: &mut Transaction<'_, Sqlite>,
    plan: &PipelinePlan,
) -> Result<(), SnapshotStoreError> {
    if let Some(revision) = serde_json::from_str::<serde_json::Value>(&plan.execution_json)
        .ok()
        .and_then(|v| v["policy"]["revision"].as_i64())
    {
        let actual: i64 = sqlx::query_scalar(
            "SELECT COALESCE((SELECT revision FROM local_pipeline_policy WHERE repo_key=?),0)",
        )
        .bind(&plan.repo_key)
        .fetch_one(&mut **tx)
        .await?;
        if actual != revision {
            return Err(SnapshotStoreError::OrchestratorConflict(
                "Refresh project settings before queuing.".into(),
            ));
        }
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
    #[allow(clippy::too_many_lines)]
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
        check_policy_revision(&mut tx, plan).await?;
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
        crate::lead_requests::bind_submission(&mut tx, plan).await?;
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
        if let Some((repo_key, task_id, milestone_id, topic, root_id)) =
            resolve_plan_outbox_context(&mut tx, &plan.plan_id, plan.plan_version, now).await?
        {
            let summary = serde_json::json!({
                "planId": plan.plan_id,
                "planVersion": plan.plan_version,
                "taskId": task_id,
                "stepCount": steps.len(),
            })
            .to_string();
            let digest = sha256_hex(&format!("submitted|{}|{}", plan.plan_id, plan.plan_version));
            emit_outbox_event_in(
                &mut tx,
                &NewLeadOutboxEvent {
                    repo_key: &repo_key,
                    repository_id: None,
                    object_type: "plan",
                    object_id: &plan.plan_id,
                    revision: plan.plan_version,
                    trigger_kind: "step_submitted",
                    priority: OutboxPriority::Routine,
                    evidence_digest: &digest,
                    scope_json: "{}",
                    summary_json: &summary,
                    root_requirement_id: Some(&root_id),
                    milestone_id: milestone_id.as_deref(),
                    topic: topic.as_deref(),
                    task_id: Some(&task_id),
                    plan_id: Some(&plan.plan_id),
                    plan_version: Some(plan.plan_version),
                    handled_by_rework: false,
                    occurred_at_ms: now,
                },
            )
            .await?;
        }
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
        let claim_sql = format!(
            "UPDATE local_pipeline_runs
             SET state = 'claimed', lease_token = ?1, lease_until_ms = ?2, updated_at_ms = ?3
             WHERE id = (
                SELECT run.id
                FROM local_pipeline_runs run
                JOIN local_pipeline_plans queue USING (plan_id, plan_version)
                JOIN local_orchestrator_plans plan ON plan.id = run.plan_id
                LEFT JOIN local_pipeline_settings settings ON settings.repo_key = queue.repo_key
                WHERE run.state = 'queued' AND run.updated_at_ms<=?3 AND run.engine = ?4 AND queue.paused = 0
                  AND json_extract(plan.payload_json, '$.version') = run.plan_version
                  AND (queue.task_id NOT LIKE 'lead-%' OR EXISTS (SELECT 1 FROM local_lead_permits l
                     WHERE l.repo=queue.repo_key AND l.task_id=queue.task_id
                       AND l.plan=queue.plan_id AND l.version=queue.plan_version))
                  AND json_extract(plan.payload_json, '$.approvedVersion') = run.plan_version
                  AND json_extract(plan.payload_json, '$.approved') = 1
                  AND {}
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
                          (scope.worktree_path = queue.worktree_path OR
                           (queue.worktree_identity <> '' AND scope.worktree_identity = queue.worktree_identity))
                          AND (active.writes OR run.writes)
                        )
                      )
                  )
                  AND (
                    SELECT COUNT(*) FROM local_pipeline_runs active
                    JOIN local_pipeline_plans scope USING (plan_id, plan_version)
                    WHERE active.state IN ('claimed', 'running') AND scope.repo_key = queue.repo_key
                  ) + (SELECT COUNT(*) FROM local_pipeline_seats extra
                       WHERE extra.repo_key = queue.repo_key AND extra.expires_ms > ?3
                  ) < COALESCE(json_extract(settings.limits_json, '$.project'), ?5)
                  AND (
                    SELECT COUNT(*) FROM local_pipeline_runs active
                    JOIN local_pipeline_plans scope USING (plan_id, plan_version)
                    WHERE active.state IN ('claimed', 'running')
                      AND active.engine = run.engine AND scope.repo_key = queue.repo_key
                  ) + (SELECT COUNT(*) FROM local_pipeline_seats extra
                       WHERE extra.repo_key = queue.repo_key AND extra.expires_ms > ?3 AND extra.engine = run.engine
                  ) < COALESCE(json_extract(settings.limits_json, '$.' || run.engine), ?6)
                ORDER BY CASE WHEN json_valid(queue.execution_json) THEN
                  COALESCE(json_extract(queue.execution_json,'$.options.priority'),0) ELSE 0 END DESC, run.updated_at_ms, queue.submitted_at_ms, run.rowid
                LIMIT 1
             )
             RETURNING *",
            crate::milestones::MILESTONE_DEPENDENCY_GATE_SQL
        );
        let run: Option<PipelineRun> = sqlx::query_as(sqlx::AssertSqlSafe(claim_sql))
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
    #[allow(clippy::too_many_lines)]
    pub async fn start_pipeline_run(
        &self,
        id: &str,
        lease: &str,
        start_json: &str,
        task_start_limit: u32,
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().timestamp_millis();
        let start_sql = format!(
            "UPDATE local_pipeline_runs
             SET state = 'running', started_at_ms = ?1, updated_at_ms = ?1, start_json = ?4
             WHERE id = ?2 AND state = 'claimed' AND lease_token = ?3 AND lease_until_ms > ?1
               AND EXISTS (
                   SELECT 1 FROM local_pipeline_plans queue
                   JOIN local_orchestrator_plans plan ON plan.id = queue.plan_id
                   WHERE queue.plan_id = local_pipeline_runs.plan_id
                     AND queue.plan_version = local_pipeline_runs.plan_version
                     AND queue.paused = 0
                     AND json_extract(plan.payload_json, '$.version') = queue.plan_version
                     AND (queue.task_id NOT LIKE 'lead-%' OR EXISTS (SELECT 1 FROM local_lead_permits l
                       WHERE l.repo=queue.repo_key AND l.task_id=queue.task_id
                         AND l.plan=queue.plan_id AND l.version=queue.plan_version))
                     AND json_extract(plan.payload_json, '$.approvedVersion') = queue.plan_version
                     AND json_extract(plan.payload_json, '$.approved') = 1
                     AND {}
                     AND (
                         SELECT COUNT(*) FROM local_pipeline_runs attempt
                         JOIN local_pipeline_plans prior USING (plan_id, plan_version)
                         WHERE prior.repo_key = queue.repo_key AND prior.task_id = queue.task_id
                           AND attempt.started_at_ms IS NOT NULL
                     ) < ?5
               )
             RETURNING *",
            crate::milestones::MILESTONE_DEPENDENCY_GATE_SQL
        );
        let run: Option<PipelineRun> = sqlx::query_as(sqlx::AssertSqlSafe(start_sql))
            .bind(now)
            .bind(id)
            .bind(lease)
            .bind(start_json)
            .bind(i64::from(task_start_limit))
            .fetch_optional(&mut *tx)
            .await?;
        let mut started_ok = false;
        if let Some(ref run) = run {
            if let Some((repo_key, task_id, milestone_id, topic, root_id)) =
                resolve_plan_outbox_context(&mut tx, &run.plan_id, run.plan_version, now).await?
            {
                let enforce_root_start_budget =
                    task_id.starts_with("lead-") || milestone_id.is_some();
                if enforce_root_start_budget
                    && !check_requirement_start_budget_in(&mut tx, &repo_key, &root_id).await?
                {
                    // Transition cleanly to explicit `blocked` state (releasing lease) instead of
                    // rolling back into a zombie `claimed` retry loop!
                    let blocked_json = serde_json::json!({
                        "status": "blocked",
                        "error": "root_start_budget_exhausted::Root requirement start budget exhausted. Authorize additional requirement budget and retry to continue.",
                        "rootRequirementId": root_id,
                    })
                    .to_string();
                    sqlx::query(
                        "UPDATE local_pipeline_runs
                         SET state = 'blocked',
                             started_at_ms = NULL,
                             lease_until_ms = NULL,
                             result_json = ?1,
                             updated_at_ms = ?2
                         WHERE id = ?3",
                    )
                    .bind(&blocked_json)
                    .bind(now)
                    .bind(&run.id)
                    .execute(&mut *tx)
                    .await?;
                    let ev_seq = record_run_event_seq(
                        &mut tx,
                        run,
                        "blocked",
                        Some("root_start_budget_exhausted"),
                        now,
                    )
                    .await?;
                    let summary = serde_json::json!({
                        "runId": run.id,
                        "stepId": run.step_id,
                        "attempt": run.attempt,
                        "engine": run.engine,
                        "rootRequirementId": root_id,
                        "error": "root_start_budget_exhausted::Root requirement start budget exhausted.",
                    })
                    .to_string();
                    let digest = sha256_hex(&format!(
                        "root_start_budget_exhausted|{}|{}|{}",
                        run.id, run.attempt, ev_seq
                    ));
                    emit_outbox_event_in(
                        &mut tx,
                        &NewLeadOutboxEvent {
                            repo_key: &repo_key,
                            repository_id: None,
                            object_type: "task",
                            object_id: &task_id,
                            revision: ev_seq,
                            trigger_kind: "root_start_budget_exhausted",
                            priority: OutboxPriority::Critical,
                            evidence_digest: &digest,
                            scope_json: "{}",
                            summary_json: &summary,
                            root_requirement_id: Some(&root_id),
                            milestone_id: milestone_id.as_deref(),
                            topic: topic.as_deref(),
                            task_id: Some(&task_id),
                            plan_id: Some(&run.plan_id),
                            plan_version: Some(run.plan_version),
                            handled_by_rework: false,
                            occurred_at_ms: now,
                        },
                    )
                    .await?;
                } else {
                    if enforce_root_start_budget {
                        record_requirement_start_in(&mut tx, &repo_key, &root_id, now).await?;
                    }
                    let ev_seq = record_run_event_seq(&mut tx, run, "started", None, now).await?;
                    let summary = serde_json::json!({
                        "runId": run.id,
                        "stepId": run.step_id,
                        "attempt": run.attempt,
                        "engine": run.engine,
                    })
                    .to_string();
                    let digest = sha256_hex(&format!("started|{}|{}", run.id, run.attempt));
                    emit_outbox_event_in(
                        &mut tx,
                        &NewLeadOutboxEvent {
                            repo_key: &repo_key,
                            repository_id: None,
                            object_type: "run",
                            object_id: &run.plan_id,
                            revision: ev_seq,
                            trigger_kind: "step_started",
                            priority: OutboxPriority::Routine,
                            evidence_digest: &digest,
                            scope_json: "{}",
                            summary_json: &summary,
                            root_requirement_id: Some(&root_id),
                            milestone_id: milestone_id.as_deref(),
                            topic: topic.as_deref(),
                            task_id: Some(&task_id),
                            plan_id: Some(&run.plan_id),
                            plan_version: Some(run.plan_version),
                            handled_by_rework: false,
                            occurred_at_ms: now,
                        },
                    )
                    .await?;
                    started_ok = true;
                }
            } else {
                record_run_event(&mut tx, run, "started", None, now).await?;
                started_ok = true;
            }
        }
        tx.commit().await?;
        Ok(started_ok)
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
        self.set_pipeline_process_with_identity(id, lease, process_id, None)
            .await
    }

    /// Records the native child process and its OS-verified start identity for an owned running step.
    ///
    /// # Errors
    /// Returns an error if the launch cannot be associated with its claim.
    pub async fn set_pipeline_process_with_identity(
        &self,
        id: &str,
        lease: &str,
        process_id: u32,
        process_identity: Option<&str>,
    ) -> Result<bool, SnapshotStoreError> {
        let now = Utc::now().timestamp_millis();
        let result = sqlx::query(
            "UPDATE local_pipeline_runs SET process_id = ?1, process_identity = ?5
             WHERE id = ?2 AND lease_token = ?3 AND lease_until_ms > ?4
               AND state = 'running' AND process_id IS NULL AND cancel_requested = 0",
        )
        .bind(i64::from(process_id))
        .bind(id)
        .bind(lease)
        .bind(now)
        .bind(process_identity)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    /// Release only the exact idle native process owned by a still-live claim.
    /// A cancelled or expired run keeps its PID for recovery and must kill the child.
    ///
    /// # Errors
    /// Returns an error if the ownership check cannot be committed.
    pub async fn detach_idle_pipeline_process(
        &self,
        id: &str,
        lease: &str,
        pid: u32,
    ) -> Result<bool, SnapshotStoreError> {
        let result = sqlx::query(
            "UPDATE local_pipeline_runs SET process_id = NULL, process_identity = NULL
             WHERE id = ? AND lease_token = ? AND process_id = ?
               AND state = 'running' AND cancel_requested = 0 AND lease_until_ms > ?",
        )
        .bind(id)
        .bind(lease)
        .bind(i64::from(pid))
        .bind(Utc::now().timestamp_millis())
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
        self.finish_pipeline_run_with_rework(id, lease, outcome, result_json, None)
            .await
    }

    /// Publishes an owned result and any eligible follow-up in one transaction.
    ///
    /// # Errors
    /// Returns an error if the result or follow-up cannot be saved.
    pub async fn finish_pipeline_run_with_rework(
        &self,
        id: &str,
        lease: &str,
        outcome: PipelineOutcome,
        result_json: &str,
        rework: Option<&PipelineRework>,
    ) -> Result<bool, SnapshotStoreError> {
        self.finish_pipeline_run_with_recovery(id, lease, outcome, result_json, rework, None)
            .await
    }

    /// Includes later rework attempts of the same step, never other steps or revisions.
    ///
    /// # Errors
    /// Returns an error if the switch journal cannot be read.
    pub async fn pipeline_engine_fallback(
        &self,
        run: &PipelineRun,
    ) -> Result<bool, SnapshotStoreError> {
        Ok(sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM local_pipeline_events e JOIN local_pipeline_runs r ON r.id=e.run_id
            WHERE e.plan_id=? AND e.plan_version=? AND r.step_id=? AND r.engine=? AND r.attempt<=? AND e.kind='engine_fallback')")
            .bind(&run.plan_id).bind(run.plan_version).bind(&run.step_id).bind(&run.engine).bind(run.attempt)
            .fetch_one(&self.pool).await?)
    }

    /// True only for a journaled switch of this particular step in this revision.
    ///
    /// # Errors
    /// Returns an error if the journal cannot be read.
    pub async fn pipeline_model_fallback(
        &self,
        run: &PipelineRun,
    ) -> Result<bool, SnapshotStoreError> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM local_pipeline_events e
             JOIN local_pipeline_runs r ON r.id=e.run_id
             WHERE e.plan_id=? AND e.plan_version=? AND r.step_id=? AND r.attempt<=?
             AND e.kind='model_fallback')",
        )
        .bind(&run.plan_id)
        .bind(run.plan_version)
        .bind(&run.step_id)
        .bind(run.attempt)
        .fetch_one(&self.pool)
        .await?)
    }

    /// Adopt a prior rejected Lead review only after a fresh foreground repair request.
    /// The grant and all attempts commit together or not at all.
    ///
    /// # Errors
    /// Returns an error if the saved review or plan cannot be read or journaled.
    pub async fn resume_lead_rework(
        &self,
        submission: &PipelinePlan,
        failed: &PipelineRun,
        fix: &PipelineRework,
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let changed = sqlx::query(
            "UPDATE local_pipeline_plans SET execution_json=json_set(execution_json,'$.approvedPlanRework',json('true'))
             WHERE plan_id=? AND plan_version=? AND repo_key=? AND execution_json=? AND paused=0
              AND task_id LIKE 'lead-%' AND worktree_identity=?
              AND EXISTS(SELECT 1 FROM local_pipeline_runs r WHERE r.id=? AND r.state='failed'
                AND r.plan_id=local_pipeline_plans.plan_id AND r.plan_version=local_pipeline_plans.plan_version
                AND r.writes=0 AND r.cancel_requested=0 AND r.recovered_at_ms IS NULL AND r.result_json=?
                AND json_extract(r.result_json,'$.specialistVerdict')='REQUEST_CHANGES')",
        )
        .bind(&failed.plan_id)
        .bind(failed.plan_version)
        .bind(&submission.repo_key)
        .bind(&submission.execution_json)
        .bind(&submission.worktree_identity)
        .bind(&failed.id)
        .bind(&failed.result_json)
        .execute(&mut *tx)
        .await?;
        let now = Utc::now().timestamp_millis();
        if changed.rows_affected() != 1
            || !queue_rework(&mut tx, failed, fix, None, true, now).await?
        {
            tx.rollback().await?;
            return Ok(false);
        }
        if let Some((repo_key, task_id, milestone_id, topic, root_id)) =
            resolve_plan_outbox_context(&mut tx, &failed.plan_id, failed.plan_version, now).await?
        {
            let summary = serde_json::json!({
                "runId": failed.id,
                "stepId": failed.step_id,
                "attempt": failed.attempt,
                "engine": failed.engine,
                "state": "failed",
                "handledByRework": true,
                "resumedByLead": true,
            })
            .to_string();
            let digest = sha256_hex(&format!(
                "resume_rework|{}|{}|{}",
                failed.id, failed.attempt, now
            ));
            emit_outbox_event_in(
                &mut tx,
                &NewLeadOutboxEvent {
                    repo_key: &repo_key,
                    repository_id: None,
                    object_type: "task",
                    object_id: &task_id,
                    revision: failed.attempt,
                    trigger_kind: "review_rejected",
                    priority: OutboxPriority::Important,
                    evidence_digest: &digest,
                    scope_json: "{}",
                    summary_json: &summary,
                    root_requirement_id: Some(&root_id),
                    milestone_id: milestone_id.as_deref(),
                    topic: topic.as_deref(),
                    task_id: Some(&task_id),
                    plan_id: Some(&failed.plan_id),
                    plan_version: Some(failed.plan_version),
                    handled_by_rework: true,
                    occurred_at_ms: now,
                },
            )
            .await?;
        }
        tx.commit().await?;
        Ok(true)
    }

    /// Commit a result and any recovery prerequisites atomically with the normal follow-up.
    ///
    /// # Errors
    /// Returns an error if the result or follow-up cannot be saved.
    #[allow(clippy::too_many_lines)]
    pub async fn finish_pipeline_run_with_recovery(
        &self,
        id: &str,
        lease: &str,
        outcome: PipelineOutcome,
        result_json: &str,
        rework: Option<&PipelineRework>,
        recovery: Option<PipelineRecovery>,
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
            let ev_seq = record_run_event_seq(&mut tx, run, kind, None, now).await?;
            reconcile_run_receipts(&mut tx, Some(&run.id)).await?;
            let mut handled_by_rework = false;
            if run.state == PipelineRunState::Blocked {
                if let Some(action) = recovery {
                    handled_by_rework = recover_blocker(&mut tx, run, action, now).await?;
                } else if !matches!(run.step_id.as_str(), DEPENDENCY_STEP | REPLAN_STEP) {
                    handled_by_rework = retry_environment(&mut tx, run, now).await?;
                }
            }
            if run.state == PipelineRunState::Failed && let Some(fix) = rework {
                handled_by_rework = queue_rework(&mut tx, run, fix, recovery, false, now).await?;
            }
            if let Some((repo_key, task_id, milestone_id, topic, root_id)) =
                resolve_plan_outbox_context(&mut tx, &run.plan_id, run.plan_version, now).await?
            {
                let duration_ms = run
                    .started_at_ms
                    .map_or(0, |started| now.saturating_sub(started).max(0));
                let (tokens_used, token_source) =
                    extract_run_token_usage(run.result_json.as_deref());
                record_requirement_run_usage_in(
                    &mut tx,
                    &repo_key,
                    &root_id,
                    duration_ms,
                    tokens_used,
                    token_source,
                    now,
                )
                .await?;

                let parsed_result = run
                    .result_json
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
                    .unwrap_or_default();
                let (trigger_kind, priority) = match run.state {
                    PipelineRunState::Completed => ("step_completed", OutboxPriority::Routine),
                    PipelineRunState::Failed => {
                        let exhausted_or_stalled: Option<String> = sqlx::query_scalar(
                            "SELECT kind FROM local_pipeline_events
                             WHERE plan_id = ?1 AND plan_version = ?2 AND run_id = ?3
                               AND kind IN ('rework_exhausted', 'rework_stalled')
                             ORDER BY sequence DESC LIMIT 1",
                        )
                        .bind(&run.plan_id)
                        .bind(run.plan_version)
                        .bind(&run.id)
                        .fetch_optional(&mut *tx)
                        .await?;
                        let tk = if let Some(ref ev_kind) = exhausted_or_stalled {
                            if ev_kind == "rework_stalled" {
                                "rework_stalled"
                            } else {
                                "rework_exhausted"
                            }
                        } else if parsed_result["specialistVerdict"].as_str()
                            == Some("REQUEST_CHANGES")
                        {
                            "review_rejected"
                        } else if run.engine == "local_test" {
                            "test_regression"
                        } else {
                            "step_failed"
                        };
                        let prio = if handled_by_rework {
                            OutboxPriority::Important
                        } else {
                            OutboxPriority::Critical
                        };
                        (tk, prio)
                    }
                    PipelineRunState::Blocked => (
                        "step_blocked",
                        if handled_by_rework {
                            OutboxPriority::Important
                        } else {
                            OutboxPriority::Critical
                        },
                    ),
                    PipelineRunState::Cancelled => ("step_cancelled", OutboxPriority::Important),
                    _ => ("routine_progress", OutboxPriority::Routine),
                };
                let summary = serde_json::json!({
                    "runId": run.id,
                    "stepId": run.step_id,
                    "attempt": run.attempt,
                    "engine": run.engine,
                    "state": kind,
                    "handledByRework": handled_by_rework,
                    "specialistVerdict": parsed_result.get("specialistVerdict"),
                    "error": parsed_result.get("error"),
                })
                .to_string();
                let evidence_digest = sha256_hex(&format!(
                    "{}|{}|{}|{}|{}",
                    run.id,
                    run.attempt,
                    kind,
                    handled_by_rework,
                    run.result_json.as_deref().unwrap_or("")
                ));
                emit_outbox_event_in(
                    &mut tx,
                    &NewLeadOutboxEvent {
                        repo_key: &repo_key,
                        repository_id: None,
                        object_type: if priority == OutboxPriority::Routine {
                            "run"
                        } else {
                            "task"
                        },
                        object_id: if priority == OutboxPriority::Routine {
                            &run.plan_id
                        } else {
                            &task_id
                        },
                        revision: ev_seq,
                        trigger_kind,
                        priority,
                        evidence_digest: &evidence_digest,
                        scope_json: "{}",
                        summary_json: &summary,
                        root_requirement_id: Some(&root_id),
                        milestone_id: milestone_id.as_deref(),
                        topic: topic.as_deref(),
                        task_id: Some(&task_id),
                        plan_id: Some(&run.plan_id),
                        plan_version: Some(run.plan_version),
                        handled_by_rework,
                        occurred_at_ms: now,
                    },
                )
                .await?;
            }
            if matches!(
                run.state,
                PipelineRunState::Failed | PipelineRunState::Cancelled | PipelineRunState::Blocked
            ) && let Some((repo_key, task_id)) = sqlx::query_as::<_, (String, String)>(
                "SELECT repo_key, task_id FROM local_pipeline_plans WHERE plan_id = ?1 AND plan_version = ?2",
            )
            .bind(&run.plan_id)
            .bind(run.plan_version)
            .fetch_optional(&mut *tx)
            .await?
            {
                crate::milestones::invalidate_milestone_downstream_in(
                    &mut tx,
                    &repo_key,
                    &task_id,
                    &format!("upstream_run_{kind}"),
                    now,
                )
                .await?;
            }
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

    /// Reclaims unstarted Lead claims. Any possible process keeps fencing its checkout.
    ///
    /// # Errors
    /// Returns an error if interruption cannot be journaled.
    pub async fn interrupt_expired_pipeline_runs(&self) -> Result<u64, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().timestamp_millis();
        // start_pipeline_run must commit before spawning. Reuse the attempt only
        // for a still-authorized Lead lease that could never have launched.
        let reclaimed: Vec<PipelineRun> = sqlx::query_as(
            "UPDATE local_pipeline_runs AS r SET state='queued',lease_token=NULL,lease_until_ms=NULL,updated_at_ms=?1
             WHERE state='claimed' AND lease_until_ms<=?1 AND cancel_requested=0
               AND process_id IS NULL AND started_at_ms IS NULL AND start_json IS NULL
               AND EXISTS (SELECT 1 FROM local_lead_permits l JOIN local_pipeline_plans p
                 ON p.plan_id=l.plan AND p.plan_version=l.version AND p.task_id=l.task_id AND p.repo_key=l.repo
                 WHERE p.plan_id=r.plan_id AND p.plan_version=r.plan_version AND p.paused=0)
             RETURNING *"
        ).bind(now).fetch_all(&mut *tx).await?;
        for run in &reclaimed {
            record_run_event(&mut tx, run, "claim_expired", None, now).await?;
        }
        let runs: Vec<PipelineRun> = sqlx::query_as(
            "UPDATE local_pipeline_runs SET state = 'interrupted', updated_at_ms = ?1
             WHERE state IN ('claimed', 'running') AND lease_until_ms <= ?1 RETURNING *",
        )
        .bind(now)
        .fetch_all(&mut *tx)
        .await?;
        for run in &runs {
            record_run_event(&mut tx, run, "interrupted", None, now).await?;
            reconcile_run_receipts(&mut tx, Some(&run.id)).await?;
            if let Some((repo_key, task_id, milestone_id, topic, root_id)) =
                resolve_plan_outbox_context(&mut tx, &run.plan_id, run.plan_version, now).await?
            {
                let summary = serde_json::json!({
                    "runId": run.id,
                    "stepId": run.step_id,
                    "attempt": run.attempt,
                    "state": "interrupted",
                })
                .to_string();
                let digest = sha256_hex(&format!("interrupted|{}|{}", run.id, run.attempt));
                emit_outbox_event_in(
                    &mut tx,
                    &NewLeadOutboxEvent {
                        repo_key: &repo_key,
                        repository_id: None,
                        object_type: "task",
                        object_id: &task_id,
                        revision: run.attempt,
                        trigger_kind: "step_interrupted",
                        priority: OutboxPriority::Important,
                        evidence_digest: &digest,
                        scope_json: "{}",
                        summary_json: &summary,
                        root_requirement_id: Some(&root_id),
                        milestone_id: milestone_id.as_deref(),
                        topic: topic.as_deref(),
                        task_id: Some(&task_id),
                        plan_id: Some(&run.plan_id),
                        plan_version: Some(run.plan_version),
                        handled_by_rework: false,
                        occurred_at_ms: now,
                    },
                )
                .await?;
            }
        }
        tx.commit().await?;
        Ok(u64::try_from(runs.len() + reclaimed.len()).unwrap_or(u64::MAX))
    }

    /// Releases an interrupted claim or retries a user cancellation after checkout verification.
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
             WHERE id = ?2 AND recovered_at_ms IS NULL
               AND (state = 'interrupted' OR (?4 AND state = 'cancelled' AND cancel_requested = 1)
                    OR (?4 AND state = 'blocked'
                        AND json_valid(result_json)
                        AND json_extract(result_json,'$.error') LIKE 'root_start_budget_exhausted::%')
                    OR (?4 AND state = 'failed' AND writes = 0
                        AND json_extract(result_json,'$.specialistVerdict') = 'REQUEST_CHANGES'
                        AND json_extract(result_json,'$.contractViolation') = 0
                        AND json_extract(result_json,'$.executionStatus') = 'completed'))
               AND NOT EXISTS (SELECT 1 FROM local_pipeline_runs newer
                   WHERE newer.plan_id = local_pipeline_runs.plan_id
                     AND newer.plan_version = local_pipeline_runs.plan_version
                     AND newer.step_id = local_pipeline_runs.step_id
                     AND newer.attempt > local_pipeline_runs.attempt)
               AND EXISTS (
                   SELECT 1 FROM local_pipeline_plans queue
                   LEFT JOIN local_orchestrator_plans plan ON plan.id = queue.plan_id
                   WHERE queue.plan_id = local_pipeline_runs.plan_id
                     AND queue.plan_version = local_pipeline_runs.plan_version
                     AND queue.repo_key = ?3
                     AND (NOT ?4 OR (
                         NOT EXISTS (SELECT 1 FROM local_pipeline_events e WHERE e.plan_id=queue.plan_id AND e.plan_version=queue.plan_version AND kind='task_cancelled') AND
                         json_extract(plan.payload_json, '$.version') = queue.plan_version
                     AND (queue.task_id NOT LIKE 'lead-%' OR EXISTS (SELECT 1 FROM local_lead_permits l
                       WHERE l.repo=queue.repo_key AND l.task_id=queue.task_id
                         AND l.plan=queue.plan_id AND l.version=queue.plan_version))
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
        if run.state == PipelineRunState::Blocked
            && let Some((rk, _, _, _, root_id)) =
                resolve_plan_outbox_context(&mut tx, &run.plan_id, run.plan_version, now).await?
            && !check_requirement_start_budget_in(&mut tx, &rk, &root_id).await?
        {
            tx.rollback().await?;
            return Ok(false);
        }
        if run.state == PipelineRunState::Interrupted {
            record_run_event(&mut tx, &run, "recovered", None, now).await?;
        }
        if retry {
            let next = next_attempt(&mut tx, &run, now).await?;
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
                     AND (queue.task_id NOT LIKE 'lead-%' OR EXISTS (SELECT 1 FROM local_lead_permits l
                       WHERE l.repo=queue.repo_key AND l.task_id=queue.task_id
                         AND l.plan=queue.plan_id AND l.version=queue.plan_version))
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
            if let Some((rk, task_id, milestone_id, topic, root_id)) =
                resolve_plan_outbox_context(&mut tx, &run.plan_id, run.plan_version, now).await?
            {
                let summary = serde_json::json!({
                    "runId": run.id,
                    "decisionId": decision_id,
                    "approved": approved,
                })
                .to_string();
                let digest = sha256_hex(&format!("decision|{decision_id}|{approved}"));
                emit_outbox_event_in(
                    &mut tx,
                    &NewLeadOutboxEvent {
                        repo_key: &rk,
                        repository_id: None,
                        object_type: "task",
                        object_id: &task_id,
                        revision: run.attempt,
                        trigger_kind: if approved {
                            "decision_approved"
                        } else {
                            "decision_declined"
                        },
                        priority: OutboxPriority::Important,
                        evidence_digest: &digest,
                        scope_json: "{}",
                        summary_json: &summary,
                        root_requirement_id: Some(&root_id),
                        milestone_id: milestone_id.as_deref(),
                        topic: topic.as_deref(),
                        task_id: Some(&task_id),
                        plan_id: Some(&run.plan_id),
                        plan_version: Some(run.plan_version),
                        handled_by_rework: false,
                        occurred_at_ms: now,
                    },
                )
                .await?;
            }
            if !approved
                && let Some(task_id) = sqlx::query_scalar::<_, String>(
                    "SELECT task_id FROM local_pipeline_plans WHERE repo_key = ?1 AND plan_id = ?2 AND plan_version = ?3",
                )
                .bind(repo_key)
                .bind(&run.plan_id)
                .bind(run.plan_version)
                .fetch_optional(&mut *tx)
                .await?
            {
                crate::milestones::invalidate_milestone_downstream_in(
                    &mut tx,
                    repo_key,
                    &task_id,
                    "upstream_decision_declined",
                    now,
                )
                .await?;
            }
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
             WHERE repo_key = ?2 AND plan_id = ?3 AND plan_version = ?4 AND paused <> ?1
              AND (?1 OR task_id NOT LIKE 'lead-%' OR EXISTS (SELECT 1 FROM local_lead_permits
                 WHERE repo=?2 AND plan=?3 AND version=?4))
              AND NOT EXISTS (SELECT 1 FROM local_pipeline_events WHERE plan_id=?3 AND plan_version=?4 AND kind='task_cancelled')",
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
            // Serialize pause with start_pipeline_run. Work already running can finish.
            // A pre-launch worker must lose its lease even if resume immediately follows.
            if pause {
                sqlx::query(
                    "UPDATE local_pipeline_runs
                     SET state='queued', lease_token=NULL, lease_until_ms=NULL, updated_at_ms=?1
                     WHERE plan_id=?2 AND plan_version=?3 AND state='claimed'
                       AND result_json IS NULL AND cancel_requested=0",
                )
                .bind(now)
                .bind(plan_id)
                .bind(plan_version)
                .execute(&mut *tx)
                .await?;
            }
            let kind = if pause { "paused" } else { "unpaused" };
            record_event(&mut tx, plan_id, plan_version, None, kind, None, now).await?;
            if let Some((rk, task_id, milestone_id, topic, root_id)) =
                resolve_plan_outbox_context(&mut tx, plan_id, plan_version, now).await?
            {
                let summary = serde_json::json!({
                    "planId": plan_id,
                    "planVersion": plan_version,
                    "paused": pause,
                })
                .to_string();
                let digest = sha256_hex(&format!("{kind}|{plan_id}|{plan_version}|{now}"));
                emit_outbox_event_in(
                    &mut tx,
                    &NewLeadOutboxEvent {
                        repo_key: &rk,
                        repository_id: None,
                        object_type: "task",
                        object_id: &task_id,
                        revision: plan_version,
                        trigger_kind: if pause { "task_paused" } else { "task_resumed" },
                        priority: OutboxPriority::Important,
                        evidence_digest: &digest,
                        scope_json: "{}",
                        summary_json: &summary,
                        root_requirement_id: Some(&root_id),
                        milestone_id: milestone_id.as_deref(),
                        topic: topic.as_deref(),
                        task_id: Some(&task_id),
                        plan_id: Some(plan_id),
                        plan_version: Some(plan_version),
                        handled_by_rework: false,
                        occurred_at_ms: now,
                    },
                )
                .await?;
            }
        }
        tx.commit().await?;
        Ok(changed)
    }

    /// # Errors
    /// Returns an error if the full task ledger cannot be read.
    pub async fn pipeline_usage(
        &self,
        plan: &PipelinePlan,
    ) -> Result<(i64, i64, bool), SnapshotStoreError> {
        Ok(sqlx::query_as("SELECT
            (SELECT COUNT(*) FROM local_pipeline_runs r JOIN local_pipeline_plans p USING(plan_id,plan_version)
                WHERE p.repo_key=?1 AND p.task_id=?2 AND r.started_at_ms IS NOT NULL),
            (SELECT COUNT(*) FROM local_pipeline_events e JOIN local_pipeline_plans p USING(plan_id,plan_version)
                WHERE p.repo_key=?1 AND p.task_id=?2 AND e.kind='rework'),
            EXISTS(SELECT 1 FROM local_pipeline_events WHERE plan_id=?3 AND plan_version=?4 AND kind='task_cancelled')")
            .bind(&plan.repo_key).bind(&plan.task_id).bind(&plan.plan_id).bind(plan.plan_version).fetch_one(&self.pool).await?)
    }

    /// Stop every branch under the same writer lock as claims and rework.
    /// # Errors
    /// Returns an error if the cancellation cannot be journaled.
    #[allow(clippy::too_many_lines)]
    pub async fn cancel_pipeline_task(
        &self,
        repo: &str,
        plan: &str,
        version: i64,
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().timestamp_millis();
        let changed=sqlx::query("UPDATE local_pipeline_plans SET paused=1 WHERE repo_key=?1 AND plan_id=?2 AND plan_version=?3
            AND NOT EXISTS (SELECT 1 FROM local_pipeline_events WHERE plan_id=?2 AND plan_version=?3 AND kind='task_cancelled')
            AND EXISTS (SELECT 1 FROM local_pipeline_runs WHERE plan_id=?2 AND plan_version=?3 AND state IN ('queued','claimed','running','awaiting_approval'))")
            .bind(repo).bind(plan).bind(version).execute(&mut *tx).await?;
        if changed.rows_affected() != 1 {
            return Ok(false);
        }
        let stopped:Vec<PipelineRun>=sqlx::query_as("UPDATE local_pipeline_runs
            SET state=CASE WHEN state='running' THEN state ELSE 'cancelled' END, cancel_requested=1,updated_at_ms=?3
            WHERE plan_id=?1 AND plan_version=?2 AND state IN ('queued','claimed','running','awaiting_approval') RETURNING *")
            .bind(plan).bind(version).bind(now).fetch_all(&mut *tx).await?;
        for run in stopped {
            record_run_event(
                &mut tx,
                &run,
                if run.state == PipelineRunState::Running {
                    "cancel_requested"
                } else {
                    "cancelled"
                },
                None,
                now,
            )
            .await?;
        }
        record_event(&mut tx, plan, version, None, "task_cancelled", None, now).await?;
        if let Some((rk, task_id, milestone_id, topic, root_id)) =
            resolve_plan_outbox_context(&mut tx, plan, version, now).await?
        {
            let summary = serde_json::json!({
                "planId": plan,
                "planVersion": version,
                "taskId": task_id,
            })
            .to_string();
            let digest = sha256_hex(&format!("task_cancelled|{plan}|{version}|{task_id}"));
            emit_outbox_event_in(
                &mut tx,
                &NewLeadOutboxEvent {
                    repo_key: &rk,
                    repository_id: None,
                    object_type: "task",
                    object_id: &task_id,
                    revision: version,
                    trigger_kind: "task_cancelled",
                    priority: OutboxPriority::Critical,
                    evidence_digest: &digest,
                    scope_json: "{}",
                    summary_json: &summary,
                    root_requirement_id: Some(&root_id),
                    milestone_id: milestone_id.as_deref(),
                    topic: topic.as_deref(),
                    task_id: Some(&task_id),
                    plan_id: Some(plan),
                    plan_version: Some(version),
                    handled_by_rework: false,
                    occurred_at_ms: now,
                },
            )
            .await?;
        }
        if let Some(task_id) = sqlx::query_scalar::<_, String>(
            "SELECT task_id FROM local_pipeline_plans WHERE repo_key = ?1 AND plan_id = ?2 AND plan_version = ?3",
        )
        .bind(repo)
        .bind(plan)
        .bind(version)
        .fetch_optional(&mut *tx)
        .await?
        {
            crate::milestones::invalidate_milestone_downstream_in(
                &mut tx,
                repo,
                &task_id,
                "upstream_task_cancelled",
                now,
            )
            .await?;
        }
        tx.commit().await?;
        Ok(true)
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
            if let Some((rk, task_id, milestone_id, topic, root_id)) =
                resolve_plan_outbox_context(&mut tx, &run.plan_id, run.plan_version, now).await?
            {
                let summary = serde_json::json!({
                    "runId": run.id,
                    "stepId": run.step_id,
                    "kind": kind,
                })
                .to_string();
                let digest =
                    sha256_hex(&format!("run_cancelled|{}|{}|{kind}", run.id, run.attempt));
                emit_outbox_event_in(
                    &mut tx,
                    &NewLeadOutboxEvent {
                        repo_key: &rk,
                        repository_id: None,
                        object_type: "task",
                        object_id: &task_id,
                        revision: run.attempt,
                        trigger_kind: "step_cancelled",
                        priority: OutboxPriority::Important,
                        evidence_digest: &digest,
                        scope_json: "{}",
                        summary_json: &summary,
                        root_requirement_id: Some(&root_id),
                        milestone_id: milestone_id.as_deref(),
                        topic: topic.as_deref(),
                        task_id: Some(&task_id),
                        plan_id: Some(&run.plan_id),
                        plan_version: Some(run.plan_version),
                        handled_by_rework: false,
                        occurred_at_ms: now,
                    },
                )
                .await?;
            }
            if let Some(task_id) = sqlx::query_scalar::<_, String>(
                "SELECT task_id FROM local_pipeline_plans WHERE repo_key = ?1 AND plan_id = ?2 AND plan_version = ?3",
            )
            .bind(repo_key)
            .bind(&run.plan_id)
            .bind(run.plan_version)
            .fetch_optional(&mut *tx)
            .await?
            {
                crate::milestones::invalidate_milestone_downstream_in(
                    &mut tx,
                    repo_key,
                    &task_id,
                    "upstream_run_cancelled",
                    now,
                )
                .await?;
            }
        }
        tx.commit().await?;
        Ok(run.is_some())
    }

    /// Lists paths protected against removal without loading command output or history.
    ///
    /// # Errors
    /// Returns an error if the current pipeline occupancy cannot be established.
    pub async fn occupied_pipeline_checkouts(
        &self,
        repo_key: &str,
    ) -> Result<Vec<String>, SnapshotStoreError> {
        Ok(sqlx::query_scalar(
            "SELECT DISTINCT plan.worktree_path FROM local_pipeline_plans plan
             JOIN local_pipeline_runs run USING (plan_id,plan_version)
             WHERE plan.repo_key=? AND (run.state IN ('running','claimed','queued','awaiting_approval')
               OR (run.state='interrupted' AND run.recovered_at_ms IS NULL))",
        )
        .bind(repo_key)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Fetches plans, runs and the newest event suffix at one `SQLite` read snapshot.
    /// Execution configuration is private and not needed for the board.
    ///
    /// # Errors
    /// Returns an error if any part of the snapshot cannot be read.
    pub async fn pipeline_snapshot(
        &self,
        repo_key: &str,
        after: i64,
    ) -> Result<(Vec<PipelineBoardPlan>, Vec<PipelineRun>, Vec<PipelineEvent>), SnapshotStoreError>
    {
        let mut tx = self.pool.begin().await?;
        let plans = sqlx::query_as(
            "SELECT plan_id, plan_version, repo_key, task_id, worktree_path, paused,
                    CASE WHEN json_valid(execution_json) THEN
                      CAST(json_extract(execution_json, '$.taskRevision') AS INTEGER)
                    END AS task_revision,
                    EXISTS(SELECT 1 FROM local_pipeline_events e WHERE e.plan_id = p.plan_id
                       AND e.plan_version = p.plan_version AND e.kind = 'task_cancelled') AS task_cancelled
             FROM local_pipeline_plans p WHERE repo_key = ?
             ORDER BY submitted_at_ms DESC, plan_id, plan_version DESC",
        )
        .bind(repo_key)
        .fetch_all(&mut *tx)
        .await?;
        let runs = sqlx::query_as(
            "SELECT run.* FROM local_pipeline_runs run
             JOIN local_pipeline_plans plan USING (plan_id, plan_version)
             WHERE plan.repo_key = ? ORDER BY run.updated_at_ms DESC, run.rowid DESC",
        )
        .bind(repo_key)
        .fetch_all(&mut *tx)
        .await?;
        // This is a display window, not an audit cursor. Keep list_pipeline_events
        // for consumers that need every intervening event.
        let mut events = sqlx::query_as(
            "SELECT event.sequence, event.plan_id, event.plan_version, event.run_id,
                    event.kind, NULL AS detail, event.at_ms FROM local_pipeline_events event
             JOIN local_pipeline_plans plan USING (plan_id, plan_version)
             WHERE plan.repo_key = ? AND event.sequence > ?
             ORDER BY event.sequence DESC LIMIT 200",
        )
        .bind(repo_key)
        .bind(after)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        events.reverse();
        Ok((plans, runs, events))
    }

    /// Finds the first matching submission in project list order, including tie breaks.
    ///
    /// # Errors
    /// Returns an error if the submission cannot be read.
    pub async fn latest_pipeline_plan_for_task(
        &self,
        repo_key: &str,
        task_id: &str,
    ) -> Result<Option<PipelinePlan>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT * FROM local_pipeline_plans WHERE repo_key = ? AND task_id = ?
             ORDER BY submitted_at_ms DESC, plan_id, plan_version DESC LIMIT 1",
        )
        .bind(repo_key)
        .bind(task_id)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Reads only attempts belonging to this submission.
    ///
    /// # Errors
    /// Returns an error if the runs cannot be read.
    pub async fn pipeline_submission_runs(
        &self,
        plan: &PipelinePlan,
    ) -> Result<Vec<PipelineRun>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT run.* FROM local_pipeline_runs run
             JOIN local_pipeline_plans plan USING (plan_id, plan_version)
             WHERE plan.repo_key = ? AND run.plan_id = ? AND run.plan_version = ?
             ORDER BY run.updated_at_ms DESC, run.rowid DESC",
        )
        .bind(&plan.repo_key)
        .bind(&plan.plan_id)
        .bind(plan.plan_version)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Prior results in this exact task and checkout, newest first across revisions.
    ///
    /// # Errors
    /// Returns an error if the history cannot be read.
    pub async fn pipeline_task_history(
        &self,
        plan: &PipelinePlan,
    ) -> Result<Vec<PipelineRun>, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT run.* FROM local_pipeline_runs run
             JOIN local_pipeline_plans plan USING (plan_id, plan_version)
             WHERE plan.repo_key = ? AND plan.task_id = ? AND plan.worktree_path = ?
               AND plan.worktree_identity = ? AND run.result_json IS NOT NULL
             ORDER BY run.updated_at_ms DESC, run.rowid DESC",
        )
        .bind(&plan.repo_key)
        .bind(&plan.task_id)
        .bind(&plan.worktree_path)
        .bind(&plan.worktree_identity)
        .fetch_all(&self.pool)
        .await?)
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

    /// # Errors
    /// Returns an error if the project settings cannot be read.
    pub async fn pipeline_policy(&self, repo: &str) -> Result<PipelinePolicy, SnapshotStoreError> {
        Ok(sqlx::query_as(
            "SELECT revision,autonomy,rollout FROM local_pipeline_policy WHERE repo_key=?",
        )
        .bind(repo)
        .fetch_optional(&self.pool)
        .await?
        .unwrap_or(PipelinePolicy {
            revision: 0,
            autonomy: None,
            rollout: "observe".into(),
        }))
    }

    /// # Errors
    /// Rejects stale edits and unknown capabilities.
    pub async fn set_pipeline_policy(
        &self,
        repo: &str,
        policy: &PipelinePolicy,
    ) -> Result<(), SnapshotStoreError> {
        if !matches!(
            policy.autonomy.as_deref(),
            None | Some("L1" | "L2" | "L3" | "L4")
        ) || !matches!(
            policy.rollout.as_str(),
            "off" | "observe" | "verify" | "auto"
        ) {
            return Err(SnapshotStoreError::OrchestratorConflict(
                "Invalid policy".into(),
            ));
        }
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        advance_policy(&mut tx, repo, Some(policy.revision)).await?;
        sqlx::query("UPDATE local_pipeline_policy SET autonomy=?,rollout=? WHERE repo_key=?")
            .bind(&policy.autonomy)
            .bind(&policy.rollout)
            .bind(repo)
            .execute(&mut *tx)
            .await?;
        let next_rev: i64 =
            sqlx::query_scalar("SELECT revision FROM local_pipeline_policy WHERE repo_key = ?1")
                .bind(repo)
                .fetch_one(&mut *tx)
                .await?;
        let now = Utc::now().timestamp_millis();
        let summary = serde_json::json!({
            "revision": next_rev,
            "autonomy": policy.autonomy,
            "rollout": policy.rollout,
        })
        .to_string();
        let digest = sha256_hex(&format!(
            "policy|{repo}|{next_rev}|{:?}|{}",
            policy.autonomy, policy.rollout
        ));
        emit_outbox_event_in(
            &mut tx,
            &NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "policy",
                object_id: repo,
                revision: next_rev,
                trigger_kind: "policy_changed",
                priority: OutboxPriority::Critical,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: None,
                milestone_id: None,
                topic: None,
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: now,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(())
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
        self.set_pipeline_project_limits_at(repo_key, limits, None)
            .await
    }

    /// # Errors
    /// Returns a conflict on stale revision, invalid input or storage failure.
    pub async fn set_pipeline_project_limits_at(
        &self,
        repo_key: &str,
        limits: PipelineProjectLimits,
        expected: Option<i64>,
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        advance_policy(&mut tx, repo_key, expected).await?;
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
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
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
        self.set_pipeline_test_command_at(repo_key, command, None)
            .await
    }

    /// # Errors
    /// Returns a conflict on stale revision, invalid input or storage failure.
    pub async fn set_pipeline_test_command_at(
        &self,
        repo_key: &str,
        command: Option<&PipelineTestCommand>,
        expected: Option<i64>,
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        advance_policy(&mut tx, repo_key, expected).await?;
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
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query("DELETE FROM local_pipeline_test_commands WHERE repo_key = ?")
                .bind(repo_key)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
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
        self.set_pipeline_packaging_at(repo_key, config, None).await
    }

    /// # Errors
    /// Returns a conflict on stale revision, invalid input or storage failure.
    pub async fn set_pipeline_packaging_at(
        &self,
        repo_key: &str,
        config: Option<&PipelinePackagingConfig>,
        expected: Option<i64>,
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        advance_policy(&mut tx, repo_key, expected).await?;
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
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query("DELETE FROM local_pipeline_packaging WHERE repo_key = ?")
                .bind(repo_key)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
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

impl LocalSnapshotStore {
    /// Keep one short-lived priority hint per waiting Lead request.
    /// # Errors
    /// Returns storage failures. Withdrawal can never release a running seat.
    pub async fn pipeline_demand(
        &self,
        repo: &str,
        engine: &str,
        id: &str,
        waiting: bool,
    ) -> Result<(), SnapshotStoreError> {
        let token = format!("waiting-{id}");
        if waiting {
            let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
            sqlx::query("INSERT INTO local_pipeline_seats VALUES(?,?,?,'waiting',?)
                ON CONFLICT(token) DO UPDATE SET expires_ms=excluded.expires_ms WHERE kind='waiting'")
                .bind(token).bind(repo).bind(engine).bind(Utc::now().timestamp_millis()+6000).execute(&mut *tx).await?;
            // Foreground waiting immediately preempts any lowest-priority background assessment seat.
            sqlx::query("DELETE FROM local_pipeline_seats WHERE repo_key=? AND kind='assessment'")
                .bind(repo)
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
        } else {
            sqlx::query(
                "DELETE FROM local_pipeline_seats WHERE token=? AND repo_key=? AND kind='waiting'",
            )
            .bind(token)
            .bind(repo)
            .execute(&self.pool)
            .await?;
        }
        Ok(())
    }

    /// Reports whether foreground interactive `waiting` or `chat` demand is currently active
    /// for a repository. Lowest-priority background assessments must yield immediately.
    ///
    /// # Errors
    /// Returns storage failures.
    pub async fn has_foreground_pipeline_demand(
        &self,
        repo: &str,
    ) -> Result<bool, SnapshotStoreError> {
        let now = Utc::now().timestamp_millis();
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM local_pipeline_seats
                WHERE repo_key = ?1 AND kind IN ('waiting', 'chat') AND expires_ms > ?2
             )",
        )
        .bind(repo)
        .bind(now)
        .fetch_one(&self.pool)
        .await?)
    }

    /// Atomically admit a foreground discussion, proposal, planner, or lowest-priority
    /// background assessment alongside queue workers.
    /// # Errors
    /// Returns database or project configuration failures.
    #[allow(clippy::too_many_lines)]
    pub async fn reserve_pipeline_seat(
        &self,
        repo: &str,
        engine: &str,
        kind: &str,
        id: &str,
    ) -> Result<Option<String>, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().timestamp_millis();
        sqlx::query("DELETE FROM local_pipeline_seats WHERE expires_ms<=?")
            .bind(now)
            .execute(&mut *tx)
            .await?;
        let data: Option<String> =
            sqlx::query_scalar("SELECT limits_json FROM local_pipeline_settings WHERE repo_key=?")
                .bind(repo)
                .fetch_optional(&mut *tx)
                .await?;
        let limits: PipelineProjectLimits = data
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?
            .unwrap_or_default();
        let engine_limit = match engine {
            "codex" => limits.codex,
            "claude_code" => limits.claude_code,
            "antigravity" => limits.antigravity,
            _ => return Ok(None),
        };
        let (total, same, proposals, same_proposals, foreground, assessments): (
            u32,
            u32,
            u32,
            u32,
            u32,
            u32,
        ) = sqlx::query_as(
            "SELECT COUNT(*),
                    COUNT(*) FILTER(WHERE engine=?2),
                    COUNT(*) FILTER(WHERE kind='proposal'),
                    COUNT(*) FILTER(WHERE kind='proposal' AND engine=?2),
                    COUNT(*) FILTER(WHERE kind IN ('waiting','chat')),
                    COUNT(*) FILTER(WHERE kind='assessment')
             FROM (SELECT r.engine,'worker' AS kind FROM local_pipeline_runs r
                  JOIN local_pipeline_plans p USING(plan_id,plan_version)
                  WHERE p.repo_key=?1 AND r.state IN ('claimed','running')
                  UNION ALL SELECT engine,kind FROM local_pipeline_seats
                  WHERE repo_key=?1
                    AND (kind<>'waiting' OR ?3<>'chat')
                    AND (kind<>'assessment' OR ?3='assessment'))",
        )
        .bind(repo)
        .bind(engine)
        .bind(kind)
        .fetch_one(&mut *tx)
        .await?;
        let assessment_blocked = kind == "assessment"
            && (foreground > 0
                || assessments >= 1
                || (limits.project > 1 && total.saturating_add(1) >= limits.project)
                || (limits.project <= 1 && total > 0)
                || (engine_limit > 1 && same.saturating_add(1) >= engine_limit)
                || (engine_limit <= 1 && same > 0));
        if total >= limits.project
            || same >= engine_limit
            || assessment_blocked
            || (kind == "proposal"
                && (proposals >= limits.project.saturating_sub(1).max(1)
                    || same_proposals >= engine_limit.saturating_sub(1).max(1)))
        {
            tx.commit().await?;
            return Ok(None);
        }
        if kind == "chat" {
            sqlx::query(
                "DELETE FROM local_pipeline_seats
                 WHERE repo_key=? AND (kind='assessment' OR (token=? AND kind='waiting'))",
            )
            .bind(repo)
            .bind(format!("waiting-{id}"))
            .execute(&mut *tx)
            .await?;
        }
        let token = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO local_pipeline_seats VALUES(?,?,?,?,?)")
            .bind(&token)
            .bind(repo)
            .bind(engine)
            .bind(kind)
            .bind(now + 30000)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(Some(token))
    }

    /// Refresh or relinquish a non-worker seat by its private lease token.
    /// # Errors
    /// Returns storage failures.
    pub async fn update_pipeline_seat(
        &self,
        token: &str,
        keep: bool,
    ) -> Result<bool, SnapshotStoreError> {
        let result = if keep {
            sqlx::query("UPDATE local_pipeline_seats SET expires_ms=? WHERE token=?")
                .bind(Utc::now().timestamp_millis() + 30000)
                .bind(token)
                .execute(&self.pool)
                .await?
        } else {
            sqlx::query("DELETE FROM local_pipeline_seats WHERE token=?")
                .bind(token)
                .execute(&self.pool)
                .await?
        };
        Ok(result.rows_affected() == 1)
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
    async fn snapshots_and_history_respect_cursor_scope_and_order() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        for (id, version, repo, task, path, identity) in [
            ("a", 1, "repo", "t", "/a", "aa"),
            ("a", 2, "repo", "t", "/a", "aa"),
            ("b", 1, "repo", "t", "/a", "changed"),
            ("c", 1, "repo", "t", "/b", "aa"),
            ("d", 1, "repo", "other", "/a", "aa"),
            ("e", 1, "other", "t", "/a", "aa"),
        ] {
            sqlx::query("INSERT INTO local_pipeline_plans VALUES(?,?,?,?,?,?,'private',0,1)")
                .bind(id)
                .bind(version)
                .bind(repo)
                .bind(task)
                .bind(path)
                .bind(identity)
                .execute(&store.pool)
                .await
                .unwrap();
            sqlx::query("INSERT INTO local_pipeline_runs
                (id,plan_id,plan_version,step_id,attempt,engine,writes,dependencies_json,state,updated_at_ms,result_json)
                VALUES(?,?,?,'worker',1,'codex',0,'[]','completed',1,'{}')")
                .bind(format!("{id}{version}")).bind(id).bind(version)
                .execute(&store.pool).await.unwrap();
        }
        sqlx::query(
            "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<405)
            INSERT INTO local_pipeline_events (plan_id,plan_version,kind,at_ms)
            SELECT CASE WHEN x%2=1 THEN 'a' ELSE 'e' END,1,'test',x FROM n",
        )
        .execute(&store.pool)
        .await
        .unwrap();
        sqlx::query("UPDATE local_pipeline_plans SET execution_json = json_object('taskRevision',7) WHERE plan_id='c'")
            .execute(&store.pool).await.unwrap();
        let (plans, runs, events) = store.pipeline_snapshot("repo", 0).await.unwrap();
        assert!(
            plans
                .iter()
                .all(|p| p.task_revision == (p.plan_id == "c").then_some(7))
        );
        assert_eq!((plans.len(), runs.len(), events.len()), (5, 5, 200));
        assert!(plans.iter().all(|p| !p.task_cancelled));
        let wire = serde_json::json!({"plan": plans[0], "run": runs[0], "event": events[0]});
        for key in [
            "executionJson",
            "worktreeIdentity",
            "startJson",
            "leaseToken",
            "detail",
        ] {
            assert!(
                wire.as_object()
                    .unwrap()
                    .values()
                    .all(|item| item.get(key).is_none())
            );
        }
        assert_eq!(
            events.iter().map(|e| e.sequence).collect::<Vec<_>>(),
            (7..=405).step_by(2).collect::<Vec<_>>()
        );
        assert_eq!(
            store.pipeline_snapshot("repo", 403).await.unwrap().2.len(),
            1
        );
        assert!(
            store
                .pipeline_snapshot("repo", 405)
                .await
                .unwrap()
                .2
                .is_empty()
        );
        assert_eq!(
            store.list_pipeline_events("repo", 0).await.unwrap()[0].sequence,
            1
        );
        let plan = store
            .latest_pipeline_plan_for_task("repo", "t")
            .await
            .unwrap()
            .unwrap();
        assert_eq!((&plan.plan_id, plan.plan_version), (&plans[0].plan_id, 2));
        assert_eq!(plan.execution_json, "private");
        let ids = |runs: Vec<PipelineRun>| runs.into_iter().map(|r| r.id).collect::<Vec<_>>();
        assert_eq!(
            ids(store.pipeline_submission_runs(&plan).await.unwrap()),
            ["a2"]
        );
        assert_eq!(
            ids(store.pipeline_task_history(&plan).await.unwrap()),
            ["a2", "a1"]
        );
    }

    // Timing is opt-in. Both paths use the same SQLx pool, rows and ordering.
    #[tokio::test]
    #[ignore = "local pipeline read benchmark"]
    async fn benchmark_pipeline_window() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        sqlx::raw_sql("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<50)
            INSERT INTO local_pipeline_plans
            SELECT 'p'||x,1,'repo','t'||x,'/'||x,'i'||x,json_quote(hex(zeroblob(1024))),0,x FROM n;
            INSERT INTO local_pipeline_runs
            (id,plan_id,plan_version,step_id,attempt,engine,writes,dependencies_json,state,updated_at_ms,result_json)
            SELECT plan_id||'-'||value,plan_id,1,value,1,'codex',0,'[]','completed',1,json_quote(hex(zeroblob(256)))
            FROM local_pipeline_plans,json_each('[1,2,3,4]');")
            .execute(&store.pool).await.unwrap();
        for count in [1000, 20000] {
            sqlx::query(
                "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<?)
                INSERT INTO local_pipeline_events(plan_id,plan_version,kind,at_ms)
                SELECT 'p'||(1+x%50),1,'test',x FROM n",
            )
            .bind(count)
            .execute(&store.pool)
            .await
            .unwrap();
            let mut samples = [Vec::new(), Vec::new()];
            for round in 0..22 {
                for mode in [round % 2, 1 - round % 2] {
                    let start = std::time::Instant::now();
                    let (plan_count, runs, events) = if mode == 0 {
                        let mut all = vec![];
                        let mut after = 0;
                        loop {
                            let plans = store.list_pipeline_plans("repo").await.unwrap();
                            let runs = store.list_pipeline_runs("repo").await.unwrap();
                            let page = store.list_pipeline_events("repo", after).await.unwrap();
                            let last = page.len() < 200;
                            all.extend(page);
                            if last {
                                break (plans.len(), runs, all.split_off(all.len() - 200));
                            }
                            after = all.last().unwrap().sequence;
                        }
                    } else {
                        let (plans, runs, events) =
                            store.pipeline_snapshot("repo", 0).await.unwrap();
                        (plans.len(), runs, events)
                    };
                    let elapsed = start.elapsed().as_micros();
                    assert_eq!((plan_count, runs.len(), events.len()), (50, 200, 200));
                    assert_eq!((events[0].at_ms, events[199].at_ms), (count - 199, count));
                    if round >= 2 {
                        samples[mode].push(elapsed);
                    }
                }
            }
            for times in &mut samples {
                times.sort_unstable();
            }
            eprintln!(
                "events={count} old p50/p95={} / {} us, new={} / {} us",
                samples[0][9], samples[0][18], samples[1][9], samples[1][18]
            );
            sqlx::query("DELETE FROM local_pipeline_events")
                .execute(&store.pool)
                .await
                .unwrap();
        }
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
        // While `old` still has a pending outbox event, LRU protection retains it!
        let protected = store.list_pipeline_runs("repo").await.unwrap();
        assert_eq!(protected.len(), 2);

        // Once the Lead follow-up consumer drains & acknowledges `old`'s pending outbox events,
        // retired terminal history evicts cleanly while active unfinished work is still retained.
        let now_ms = Utc::now().timestamp_millis();
        while let Some(ev) = store
            .claim_next_lead_outbox_event("lru-test", 60_000, now_ms, Some("repo"))
            .await
            .unwrap()
        {
            assert!(
                store
                    .acknowledge_lead_outbox_event(
                        ev.sequence,
                        ev.lease_token.as_deref().unwrap(),
                        "processed",
                        None,
                        now_ms,
                    )
                    .await
                    .unwrap()
            );
        }
        approve_plan(&store, "new_evict_trigger", "/worktrees/new", 1).await;

        let remaining = store.list_pipeline_runs("repo").await.unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].plan_id, "active");
        let events = store.list_pipeline_events("repo", 0).await.unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].plan_id, "active");
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn root_start_budget_blocks_lead_run_cleanly_and_recovers_after_extra_budget_without_weakening_task_limit()
     {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-start-cap";
        let now = Utc::now().to_rfc3339();
        let ms = store
            .save_milestone_draft(&crate::milestones::SaveMilestoneDraftInput {
                id: Some("ms-cap".into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-cap".into(),
                version_label: "V1.0".into(),
                title: "Start Cap".into(),
                user_outcome: "Bounded starts".into(),
                scope: "core".into(),
                exclusions: String::new(),
                predecessor_milestone_id: None,
                key_risks: String::new(),
                delivery_criteria: "ok".into(),
                base_commit: Some("abc".into()),
                commit_policy: "no_commit".into(),
                requires_human_experience: false,
                expected_graph_revision: None,
                tasks: vec![crate::milestones::MilestoneTaskInput {
                    task_key: "k1".into(),
                    title: "T1".into(),
                    goal: "Work".into(),
                    scope: "core".into(),
                    exclusions: String::new(),
                    required: true,
                    order_index: 1,
                    acceptance_criteria: vec![crate::milestones::MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "ok".into(),
                    }],
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();
        store
            .authorize_milestone(&crate::milestones::AuthorizeMilestoneInput {
                repo_key: repo.into(),
                milestone_id: ms.milestone.id.clone(),
                expected_graph_revision: ms.milestone.graph_revision,
                authorized_turn_id: None,
                level: "L4".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                base_commit: Some("abc".into()),
                commit_policy: Some("no_commit".into()),
                task_keys: None,
            })
            .await
            .unwrap();
        store
            .bind_milestone_task_execution(
                repo,
                &ms.milestone.id,
                "k1",
                "task-ms-cap",
                1,
                None,
                Some("plan-ms-cap"),
                Some(1),
                Some("running"),
            )
            .await
            .unwrap();
        let payload = serde_json::json!({
            "taskId": "task-ms-cap",
            "version": 1,
            "approvedVersion": 1,
            "approved": true,
            "autonomyLevel": "L4"
        })
        .to_string();
        store
            .upsert_orchestrator_plan(
                "plan-ms-cap",
                repo,
                "/wt",
                "in_progress",
                &payload,
                &now,
                &now,
            )
            .await
            .unwrap();
        let plan = PipelinePlan {
            plan_id: "plan-ms-cap".into(),
            plan_version: 1,
            repo_key: repo.into(),
            task_id: "task-ms-cap".into(),
            worktree_path: "/wt".into(),
            worktree_identity: "id-cap".into(),
            execution_json: "{}".into(),
            paused: false,
        };
        store
            .enqueue_pipeline(&plan, &[implementation(PipelineRunState::Queued)])
            .await
            .unwrap();

        // Exhaust root start budget for this milestone's root requirement.
        let ledgers = store.list_requirement_cost_ledgers(repo).await.unwrap();
        let root_id = ledgers[0].root_requirement_id.clone();
        sqlx::query(
            "UPDATE local_requirement_cost_ledger
             SET start_count = max_start_limit
             WHERE repo_key = ?1 AND root_requirement_id = ?2",
        )
        .bind(repo)
        .bind(&root_id)
        .execute(&store.pool)
        .await
        .unwrap();

        let claimed = store
            .claim_pipeline_run("claude_code", LIMITS)
            .await
            .unwrap()
            .unwrap();
        let lease = claimed.lease_token.as_deref().unwrap();
        // Hits root start limit -> returns false AND transitions cleanly to `blocked` (zero stuck lease!).
        assert!(
            !store
                .start_pipeline_run(&claimed.id, lease, "{}", 16)
                .await
                .unwrap()
        );
        let blocked = store
            .get_pipeline_run(repo, &claimed.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(blocked.state, PipelineRunState::Blocked);
        assert!(blocked.lease_until_ms.is_none());
        assert!(
            blocked
                .result_json
                .as_deref()
                .unwrap_or("")
                .contains("root_start_budget_exhausted")
        );
        // Recovery before extra budget is rejected!
        assert!(
            !store
                .recover_pipeline_run(repo, &claimed.id, true)
                .await
                .unwrap()
        );

        // Authorize extra budget -> legal recovery succeeds and queues attempt 2!
        store
            .authorize_requirement_extra_budget(repo, &root_id, 1)
            .await
            .unwrap();
        assert!(
            store
                .recover_pipeline_run(repo, &claimed.id, true)
                .await
                .unwrap()
        );
        let retry_claim = store
            .claim_pipeline_run("claude_code", LIMITS)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(retry_claim.attempt, 2);
        // Existing stricter `task_start_limit = 0` STILL blocks even after P4 extra budget!
        assert!(
            !store
                .start_pipeline_run(
                    &retry_claim.id,
                    retry_claim.lease_token.as_deref().unwrap(),
                    "{}",
                    0,
                )
                .await
                .unwrap()
        );
        // With normal `task_start_limit = 16`, attempt 2 starts cleanly!
        assert!(
            store
                .start_pipeline_run(
                    &retry_claim.id,
                    retry_claim.lease_token.as_deref().unwrap(),
                    "{}",
                    16,
                )
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn only_owned_idle_worker_can_detach_its_pid() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let plan = approve_plan(&store, "lease", "/worktrees/lease", 1).await;
        assert!(
            store
                .enqueue_pipeline(&plan, &[implementation(PipelineRunState::Queued)])
                .await
                .unwrap()
        );
        let run = claim(&store, "claude_code").await.unwrap();
        let lease = run.lease_token.as_deref().unwrap();
        assert!(
            store
                .start_pipeline_run(&run.id, lease, "{}", 16)
                .await
                .unwrap()
        );
        assert!(
            store
                .set_pipeline_process(&run.id, lease, 123)
                .await
                .unwrap()
        );
        assert!(
            !store
                .detach_idle_pipeline_process(&run.id, "stale", 123)
                .await
                .unwrap()
        );
        assert!(
            !store
                .detach_idle_pipeline_process(&run.id, lease, 124)
                .await
                .unwrap()
        );
        assert!(
            store
                .detach_idle_pipeline_process(&run.id, lease, 123)
                .await
                .unwrap()
        );
        assert!(
            !store
                .detach_idle_pipeline_process(&run.id, lease, 123)
                .await
                .unwrap()
        );
        assert!(
            store
                .set_pipeline_process(&run.id, lease, 124)
                .await
                .unwrap()
        );
        sqlx::query("UPDATE local_pipeline_runs SET cancel_requested=1 WHERE id=?")
            .bind(&run.id)
            .execute(&store.pool)
            .await
            .unwrap();
        assert!(
            !store
                .detach_idle_pipeline_process(&run.id, lease, 124)
                .await
                .unwrap()
        );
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
    async fn rejected_decision_cannot_release_a_revision_after_restart() {
        let path = std::env::temp_dir().join(format!("nodal-restart-{}.sqlite3", Uuid::new_v4()));
        let store = LocalSnapshotStore::open_path(&path).await.unwrap();
        let steps = [
            implementation(PipelineRunState::AwaitingApproval),
            PipelineStep {
                id: "review".into(),
                engine: "codex".into(),
                writes: false,
                dependencies: vec!["implement".into()],
                state: PipelineRunState::Queued,
            },
        ];
        let first = approve_plan(&store, "plan", "/task", 1).await;
        store.enqueue_pipeline(&first, &steps).await.unwrap();
        let decision = store
            .pipeline_submission_runs(&first)
            .await
            .unwrap()
            .into_iter()
            .find_map(|run| run.decision_id)
            .unwrap();
        assert!(
            store
                .resolve_pipeline_decision("repo", &decision, false)
                .await
                .unwrap()
        );
        assert!(claim(&store, "codex").await.is_none());
        let second = approve_plan(&store, "plan", "/task", 2).await;
        store.enqueue_pipeline(&second, &steps).await.unwrap();
        store.close().await;

        let store = LocalSnapshotStore::open_path(&path).await.unwrap();
        assert!(
            !store
                .resolve_pipeline_decision("repo", &decision, true)
                .await
                .unwrap()
        );
        assert!(claim(&store, "claude_code").await.is_none());
        let (_, runs, _) = store.pipeline_snapshot("repo", 0).await.unwrap();
        let replacement = runs
            .iter()
            .find(|run| run.plan_version == 2 && run.writes)
            .and_then(|run| run.decision_id.as_deref())
            .unwrap();
        assert_ne!(replacement, decision);
        assert!(
            store
                .resolve_pipeline_decision("repo", replacement, true)
                .await
                .unwrap()
        );
        let writer = claim(&store, "claude_code").await.unwrap();
        let lease = writer.lease_token.as_deref().unwrap();
        assert_eq!(writer.plan_version, 2);
        assert!(
            store
                .start_pipeline_run(&writer.id, lease, "{}", 16)
                .await
                .unwrap()
        );
        assert!(claim(&store, "codex").await.is_none());
        assert!(
            store
                .finish_pipeline_run(&writer.id, lease, PipelineOutcome::Completed, "{}")
                .await
                .unwrap()
        );
        let review = claim(&store, "codex").await.unwrap();
        assert_eq!(review.plan_version, 2);
        assert_eq!(review.step_id, "review");
        store.close().await;
        std::fs::remove_file(path).unwrap();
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
    async fn pause_releases_unstarted_claims_and_fences_the_old_lease_across_resume() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let plan = approve_plan(&store, "plan", "/worktrees/plan", 1).await;
        store
            .enqueue_pipeline(&plan, &[implementation(PipelineRunState::Queued)])
            .await
            .unwrap();
        let original = claim(&store, "claude_code").await.unwrap();
        let stale = original.lease_token.as_deref().unwrap();
        assert!(
            store
                .set_pipeline_paused("repo", "plan", 1, true)
                .await
                .unwrap()
        );
        let pending = store
            .get_pipeline_run("repo", &original.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pending.state, PipelineRunState::Queued);
        assert!(pending.lease_token.is_none());
        assert!(
            !store
                .start_pipeline_run(&original.id, stale, "{}", 1)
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
        let next = claim(&store, "claude_code").await.unwrap();
        assert_eq!((&next.id, next.attempt), (&original.id, original.attempt));
        let fresh = next.lease_token.as_deref().unwrap();
        assert_ne!(fresh, stale);
        assert!(
            !store
                .start_pipeline_run(&original.id, stale, "{}", 1)
                .await
                .unwrap()
        );
        assert_eq!(
            store
                .begin_pipeline_result(&original.id, stale, 30000)
                .await
                .unwrap(),
            None
        );
        assert!(
            !store
                .finish_pipeline_run(&original.id, stale, PipelineOutcome::Blocked, "{}")
                .await
                .unwrap()
        );
        assert!(
            store
                .start_pipeline_run(&next.id, fresh, "{}", 1)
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
                .finish_pipeline_run(&next.id, fresh, PipelineOutcome::Completed, "{}")
                .await
                .unwrap()
        );
        let events = store.list_pipeline_events("repo", 0).await.unwrap();
        assert_eq!(
            events
                .iter()
                .filter(|event| event.kind == "started")
                .count(),
            1
        );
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
    async fn review_retry_is_read_only_single_use_and_preserves_the_rejection() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let plan = approve_plan(&store, "plan", "/tree", 1).await;
        let mut step = implementation(PipelineRunState::Queued);
        step.writes = false;
        store.enqueue_pipeline(&plan, &[step]).await.unwrap();
        let run = claim(&store, "claude_code").await.unwrap();
        let result = r#"{"specialistVerdict":"REQUEST_CHANGES","contractViolation":false,"executionStatus":"completed"}"#;
        assert!(
            store
                .finish_pipeline_run(
                    &run.id,
                    run.lease_token.as_deref().unwrap(),
                    PipelineOutcome::Failed,
                    result
                )
                .await
                .unwrap()
        );
        assert!(
            !store
                .recover_pipeline_run("other", &run.id, true)
                .await
                .unwrap()
        );
        assert!(
            !store
                .recover_pipeline_run("repo", &run.id, false)
                .await
                .unwrap()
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
        assert_eq!(
            store
                .get_pipeline_run("repo", &run.id)
                .await
                .unwrap()
                .unwrap()
                .state,
            PipelineRunState::Failed
        );
        let next = claim(&store, "claude_code").await.unwrap();
        assert!(!next.writes);
        assert_eq!(next.attempt, 2);
    }

    #[tokio::test]
    async fn restart_only_user_cancelled_attempts_and_require_fresh_approval() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let plan = approve_plan(&store, "plan", "/tree", 1).await;
        store
            .enqueue_pipeline(&plan, &[implementation(PipelineRunState::AwaitingApproval)])
            .await
            .unwrap();
        let old = store
            .list_pipeline_runs("repo")
            .await
            .unwrap()
            .pop()
            .unwrap();
        let decision = old.decision_id.as_deref().unwrap();
        assert!(
            store
                .resolve_pipeline_decision("repo", decision, true)
                .await
                .unwrap()
        );
        assert!(store.cancel_pipeline_run("repo", &old.id).await.unwrap());
        assert!(
            !store
                .recover_pipeline_run("other", &old.id, true)
                .await
                .unwrap()
        );
        assert!(
            !store
                .recover_pipeline_run("repo", &old.id, false)
                .await
                .unwrap()
        );
        assert!(
            store
                .recover_pipeline_run("repo", &old.id, true)
                .await
                .unwrap()
        );
        assert!(
            !store
                .recover_pipeline_run("repo", &old.id, true)
                .await
                .unwrap()
        );
        let next = store
            .list_pipeline_runs("repo")
            .await
            .unwrap()
            .into_iter()
            .find(|r| r.attempt == 2)
            .unwrap();
        assert_eq!(next.state, PipelineRunState::AwaitingApproval);
        assert_ne!(next.decision_id, old.decision_id);
        assert!(claim(&store, "claude_code").await.is_none());
        assert!(
            store
                .resolve_pipeline_decision("repo", next.decision_id.as_deref().unwrap(), false)
                .await
                .unwrap()
        );
        assert!(
            !store
                .recover_pipeline_run("repo", &next.id, true)
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn project_revision_guards_all_sections_and_isolated_repositories() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let mut old = store.pipeline_policy("a").await.unwrap();
        old.autonomy = Some("L4".into());
        store.set_pipeline_policy("a", &old).await.unwrap();
        assert!(
            store
                .set_pipeline_test_command_at("a", None, Some(0))
                .await
                .is_err()
        );
        store
            .set_pipeline_packaging_at("b", None, Some(0))
            .await
            .unwrap();
        assert!(store.pipeline_policy("b").await.unwrap().autonomy.is_none());
        store
            .set_pipeline_project_limits_at("a", PipelineProjectLimits::default(), Some(1))
            .await
            .unwrap();
        assert_eq!(store.pipeline_policy("a").await.unwrap().revision, 2);
        assert!(store.set_pipeline_policy("a", &old).await.is_err());
    }
    #[tokio::test]
    async fn closeout_keeps_pending_pipeline_worktrees_reserved_until_cancelled() {
        let store = l4_store_with_test_and_review().await;
        assert_eq!(
            store
                .occupied_pipeline_checkouts("repo")
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(
            store
                .occupied_pipeline_checkouts("other")
                .await
                .unwrap()
                .is_empty()
        );
        let _claimed = claim(&store, "claude_code").await.unwrap();
        assert_eq!(
            store
                .occupied_pipeline_checkouts("repo")
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(store.cancel_pipeline_task("repo", "plan", 1).await.unwrap());
        assert!(
            store
                .occupied_pipeline_checkouts("repo")
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn task_stop_fences_claim_recovery_and_remaining_branches() {
        let store = l4_store_with_test_and_review().await;
        let run = claim(&store, "claude_code").await.unwrap();
        assert!(
            !store
                .cancel_pipeline_task("another", "plan", 1)
                .await
                .unwrap()
        );
        assert!(store.cancel_pipeline_task("repo", "plan", 1).await.unwrap());
        assert!(
            !store
                .start_pipeline_run(&run.id, run.lease_token.as_deref().unwrap(), "{}", 16)
                .await
                .unwrap()
        );
        assert!(
            !store
                .set_pipeline_paused("repo", "plan", 1, false)
                .await
                .unwrap()
        );
        assert!(
            !store
                .recover_pipeline_run("repo", &run.id, true)
                .await
                .unwrap()
        );
        assert!(
            store
                .pipeline_snapshot("repo", 0)
                .await
                .unwrap()
                .1
                .iter()
                .all(|r| r.state == PipelineRunState::Cancelled)
        );
    }

    #[tokio::test]
    async fn environment_retry_has_backoff_and_is_fenced_by_task_cancel() {
        let store = l4_store_with_test_and_review().await;
        let mut policy = store.pipeline_policy("repo").await.unwrap();
        policy.rollout = "auto".into();
        store.set_pipeline_policy("repo", &policy).await.unwrap();
        sqlx::query("UPDATE local_pipeline_plans SET execution_json=json_object('policy',json_object('rollout','auto'))")
            .execute(&store.pool).await.unwrap();
        for (engine, outcome, report) in [
            ("claude_code", PipelineOutcome::Completed, "{}"),
            (
                "local_test",
                PipelineOutcome::Blocked,
                r#"{"error":"timeout::Test timed out."}"#,
            ),
        ] {
            let run = claim(&store, engine).await.unwrap();
            let lease = run.lease_token.as_deref().unwrap();
            assert!(
                store
                    .start_pipeline_run(&run.id, lease, "{}", 16)
                    .await
                    .unwrap()
            );
            assert!(
                store
                    .finish_pipeline_run(&run.id, lease, outcome, report)
                    .await
                    .unwrap()
            );
        }
        let (_, runs, events) = store.pipeline_snapshot("repo", 0).await.unwrap();
        assert_eq!(
            events
                .iter()
                .filter(|e| e.kind == "environment_retry")
                .count(),
            1
        );
        assert!(
            runs.iter().any(|r| r.step_id == "test"
                && r.attempt == 2
                && r.state == PipelineRunState::Queued)
        );
        assert!(claim(&store, "local_test").await.is_none());
        assert!(store.cancel_pipeline_task("repo", "plan", 1).await.unwrap());
        let (plans, _, events) = store.pipeline_snapshot("repo", i64::MAX).await.unwrap();
        assert!(events.is_empty());
        assert_eq!(serde_json::json!(plans[0])["taskCancelled"], true);
        assert!(
            store
                .pipeline_snapshot("repo", 0)
                .await
                .unwrap()
                .1
                .iter()
                .all(|r| r.state != PipelineRunState::Queued)
        );
    }

    async fn l4_store_with_test_and_review() -> LocalSnapshotStore {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let plan = approve_plan(&store, "plan", "/tree", 1).await;
        store
            .enqueue_pipeline(
                &plan,
                &[
                    implementation(PipelineRunState::Queued),
                    PipelineStep {
                        id: "test".into(),
                        engine: "local_test".into(),
                        writes: true,
                        state: PipelineRunState::Queued,
                        dependencies: vec!["implement".into()],
                    },
                    PipelineStep {
                        id: "review".into(),
                        engine: "codex".into(),
                        writes: false,
                        state: PipelineRunState::Queued,
                        dependencies: vec!["test".into()],
                    },
                ],
            )
            .await
            .unwrap();
        sqlx::query("UPDATE local_orchestrator_plans SET payload_json=json_set(payload_json,'$.autonomyLevel','L4')")
            .execute(&store.pool).await.unwrap();
        store
    }

    async fn recovery_store() -> LocalSnapshotStore {
        let store = l4_store_with_test_and_review().await;
        let mut policy = store.pipeline_policy("repo").await.unwrap();
        policy.rollout = "auto".into();
        store.set_pipeline_policy("repo", &policy).await.unwrap();
        let policy = store.pipeline_policy("repo").await.unwrap();
        sqlx::query("UPDATE local_pipeline_plans SET execution_json=?")
            .bind(
                serde_json::json!({"policy":policy,"options":{"autonomousRecovery":true}})
                    .to_string(),
            )
            .execute(&store.pool)
            .await
            .unwrap();
        store
    }

    async fn started(store: &LocalSnapshotStore, engine: &str) -> PipelineRun {
        let run = claim(store, engine).await.unwrap();
        assert!(
            store
                .start_pipeline_run(&run.id, run.lease_token.as_deref().unwrap(), "{}", 16)
                .await
                .unwrap()
        );
        run
    }

    async fn publish(
        store: &LocalSnapshotStore,
        run: &PipelineRun,
        outcome: PipelineOutcome,
        recovery: Option<PipelineRecovery>,
    ) {
        assert!(
            store
                .finish_pipeline_run_with_recovery(
                    &run.id,
                    run.lease_token.as_deref().unwrap(),
                    outcome,
                    "{}",
                    None,
                    recovery
                )
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn dependencies_must_finish_then_original_checks_must_rerun_once() {
        let store = recovery_store().await;
        let writer = started(&store, "claude_code").await;
        publish(&store, &writer, PipelineOutcome::Completed, None).await;
        let test = started(&store, "local_test").await;
        let fix = Some(PipelineRecovery::Dependencies("claude_code"));
        publish(&store, &test, PipelineOutcome::Blocked, fix).await;
        assert!(claim(&store, "local_test").await.is_none());
        assert!(claim(&store, "codex").await.is_none());
        let setup = started(&store, "claude_code").await;
        assert_eq!(setup.step_id, DEPENDENCY_STEP);
        assert!(setup.writes);
        publish(&store, &setup, PipelineOutcome::Completed, None).await;
        assert!(claim(&store, "codex").await.is_none());
        let retry = started(&store, "local_test").await;
        assert_eq!(retry.attempt, 2);
        publish(&store, &retry, PipelineOutcome::Blocked, fix).await;
        for engine in ["claude_code", "local_test", "codex"] {
            assert!(claim(&store, engine).await.is_none());
        }
    }

    #[tokio::test]
    async fn switches_are_scoped_and_do_not_revisit_engines() {
        for enabled in [false, true] {
            let store = recovery_store().await;
            if enabled {
                sqlx::query("UPDATE local_pipeline_plans SET execution_json=json_set(execution_json,'$.options.crossEngineRecovery',1)").execute(&store.pool).await.unwrap();
            }
            let first = started(&store, "claude_code").await;
            publish(
                &store,
                &first,
                PipelineOutcome::Blocked,
                Some(PipelineRecovery::Engine("codex")),
            )
            .await;
            if !enabled {
                assert!(claim(&store, "codex").await.is_none());
                continue;
            }
            let second = started(&store, "codex").await;
            assert!(store.pipeline_engine_fallback(&second).await.unwrap());
            assert!(!store.pipeline_engine_fallback(&first).await.unwrap());
            publish(
                &store,
                &second,
                PipelineOutcome::Blocked,
                Some(PipelineRecovery::Engine("antigravity")),
            )
            .await;
            let third = started(&store, "antigravity").await;
            publish(
                &store,
                &third,
                PipelineOutcome::Blocked,
                Some(PipelineRecovery::Engine("claude_code")),
            )
            .await;
            assert!(claim(&store, "claude_code").await.is_none());
        }
    }

    #[tokio::test]
    async fn fallback_is_once_per_step_and_fenced_by_policy_and_cancellation() {
        for scenario in ["switch", "cancel", "policy", "legacy"] {
            let store = recovery_store().await;
            let writer = started(&store, "claude_code").await;
            let fallback = Some(PipelineRecovery::Fallback);
            match scenario {
                "cancel" => {
                    assert!(store.cancel_pipeline_task("repo", "plan", 1).await.unwrap());
                }
                "policy" => {
                    let mut p = store.pipeline_policy("repo").await.unwrap();
                    p.rollout = "verify".into();
                    store.set_pipeline_policy("repo", &p).await.unwrap();
                }
                "legacy" => {
                    sqlx::query("UPDATE local_pipeline_plans SET execution_json=json_remove(execution_json,'$.options.autonomousRecovery')").execute(&store.pool).await.unwrap();
                }
                _ => {}
            }
            publish(&store, &writer, PipelineOutcome::Blocked, fallback).await;
            if scenario == "switch" {
                let second = started(&store, "claude_code").await;
                assert!(!store.pipeline_model_fallback(&writer).await.unwrap());
                assert!(store.pipeline_model_fallback(&second).await.unwrap());
                publish(&store, &second, PipelineOutcome::Blocked, fallback).await;
            }
            assert!(claim(&store, "claude_code").await.is_none());
        }
    }

    #[tokio::test]
    async fn correction_waits_for_a_fresh_lead_plan_then_retests_and_reviews() {
        let store = recovery_store().await;
        for fp in ["a", "b"] {
            for engine in ["claude_code", "local_test"] {
                let run = started(&store, engine).await;
                publish(&store, &run, PipelineOutcome::Completed, None).await;
            }
            let review = started(&store, "codex").await;
            assert_eq!(review.step_id, "review");
            let expected = store
                .get_orchestrator_plan("plan")
                .await
                .unwrap()
                .unwrap()
                .payload_json;
            let mut revised: serde_json::Value = serde_json::from_str(&expected).unwrap();
            revised["updatedAt"] = serde_json::json!(Utc::now().to_rfc3339());
            let fix = PipelineRework {
                expected_plan: expected,
                updated_plan: revised.to_string(),
                writer_step: "implement".into(),
            };
            assert!(
                store
                    .finish_pipeline_run_with_recovery(
                        &review.id,
                        review.lease_token.as_deref().unwrap(),
                        PipelineOutcome::Failed,
                        &serde_json::json!({"afterFingerprint":fp}).to_string(),
                        Some(&fix),
                        Some(PipelineRecovery::Replan("codex"))
                    )
                    .await
                    .unwrap()
            );
            assert!(claim(&store, "claude_code").await.is_none());
            let lead = started(&store, "codex").await;
            assert_eq!(lead.step_id, REPLAN_STEP);
            assert!(!lead.writes);
            publish(&store, &lead, PipelineOutcome::Completed, None).await;
            assert!(claim(&store, "codex").await.is_none());
            assert!(claim(&store, "local_test").await.is_none());
        }
        assert_eq!(started(&store, "claude_code").await.attempt, 3);
    }
    #[tokio::test]
    async fn rework_respects_plan_approval_and_current_policy() {
        let store = l4_store_with_test_and_review().await;
        let run = store.list_pipeline_runs("repo").await.unwrap().remove(0);
        for (level, human, scoped, rollout, ceiling, allowed) in [
            ("L1", true, true, "auto", "L4", false),
            ("L2", false, true, "auto", "L4", false),
            ("L2", true, true, "auto", "L2", true),
            ("L2", true, false, "auto", "L4", false),
            ("L3", false, true, "auto", "L3", true),
            ("L3", false, true, "auto", "L2", false),
            ("L3", false, true, "observe", "L4", false),
            ("L4", false, false, "auto", "L4", true),
            ("L4", false, true, "verify", "L4", false),
        ] {
            let mut policy = store.pipeline_policy("repo").await.unwrap();
            policy.autonomy = Some(ceiling.into());
            policy.rollout = rollout.into();
            store.set_pipeline_policy("repo", &policy).await.unwrap();
            sqlx::query("UPDATE local_orchestrator_plans SET payload_json=json_set(payload_json,'$.autonomyLevel',?,'$.approvedByHuman',?)")
                .bind(level).bind(human).execute(&store.pool).await.unwrap();
            let config =
                serde_json::json!({"policy":{"rollout":"auto"},"approvedPlanRework":scoped});
            sqlx::query("UPDATE local_pipeline_plans SET execution_json=?")
                .bind(config.to_string())
                .execute(&store.pool)
                .await
                .unwrap();
            let mut tx = store.pool.begin().await.unwrap();
            assert_eq!(
                can_automate(&mut tx, &run).await.unwrap(),
                allowed,
                "{level} {rollout} {ceiling}"
            );
        }
    }

    #[tokio::test]
    async fn legacy_l4_rework_preserves_the_user_limit() {
        check_rework_sequence(r#"{"options":{"budget":1}}"#, &["a", "b"], false).await;
    }

    #[tokio::test]
    async fn l4_rechecks_each_fix_until_a_failed_checkout_recurs() {
        check_rework_sequence(
            r#"{"options":{"priority":0}}"#,
            &["a", "b", "c", "d", "b"],
            true,
        )
        .await;
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)] // Exercise all repair attempts against one live receipt.
    async fn lead_review_requires_a_live_receipt_and_stops_after_two_repairs() {
        let store = l4_store_with_test_and_review().await;
        let policy = store.pipeline_policy("repo").await.unwrap();
        assert!(policy.default_lead_rework());
        let config = serde_json::json!({"policy":policy,"taskRevision":1,"options":{"confirmEach":false},
            "turnV2":{"leadRunId":"lead-run"},"approvedPlanRework":false});
        sqlx::query("UPDATE local_pipeline_plans SET task_id='lead-1', execution_json=?")
            .bind(config.to_string())
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE local_orchestrator_plans SET payload_json=json_set(payload_json,'$.taskId','lead-1','$.autonomyLevel','L3','$.updatedAt','now')")
            .execute(&store.pool).await.unwrap();
        let task = serde_json::json!({"goal":"goal","acceptanceCriteria":"tests","deviceWorktreePath":"/tree","options":{},"revision":1});
        sqlx::query("INSERT INTO workspace_records(id,entity_type,scope_key,record_key,payload_json,status,created_at,updated_at)
            VALUES('id','agent_task','repo','lead-1',?,'open','now','now')")
            .bind(task.to_string()).execute(&store.pool).await.unwrap();
        sqlx::query("INSERT INTO local_lead_requests(repo,topic,proposal,revision,task_id,task_revision,ticket,proof,snapshot,task,state,run,plan,version,identity)
            VALUES('repo','home','proposal',1,'lead-1',1,'ticket',?,'{}',?,'queued','lead-run','plan',1,'/tree')")
            .bind(r#"{"policy":0}"#).bind(task.to_string()).execute(&store.pool).await.unwrap();
        for attempt in 1..=3 {
            for engine in ["claude_code", "local_test"] {
                let run = started(&store, engine).await;
                assert_eq!(run.attempt, attempt);
                store
                    .finish_pipeline_run(
                        &run.id,
                        run.lease_token.as_deref().unwrap(),
                        PipelineOutcome::Completed,
                        "{}",
                    )
                    .await
                    .unwrap();
            }
            let review = started(&store, "codex").await;
            let payload = store
                .get_orchestrator_plan("plan")
                .await
                .unwrap()
                .unwrap()
                .payload_json;
            let fix = PipelineRework {
                expected_plan: payload.clone(),
                updated_plan: payload,
                writer_step: "implement".into(),
            };
            let result = serde_json::json!({"specialistVerdict":"REQUEST_CHANGES","afterFingerprint":format!("v{attempt}")});
            store
                .finish_pipeline_run_with_rework(
                    &review.id,
                    review.lease_token.as_deref().unwrap(),
                    PipelineOutcome::Failed,
                    &result.to_string(),
                    Some(&fix),
                )
                .await
                .unwrap();
            if attempt == 1 {
                // A pre-upgrade rejection cannot schedule writes without a fresh request.
                assert!(claim(&store, "claude_code").await.is_none());
                let plan = store.get_pipeline_plan("plan", 1).await.unwrap().unwrap();
                let failed = store
                    .get_pipeline_run("repo", &review.id)
                    .await
                    .unwrap()
                    .unwrap();
                sqlx::query("UPDATE local_lead_requests SET state='frozen'")
                    .execute(&store.pool)
                    .await
                    .unwrap();
                assert!(
                    !store
                        .resume_lead_rework(&plan, &failed, &fix)
                        .await
                        .unwrap()
                );
                sqlx::query("UPDATE local_lead_requests SET state='queued'")
                    .execute(&store.pool)
                    .await
                    .unwrap();
                assert!(
                    store
                        .resume_lead_rework(&plan, &failed, &fix)
                        .await
                        .unwrap()
                );
                assert!(
                    !store
                        .resume_lead_rework(&plan, &failed, &fix)
                        .await
                        .unwrap()
                );
            }
        }
        assert!(claim(&store, "claude_code").await.is_none());
        let events = store.list_pipeline_events("repo", 0).await.unwrap();
        assert_eq!(events.iter().filter(|e| e.kind == "rework").count(), 2);
        assert_eq!(
            events
                .iter()
                .filter(|e| e.kind == "rework_exhausted")
                .count(),
            1
        );
        // A read-only retry never turns into a writer on its own. An explicit
        // request still needs the receipt, the fingerprint and remaining budget.
        let failed = store
            .list_pipeline_runs("repo")
            .await
            .unwrap()
            .into_iter()
            .find(|run| run.state == PipelineRunState::Failed && run.attempt == 3)
            .unwrap();
        let mut tx = store.pool.begin().await.unwrap();
        assert!(can_rework(&mut tx, &failed, false).await.unwrap());
        record_run_event(&mut tx, &failed, "retried", None, 0)
            .await
            .unwrap();
        assert!(!can_rework(&mut tx, &failed, false).await.unwrap());
        assert!(can_rework(&mut tx, &failed, true).await.unwrap());
        tx.rollback().await.unwrap();
        store.set_pipeline_policy("repo", &policy).await.unwrap();
        let mut tx = store.pool.begin().await.unwrap();
        assert!(!can_rework(&mut tx, &failed, true).await.unwrap());
        tx.rollback().await.unwrap();
        assert!(
            !store
                .pipeline_policy("repo")
                .await
                .unwrap()
                .default_lead_rework()
        );
    }

    async fn check_rework_sequence(config: &str, fingerprints: &[&str], stalled: bool) {
        let store = l4_store_with_test_and_review().await;
        sqlx::query("UPDATE local_pipeline_plans SET execution_json=?")
            .bind(config)
            .execute(&store.pool)
            .await
            .unwrap();
        for (attempt, fp) in (1_i64..).zip(fingerprints) {
            for engine in ["claude_code", "local_test", "codex"] {
                if engine != "codex" {
                    assert!(claim(&store, "codex").await.is_none());
                }
                let run = claim(&store, engine).await.unwrap();
                assert_eq!(run.attempt, attempt);
                let lease = run.lease_token.as_deref().unwrap();
                assert!(
                    store
                        .start_pipeline_run(&run.id, lease, "{}", 16)
                        .await
                        .unwrap()
                );
                if engine != "codex" {
                    assert!(
                        store
                            .finish_pipeline_run(&run.id, lease, PipelineOutcome::Completed, "{}")
                            .await
                            .unwrap()
                    );
                    continue;
                }
                let expected = store
                    .get_orchestrator_plan("plan")
                    .await
                    .unwrap()
                    .unwrap()
                    .payload_json;
                let mut next: serde_json::Value = serde_json::from_str(&expected).unwrap();
                next["updatedAt"] = serde_json::json!(Utc::now().to_rfc3339());
                let fix = PipelineRework {
                    expected_plan: expected,
                    updated_plan: next.to_string(),
                    writer_step: "implement".into(),
                };
                assert!(
                    store
                        .set_pipeline_paused("repo", "plan", 1, true)
                        .await
                        .unwrap()
                );
                let result = serde_json::json!({"afterFingerprint": fp}).to_string();
                // Replaying the same failed review must not schedule a second fix.
                for accepted in [true, false] {
                    let finished = store
                        .finish_pipeline_run_with_rework(
                            &run.id,
                            lease,
                            PipelineOutcome::Failed,
                            &result,
                            Some(&fix),
                        )
                        .await
                        .unwrap();
                    assert_eq!(finished, accepted);
                }
                assert!(claim(&store, "claude_code").await.is_none());
                assert!(
                    store
                        .set_pipeline_paused("repo", "plan", 1, false)
                        .await
                        .unwrap()
                );
            }
        }
        assert!(claim(&store, "claude_code").await.is_none());
        assert_eq!(
            store.list_pipeline_runs("repo").await.unwrap().len(),
            fingerprints.len() * 3
        );
        let events = store.list_pipeline_events("repo", 0).await.unwrap();
        assert_eq!(
            events.iter().filter(|e| e.kind == "rework").count(),
            fingerprints.len() - 1
        );
        assert_eq!(events.iter().any(|e| e.kind == "rework_stalled"), stalled);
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
    async fn checkout_identity_fences_aliases_across_claimers() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        for id in ["path", "alias"] {
            let mut plan = approve_plan(&store, id, &format!("/{id}"), 1).await;
            plan.worktree_identity = "same-tree".into();
            store
                .enqueue_pipeline(&plan, &[implementation(PipelineRunState::Queued)])
                .await
                .unwrap();
        }
        let (a, b) = tokio::join!(claim(&store, "claude_code"), claim(&store, "claude_code"));
        assert_ne!(a.is_some(), b.is_some());
    }

    #[tokio::test]
    async fn foreground_priority_is_shared_with_reviews_and_pipeline_workers() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let reserve = |kind| store.reserve_pipeline_seat("repo", "claude_code", kind, "q");
        let review = reserve("proposal").await.unwrap().unwrap();
        assert!(reserve("proposal").await.unwrap().is_none());
        let plan = approve_plan(&store, "plan", "/path", 1).await;
        store
            .enqueue_pipeline(&plan, &[implementation(PipelineRunState::Queued)])
            .await
            .unwrap();
        let (a, b) = tokio::join!(reserve("chat"), claim(&store, "claude_code"));
        assert_ne!(a.unwrap().is_some(), b.is_some());
        store.update_pipeline_seat(&review, false).await.unwrap();
        store
            .set_pipeline_project_limits(
                "repo",
                PipelineProjectLimits {
                    project: 1,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        store
            .pipeline_demand("repo", "claude_code", "q", true)
            .await
            .unwrap();
        assert!(reserve("chat").await.unwrap().is_none());
        sqlx::query("UPDATE local_pipeline_runs SET state='completed' WHERE state='claimed'")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE local_pipeline_seats SET expires_ms=0 WHERE kind='chat'")
            .execute(&store.pool)
            .await
            .unwrap();
        let plan = approve_plan(&store, "second", "/other", 1).await;
        store
            .enqueue_pipeline(&plan, &[implementation(PipelineRunState::Queued)])
            .await
            .unwrap();
        assert!(claim(&store, "claude_code").await.is_none());
        assert!(reserve("planner").await.unwrap().is_none());
        let chat = reserve("chat").await.unwrap().unwrap();
        store
            .pipeline_demand("repo", "claude_code", "q", false)
            .await
            .unwrap();
        assert!(store.update_pipeline_seat(&chat, true).await.unwrap());
        assert!(claim(&store, "claude_code").await.is_none());
        store.update_pipeline_seat(&chat, false).await.unwrap();
        assert!(claim(&store, "claude_code").await.is_some());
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

    fn running_receipt(run: &PipelineRun, plan: &PipelinePlan) -> crate::UpsertWorkspaceRecord {
        crate::UpsertWorkspaceRecord {
            id: None,
            entity_type: "agent_run".into(),
            scope_key: "repo".into(),
            record_key: run.id.clone(),
            workspace_id: None,
            owner_id: None,
            visibility: None,
            status: None,
            payload_json: serde_json::json!({
                "id": run.id, "repoKey":"repo", "taskId":plan.task_id, "status":"running",
                "prompt":"keep this"
            })
            .to_string(),
            external_ref_json: None,
        }
    }

    #[tokio::test]
    async fn renderer_reload_does_not_leave_finished_runs_active() {
        for (outcome, expected) in [
            (PipelineOutcome::Completed, "completed"),
            (PipelineOutcome::Failed, "failed"),
            (PipelineOutcome::Blocked, "failed"),
            (PipelineOutcome::Cancelled, "cancelled"),
            (PipelineOutcome::Interrupted, "interrupted"),
        ] {
            let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
            let plan = approve_plan(&store, "plan", "/tree", 1).await;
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
            let receipt = running_receipt(&run, &plan);
            store.upsert_workspace_record(&receipt).await.unwrap();
            assert!(
                store
                    .finish_pipeline_run(&run.id, lease, outcome, "{}")
                    .await
                    .unwrap()
            );
            for startup in [false, true] {
                if startup {
                    store.upsert_workspace_record(&receipt).await.unwrap();
                    ensure_tables(&store.pool).await.unwrap();
                }
                let rows = store
                    .list_workspace_records(None, None, false)
                    .await
                    .unwrap();
                let data: serde_json::Value = serde_json::from_str(&rows[0].payload_json).unwrap();
                assert_eq!(data["status"], expected);
                assert_eq!(
                    rows[0].status,
                    if expected == "completed" {
                        "resolved"
                    } else {
                        "open"
                    }
                );
                assert!(data["completedAt"].is_string());
                assert!(data["testEvidence"].is_null());
                assert_eq!(data["prompt"], "keep this");
            }
        }
    }

    #[tokio::test]
    async fn interruption_closes_only_the_matching_running_receipt_and_repairs_old_history() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let plan = approve_plan(&store, "plan", "/tree", 1).await;
        store
            .enqueue_pipeline(&plan, &[implementation(PipelineRunState::Queued)])
            .await
            .unwrap();
        let run = claim(&store, "claude_code").await.unwrap();
        let receipt = running_receipt(&run, &plan);
        store.upsert_workspace_record(&receipt).await.unwrap();
        sqlx::query("UPDATE local_pipeline_runs SET lease_until_ms=0 WHERE id=?")
            .bind(&run.id)
            .execute(&store.pool)
            .await
            .unwrap();
        assert_eq!(store.interrupt_expired_pipeline_runs().await.unwrap(), 1);
        for startup in [false, true] {
            if startup {
                store.upsert_workspace_record(&receipt).await.unwrap();
                ensure_tables(&store.pool).await.unwrap();
            }
            let records = store
                .list_workspace_records(None, None, false)
                .await
                .unwrap();
            let data: serde_json::Value = serde_json::from_str(&records[0].payload_json).unwrap();
            assert_eq!(data["status"], "interrupted");
            assert!(data["completedAt"].is_string());
            assert_eq!(data["prompt"], "keep this");
            ensure_tables(&store.pool).await.unwrap();
            let again = store
                .list_workspace_records(None, None, false)
                .await
                .unwrap();
            assert_eq!(records[0].version, again[0].version);
        }
        for (field, value) in [("taskId", "different"), ("status", "completed")] {
            let mut other = receipt.clone();
            let mut data: serde_json::Value = serde_json::from_str(&other.payload_json).unwrap();
            data[field] = value.into();
            other.payload_json = data.to_string();
            store.upsert_workspace_record(&other).await.unwrap();
            ensure_tables(&store.pool).await.unwrap();
            let rows = store
                .list_workspace_records(None, None, false)
                .await
                .unwrap();
            assert_eq!(rows[0].payload_json, other.payload_json);
        }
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
