//! Purely local `SQLite` persistence for P2 milestones, cross-task DAG dependencies,
//! isolated handoff artifacts, and candidate-bound integration verification.
//!
//! Intentionally stored only in `local_*` tables and excluded from `workspace_records`
//! and `sync-engine` so local Git baselines, worktree paths, handoff patches, and
//! human approval records never leak across devices.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{FromRow, Sqlite, Transaction};
use uuid::Uuid;

use crate::{LocalSnapshotStore, SnapshotStoreError as Error};

type Tx<'a> = Transaction<'a, Sqlite>;
type Result<T> = std::result::Result<T, Error>;

/// SQL fragment embedded in both `claim_pipeline_run` and `start_pipeline_run`
/// to enforce milestone pause/cancel/freeze and cross-task dependency readiness
/// atomically inside the same `BEGIN IMMEDIATE` transaction.
///
/// Independent tasks (not present in `local_milestone_tasks`) are completely unaffected.
pub(crate) const MILESTONE_DEPENDENCY_GATE_SQL: &str = "NOT EXISTS (
    SELECT 1 FROM local_milestone_tasks mt
    JOIN local_milestones m ON m.id = mt.milestone_id AND m.repo_key = mt.repo_key
    WHERE mt.repo_key = queue.repo_key
      AND mt.task_id = queue.task_id
      AND (
        m.paused <> 0
        OR m.cancelled <> 0
        OR m.frozen <> 0
        OR m.authorized_revision IS NULL
        OR m.authorized_revision <> m.graph_revision
        OR mt.state IN ('cancelled', 'frozen', 'invalidated')
        OR (mt.task_revision IS NOT NULL
            AND json_valid(queue.execution_json)
            AND json_extract(queue.execution_json, '$.taskRevision') IS NOT NULL
            AND mt.task_revision <> json_extract(queue.execution_json, '$.taskRevision'))
        OR EXISTS (
            SELECT 1 FROM local_milestone_dependencies dep
            LEFT JOIN local_milestone_tasks up
              ON up.milestone_id = dep.milestone_id
             AND up.repo_key = dep.repo_key
             AND up.task_key = dep.from_task_key
            WHERE dep.milestone_id = mt.milestone_id
              AND dep.repo_key = mt.repo_key
              AND dep.to_task_key = mt.task_key
              AND (
                up.task_key IS NULL
                OR up.state <> 'verified'
                OR up.task_id IS NULL
                OR up.task_revision IS NULL
                OR up.verified_artifact_digest IS NULL
                OR up.verified_artifact_digest = ''
                OR (dep.upstream_task_revision IS NOT NULL AND up.task_revision <> dep.upstream_task_revision)
                OR (dep.upstream_artifact_digest IS NOT NULL AND up.verified_artifact_digest <> dep.upstream_artifact_digest)
                OR EXISTS (
                    SELECT 1 FROM local_pipeline_plans up_p
                    JOIN local_pipeline_runs up_r USING (plan_id, plan_version)
                    WHERE up_p.repo_key = up.repo_key
                      AND up_p.task_id = up.task_id
                      AND (
                        up_r.state IN ('awaiting_approval', 'queued', 'claimed', 'running')
                        OR (up_r.state = 'interrupted' AND up_r.recovered_at_ms IS NULL)
                      )
                )
                OR (
                    up.plan_id IS NOT NULL AND up.plan_version IS NOT NULL
                    AND EXISTS (
                        SELECT 1 FROM local_pipeline_events up_e
                        WHERE up_e.plan_id = up.plan_id
                          AND up_e.plan_version = up.plan_version
                          AND up_e.kind = 'task_cancelled'
                    )
                )
                OR (
                    dep.kind = 'artifact_ready'
                    AND NOT EXISTS (
                        SELECT 1 FROM local_milestone_artifacts a
                        WHERE a.repo_key = up.repo_key
                          AND a.milestone_id = up.milestone_id
                          AND a.task_key = up.task_key
                          AND a.task_id = up.task_id
                          AND a.task_revision = up.task_revision
                          AND a.content_digest = up.verified_artifact_digest
                          AND a.status = 'valid'
                    )
                )
              )
        )
      )
)";

/// SQL fragment embedded in `lead_requests::claim_lead` so a milestone subtask
/// cannot be claimed for planning or worktree creation until its milestone is
/// authorized, active (not paused/cancelled/frozen), and all upstream dependencies
/// are verified with valid artifacts. Independent tasks are completely unaffected.
pub(crate) const MILESTONE_LEAD_READY_GATE_SQL: &str = "NOT EXISTS (
    SELECT 1 FROM local_milestone_tasks mt
    JOIN local_milestones m ON m.id = mt.milestone_id AND m.repo_key = mt.repo_key
    WHERE mt.repo_key = local_lead_requests.repo
      AND mt.task_id = local_lead_requests.task_id
      AND (
        m.paused <> 0
        OR m.cancelled <> 0
        OR m.frozen <> 0
        OR m.authorized_revision IS NULL
        OR m.authorized_revision <> m.graph_revision
        OR mt.state IN ('draft', 'cancelled', 'frozen', 'invalidated')
        OR EXISTS (
            SELECT 1 FROM local_milestone_dependencies dep
            LEFT JOIN local_milestone_tasks up
              ON up.milestone_id = dep.milestone_id
             AND up.repo_key = dep.repo_key
             AND up.task_key = dep.from_task_key
            WHERE dep.milestone_id = mt.milestone_id
              AND dep.repo_key = mt.repo_key
              AND dep.to_task_key = mt.task_key
              AND (
                up.task_key IS NULL
                OR up.state <> 'verified'
                OR up.task_id IS NULL
                OR up.task_revision IS NULL
                OR up.verified_artifact_digest IS NULL
                OR up.verified_artifact_digest = ''
                OR (dep.upstream_task_revision IS NOT NULL AND up.task_revision <> dep.upstream_task_revision)
                OR (dep.upstream_artifact_digest IS NOT NULL AND up.verified_artifact_digest <> dep.upstream_artifact_digest)
                OR EXISTS (
                    SELECT 1 FROM local_pipeline_plans up_p
                    JOIN local_pipeline_runs up_r USING (plan_id, plan_version)
                    WHERE up_p.repo_key = up.repo_key
                      AND up_p.task_id = up.task_id
                      AND (
                        up_r.state IN ('awaiting_approval', 'queued', 'claimed', 'running')
                        OR (up_r.state = 'interrupted' AND up_r.recovered_at_ms IS NULL)
                      )
                )
                OR (
                    dep.kind = 'artifact_ready'
                    AND NOT EXISTS (
                        SELECT 1 FROM local_milestone_artifacts a
                        WHERE a.repo_key = up.repo_key
                          AND a.milestone_id = up.milestone_id
                          AND a.task_key = up.task_key
                          AND a.task_id = up.task_id
                          AND a.task_revision = up.task_revision
                          AND a.content_digest = up.verified_artifact_digest
                          AND a.status = 'valid'
                    )
                )
              )
        )
      )
)";

/// Resolves the verified parent coordination topic when `terms` authorizes a child-topic
/// milestone subtask from an authorized milestone.
pub(crate) async fn verified_milestone_parent_topic_in(
    tx: &mut Tx<'_>,
    repo_key: &str,
    child_topic: &str,
    terms: &Value,
) -> Result<Option<String>> {
    let Some(milestone_id) = terms["milestoneId"].as_str() else {
        return Ok(None);
    };
    let Some(milestone_revision) = terms["milestoneRevision"].as_i64() else {
        return Ok(None);
    };
    let Some(task_key) = terms["taskKey"].as_str() else {
        return Ok(None);
    };
    let parent_topic: Option<String> = sqlx::query_scalar(
        "SELECT m.parent_topic FROM local_milestones m
         JOIN local_milestone_tasks t ON t.milestone_id = m.id AND t.repo_key = m.repo_key
         WHERE m.id = ?1
           AND m.repo_key = ?2
           AND m.authorized_revision = ?3
           AND m.cancelled = 0
           AND m.frozen = 0
           AND t.task_key = ?4
           AND t.child_topic = ?5",
    )
    .bind(milestone_id)
    .bind(repo_key)
    .bind(milestone_revision)
    .bind(task_key)
    .bind(child_topic)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(ref db_parent) = parent_topic
        && let Some(claimed_parent) = terms["parentTopic"].as_str()
        && claimed_parent != db_parent
    {
        return Ok(None);
    }
    Ok(parent_topic)
}

#[allow(clippy::too_many_lines)]
pub(crate) async fn ensure_tables_in(tx: &mut Tx<'_>) -> Result<()> {
    sqlx::raw_sql(
        "CREATE TABLE IF NOT EXISTS local_milestones (
            id TEXT PRIMARY KEY NOT NULL,
            repo_key TEXT NOT NULL,
            repository_id TEXT,
            parent_topic TEXT NOT NULL,
            version_label TEXT NOT NULL,
            title TEXT NOT NULL,
            user_outcome TEXT NOT NULL DEFAULT '',
            scope TEXT NOT NULL DEFAULT '',
            exclusions TEXT NOT NULL DEFAULT '',
            predecessor_milestone_id TEXT,
            key_risks TEXT NOT NULL DEFAULT '',
            delivery_criteria TEXT NOT NULL DEFAULT '',
            base_commit TEXT,
            commit_policy TEXT NOT NULL DEFAULT 'no_commit' CHECK(commit_policy IN ('allow_commit', 'no_commit')),
            paused INTEGER NOT NULL DEFAULT 0,
            cancelled INTEGER NOT NULL DEFAULT 0,
            frozen INTEGER NOT NULL DEFAULT 0,
            graph_revision INTEGER NOT NULL DEFAULT 1,
            authorized_revision INTEGER,
            authorized_at TEXT,
            authorized_turn_id TEXT,
            authorized_level TEXT,
            authorized_policy_revision INTEGER,
            authorized_budget INTEGER,
            authorized_collaboration_json TEXT,
            authorized_snapshot_json TEXT,
            requires_human_experience INTEGER NOT NULL DEFAULT 1,
            human_experience_status TEXT NOT NULL DEFAULT 'pending'
                CHECK(human_experience_status IN ('pending', 'accepted', 'changes_requested')),
            human_experience_note TEXT,
            human_experience_integration_id TEXT,
            human_experience_build_id TEXT,
            human_experience_candidate_digest TEXT,
            human_experience_revision INTEGER,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(repo_key, parent_topic, version_label)
        );
        CREATE INDEX IF NOT EXISTS idx_local_milestones_repo_updated
            ON local_milestones (repo_key, updated_at DESC);

        CREATE TABLE IF NOT EXISTS local_milestone_tasks (
            milestone_id TEXT NOT NULL,
            task_key TEXT NOT NULL,
            repo_key TEXT NOT NULL,
            child_topic TEXT NOT NULL,
            title TEXT NOT NULL,
            goal TEXT NOT NULL,
            scope TEXT NOT NULL DEFAULT '',
            exclusions TEXT NOT NULL DEFAULT '',
            acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
            required INTEGER NOT NULL DEFAULT 1,
            order_index INTEGER NOT NULL DEFAULT 0,
            task_id TEXT,
            task_revision INTEGER,
            proposal_id TEXT,
            plan_id TEXT,
            plan_version INTEGER,
            state TEXT NOT NULL DEFAULT 'draft' CHECK(state IN (
                'draft', 'pending', 'waiting_dependency', 'ready', 'running',
                'verified', 'failed', 'invalidated', 'cancelled', 'frozen'
            )),
            verified_artifact_digest TEXT,
            verified_head_commit TEXT,
            verified_fingerprint TEXT,
            verified_at TEXT,
            invalidated_reason TEXT,
            synthetic_base_commit TEXT,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (milestone_id, task_key),
            UNIQUE (repo_key, child_topic),
            FOREIGN KEY (milestone_id) REFERENCES local_milestones(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_local_milestone_tasks_task
            ON local_milestone_tasks (repo_key, task_id);
        CREATE INDEX IF NOT EXISTS idx_local_milestone_tasks_plan
            ON local_milestone_tasks (repo_key, plan_id, plan_version);

        CREATE TABLE IF NOT EXISTS local_milestone_dependencies (
            milestone_id TEXT NOT NULL,
            repo_key TEXT NOT NULL,
            from_task_key TEXT NOT NULL,
            to_task_key TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'artifact_ready' CHECK(kind IN ('evidence_ready', 'artifact_ready')),
            required_condition TEXT NOT NULL DEFAULT '',
            upstream_task_revision INTEGER,
            upstream_artifact_digest TEXT,
            PRIMARY KEY (milestone_id, from_task_key, to_task_key),
            CHECK (from_task_key <> to_task_key),
            FOREIGN KEY (milestone_id, from_task_key) REFERENCES local_milestone_tasks(milestone_id, task_key) ON DELETE CASCADE,
            FOREIGN KEY (milestone_id, to_task_key) REFERENCES local_milestone_tasks(milestone_id, task_key) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_local_milestone_deps_to
            ON local_milestone_dependencies (milestone_id, to_task_key);

        CREATE TABLE IF NOT EXISTS local_milestone_artifacts (
            id TEXT PRIMARY KEY NOT NULL,
            repo_key TEXT NOT NULL,
            milestone_id TEXT NOT NULL,
            task_key TEXT NOT NULL,
            task_id TEXT NOT NULL,
            task_revision INTEGER NOT NULL,
            plan_id TEXT,
            plan_version INTEGER,
            base_commit TEXT NOT NULL,
            commit_oid TEXT,
            source_fingerprint TEXT NOT NULL,
            source_worktree_path TEXT,
            content_digest TEXT NOT NULL,
            manifest_json TEXT NOT NULL,
            patch_text TEXT NOT NULL,
            dedup_sources_json TEXT NOT NULL DEFAULT '[]',
            status TEXT NOT NULL DEFAULT 'valid' CHECK(status IN ('valid', 'invalidated')),
            created_at TEXT NOT NULL,
            invalidated_at TEXT,
            FOREIGN KEY (milestone_id, task_key) REFERENCES local_milestone_tasks(milestone_id, task_key) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_local_milestone_artifacts_lookup
            ON local_milestone_artifacts (repo_key, milestone_id, task_key, status, created_at DESC);

        CREATE TABLE IF NOT EXISTS local_milestone_integrations (
            id TEXT PRIMARY KEY NOT NULL,
            repo_key TEXT NOT NULL,
            milestone_id TEXT NOT NULL,
            milestone_revision INTEGER NOT NULL,
            candidate_digest TEXT NOT NULL,
            build_id TEXT NOT NULL,
            base_commit TEXT NOT NULL,
            synthetic_commit_oid TEXT,
            worktree_path TEXT,
            worktree_identity TEXT,
            included_artifact_ids_json TEXT NOT NULL DEFAULT '[]',
            dedup_order_json TEXT NOT NULL DEFAULT '[]',
            conflict_paths_json TEXT NOT NULL DEFAULT '[]',
            test_status TEXT NOT NULL DEFAULT 'pending'
                CHECK(test_status IN ('pending', 'skipped', 'passed', 'failed')),
            test_exit_code INTEGER,
            test_summary TEXT,
            review_status TEXT NOT NULL DEFAULT 'pending'
                CHECK(review_status IN ('pending', 'passed', 'changes_requested', 'failed')),
            review_verdict TEXT,
            review_artifact_id TEXT,
            review_summary TEXT,
            status TEXT NOT NULL DEFAULT 'preparing'
                CHECK(status IN ('preparing', 'needs_integration', 'testing', 'reviewing', 'passed', 'failed', 'invalidated')),
            failure_reason TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (milestone_id) REFERENCES local_milestones(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_local_milestone_integrations_latest
            ON local_milestone_integrations (repo_key, milestone_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS local_milestone_batch_idempotency (
            repo_key TEXT NOT NULL,
            milestone_id TEXT NOT NULL,
            milestone_revision INTEGER NOT NULL,
            task_key TEXT NOT NULL,
            request_hash TEXT NOT NULL,
            response_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (repo_key, milestone_id, milestone_revision, task_key)
        );",
    )
    .execute(&mut **tx)
    .await?;
    let has_synthetic_base: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_milestone_tasks') WHERE name = 'synthetic_base_commit')",
    )
    .fetch_one(&mut **tx)
    .await?;
    if !has_synthetic_base {
        sqlx::query("ALTER TABLE local_milestone_tasks ADD COLUMN synthetic_base_commit TEXT")
            .execute(&mut **tx)
            .await?;
    }
    let has_source_wt: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_milestone_artifacts') WHERE name = 'source_worktree_path')",
    )
    .fetch_one(&mut **tx)
    .await?;
    if !has_source_wt {
        sqlx::query("ALTER TABLE local_milestone_artifacts ADD COLUMN source_worktree_path TEXT")
            .execute(&mut **tx)
            .await?;
    }
    for (col, ddl) in [
        (
            "human_experience_integration_id",
            "ALTER TABLE local_milestones ADD COLUMN human_experience_integration_id TEXT",
        ),
        (
            "human_experience_build_id",
            "ALTER TABLE local_milestones ADD COLUMN human_experience_build_id TEXT",
        ),
        (
            "human_experience_candidate_digest",
            "ALTER TABLE local_milestones ADD COLUMN human_experience_candidate_digest TEXT",
        ),
        (
            "human_experience_revision",
            "ALTER TABLE local_milestones ADD COLUMN human_experience_revision INTEGER",
        ),
    ] {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_milestones') WHERE name = ?1)",
        )
        .bind(col)
        .fetch_one(&mut **tx)
        .await?;
        if !exists {
            sqlx::query(ddl).execute(&mut **tx).await?;
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, FromRow)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub struct MilestoneRecord {
    pub id: String,
    pub repo_key: String,
    pub repository_id: Option<String>,
    pub parent_topic: String,
    pub version_label: String,
    pub title: String,
    pub user_outcome: String,
    pub scope: String,
    pub exclusions: String,
    pub predecessor_milestone_id: Option<String>,
    pub key_risks: String,
    pub delivery_criteria: String,
    pub base_commit: Option<String>,
    pub commit_policy: String,
    pub paused: bool,
    pub cancelled: bool,
    pub frozen: bool,
    pub graph_revision: i64,
    pub authorized_revision: Option<i64>,
    pub authorized_at: Option<String>,
    pub authorized_turn_id: Option<String>,
    pub authorized_level: Option<String>,
    pub authorized_policy_revision: Option<i64>,
    pub authorized_budget: Option<i64>,
    pub authorized_collaboration_json: Option<String>,
    pub authorized_snapshot_json: Option<String>,
    pub requires_human_experience: bool,
    pub human_experience_status: String,
    pub human_experience_note: Option<String>,
    pub human_experience_integration_id: Option<String>,
    pub human_experience_build_id: Option<String>,
    pub human_experience_candidate_digest: Option<String>,
    pub human_experience_revision: Option<i64>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordHumanExperienceInput {
    pub repo_key: String,
    pub milestone_id: String,
    pub status: String,
    pub note: Option<String>,
    pub expected_integration_id: String,
    pub expected_build_id: String,
    pub expected_candidate_digest: String,
    pub expected_milestone_revision: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneTaskRecord {
    pub milestone_id: String,
    pub task_key: String,
    pub repo_key: String,
    pub child_topic: String,
    pub title: String,
    pub goal: String,
    pub scope: String,
    pub exclusions: String,
    pub acceptance_criteria_json: String,
    pub required: bool,
    pub order_index: i64,
    pub task_id: Option<String>,
    pub task_revision: Option<i64>,
    pub proposal_id: Option<String>,
    pub plan_id: Option<String>,
    pub plan_version: Option<i64>,
    pub state: String,
    pub verified_artifact_digest: Option<String>,
    pub verified_head_commit: Option<String>,
    pub verified_fingerprint: Option<String>,
    pub verified_at: Option<String>,
    pub invalidated_reason: Option<String>,
    pub synthetic_base_commit: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneDependencyRecord {
    pub milestone_id: String,
    pub repo_key: String,
    pub from_task_key: String,
    pub to_task_key: String,
    pub kind: String,
    pub required_condition: String,
    pub upstream_task_revision: Option<i64>,
    pub upstream_artifact_digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneArtifactRecord {
    pub id: String,
    pub repo_key: String,
    pub milestone_id: String,
    pub task_key: String,
    pub task_id: String,
    pub task_revision: i64,
    pub plan_id: Option<String>,
    pub plan_version: Option<i64>,
    pub base_commit: String,
    pub commit_oid: Option<String>,
    pub source_fingerprint: String,
    pub source_worktree_path: Option<String>,
    pub content_digest: String,
    pub manifest_json: String,
    pub patch_text: String,
    pub dedup_sources_json: String,
    pub status: String,
    pub created_at: String,
    pub invalidated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneIntegrationRecord {
    pub id: String,
    pub repo_key: String,
    pub milestone_id: String,
    pub milestone_revision: i64,
    pub candidate_digest: String,
    pub build_id: String,
    pub base_commit: String,
    pub synthetic_commit_oid: Option<String>,
    pub worktree_path: Option<String>,
    pub worktree_identity: Option<String>,
    pub included_artifact_ids_json: String,
    pub dedup_order_json: String,
    pub conflict_paths_json: String,
    pub test_status: String,
    pub test_exit_code: Option<i64>,
    pub test_summary: Option<String>,
    pub review_status: String,
    pub review_verdict: Option<String>,
    pub review_artifact_id: Option<String>,
    pub review_summary: Option<String>,
    pub status: String,
    pub failure_reason: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneAcceptanceCriterion {
    pub id: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneTaskInput {
    pub task_key: String,
    pub title: String,
    pub goal: String,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub exclusions: String,
    #[serde(default)]
    pub acceptance_criteria: Vec<MilestoneAcceptanceCriterion>,
    #[serde(default = "default_true")]
    pub required: bool,
    #[serde(default)]
    pub order_index: i64,
}

const fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneDependencyInput {
    pub from_task_key: String,
    pub to_task_key: String,
    #[serde(default = "default_dep_kind")]
    pub kind: String,
    #[serde(default)]
    pub required_condition: String,
    #[serde(default)]
    pub repo_key: Option<String>,
}

fn default_dep_kind() -> String {
    "artifact_ready".to_owned()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SaveMilestoneDraftInput {
    pub id: Option<String>,
    pub repo_key: String,
    pub repository_id: Option<String>,
    pub parent_topic: String,
    pub version_label: String,
    pub title: String,
    #[serde(default)]
    pub user_outcome: String,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub exclusions: String,
    pub predecessor_milestone_id: Option<String>,
    #[serde(default)]
    pub key_risks: String,
    #[serde(default)]
    pub delivery_criteria: String,
    pub base_commit: Option<String>,
    #[serde(default = "default_commit_policy")]
    pub commit_policy: String,
    #[serde(default = "default_true")]
    pub requires_human_experience: bool,
    pub expected_graph_revision: Option<i64>,
    pub tasks: Vec<MilestoneTaskInput>,
    #[serde(default)]
    pub dependencies: Vec<MilestoneDependencyInput>,
}

fn default_commit_policy() -> String {
    "no_commit".to_owned()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizeMilestoneInput {
    pub repo_key: String,
    pub milestone_id: String,
    pub expected_graph_revision: i64,
    pub authorized_turn_id: Option<String>,
    pub level: String,
    pub policy_revision: i64,
    pub budget: i64,
    pub collaboration_json: Option<String>,
    pub base_commit: Option<String>,
    pub commit_policy: Option<String>,
    pub task_keys: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneBlocker {
    pub code: String,
    pub reason: String,
    pub next_step: String,
    pub task_key: Option<String>,
    pub conflict_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneSummary {
    pub milestone_id: String,
    pub version_label: String,
    pub title: String,
    pub status: String,
    pub quality_verdict: String,
    pub required_completed: usize,
    pub required_total: usize,
    pub optional_completed: usize,
    pub optional_total: usize,
    pub next_action: String,
    pub blockers: Vec<MilestoneBlocker>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneGraph {
    pub milestone: MilestoneRecord,
    pub tasks: Vec<MilestoneTaskRecord>,
    pub dependencies: Vec<MilestoneDependencyRecord>,
    pub artifacts: Vec<MilestoneArtifactRecord>,
    pub latest_integration: Option<MilestoneIntegrationRecord>,
    pub summary: MilestoneSummary,
    pub topological_order: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecordMilestoneArtifactInput {
    pub repo_key: String,
    pub milestone_id: String,
    pub task_key: String,
    pub task_id: String,
    pub task_revision: i64,
    pub plan_id: Option<String>,
    pub plan_version: Option<i64>,
    pub base_commit: String,
    pub commit_oid: Option<String>,
    pub source_fingerprint: String,
    #[serde(default)]
    pub source_worktree_path: Option<String>,
    pub content_digest: String,
    pub manifest_json: String,
    pub patch_text: String,
    pub dedup_sources: Vec<String>,
    #[serde(default)]
    pub expected_upstream_digests: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizeMilestoneAtomicInput {
    pub repo_key: String,
    pub project_root: String,
    pub milestone_id: String,
    pub expected_graph_revision: i64,
    pub authorized_turn_id: Option<String>,
    pub level: String,
    pub policy_revision: i64,
    pub budget: i64,
    pub collaboration_json: Option<String>,
    pub verified_base_commit: String,
    pub verified_workspace_fingerprint: String,
    pub commit_policy: Option<String>,
    pub cross_engine_recovery: bool,
    pub online_dependencies: bool,
    pub task_keys: Option<Vec<String>>,
    pub request_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizedMilestoneTaskReceipt {
    pub task_key: String,
    pub child_topic: String,
    pub proposal_id: String,
    pub task_id: String,
    pub task_revision: i64,
    pub replayed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizeMilestoneAtomicResult {
    pub graph: MilestoneGraph,
    pub authorized_tasks: Vec<AuthorizedMilestoneTaskReceipt>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SaveMilestoneIntegrationInput {
    pub id: String,
    pub repo_key: String,
    pub milestone_id: String,
    pub milestone_revision: i64,
    pub candidate_digest: String,
    pub build_id: String,
    pub base_commit: String,
    pub synthetic_commit_oid: Option<String>,
    pub worktree_path: Option<String>,
    pub worktree_identity: Option<String>,
    pub included_artifact_ids: Vec<String>,
    pub dedup_order: Vec<String>,
    pub conflict_paths: Vec<String>,
    pub test_status: String,
    pub test_exit_code: Option<i64>,
    pub test_summary: Option<String>,
    pub status: String,
    pub failure_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecordIntegrationReviewInput {
    pub repo_key: String,
    pub milestone_id: String,
    pub integration_id: String,
    pub candidate_digest: String,
    pub build_id: String,
    pub review_verdict: String,
    pub review_artifact_id: String,
    pub review_summary: String,
}

/// Validates a milestone dependency graph and returns a deterministic Kahn topological order,
/// or returns an error naming the exact cycle path, missing node, duplicate edge, or cross-project edge.
///
/// # Errors
/// Returns `OrchestratorConflict` when the graph is invalid or contains a cycle.
pub fn validate_dag_and_toposort(
    repo_key: &str,
    task_keys: &[String],
    dependencies: &[MilestoneDependencyInput],
) -> Result<Vec<String>> {
    let mut node_set = BTreeSet::new();
    for key in task_keys {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return Err(Error::OrchestratorConflict(
                "invalid_task_key::Task key cannot be empty.".into(),
            ));
        }
        if !node_set.insert(trimmed.to_owned()) {
            return Err(Error::OrchestratorConflict(format!(
                "duplicate_task_key::Duplicate task key '{trimmed}'."
            )));
        }
    }

    let mut adj: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut indegree: BTreeMap<String, usize> = BTreeMap::new();
    for node in &node_set {
        adj.insert(node.clone(), Vec::new());
        indegree.insert(node.clone(), 0);
    }

    let mut seen_edges = BTreeSet::new();
    for dep in dependencies {
        if let Some(edge_repo) = dep.repo_key.as_deref()
            && !edge_repo.is_empty()
            && edge_repo != repo_key
        {
            return Err(Error::OrchestratorConflict(format!(
                "cross_project_dependency::Dependency edge '{} -> {}' references repository '{edge_repo}' instead of '{repo_key}'.",
                dep.from_task_key, dep.to_task_key
            )));
        }
        if !matches!(dep.kind.as_str(), "evidence_ready" | "artifact_ready") {
            return Err(Error::OrchestratorConflict(format!(
                "invalid_dependency_kind::Unsupported dependency kind '{}'.",
                dep.kind
            )));
        }
        let from = dep.from_task_key.trim();
        let to = dep.to_task_key.trim();
        if !node_set.contains(from) {
            return Err(Error::OrchestratorConflict(format!(
                "missing_dependency_node::Upstream task '{from}' does not exist in milestone."
            )));
        }
        if !node_set.contains(to) {
            return Err(Error::OrchestratorConflict(format!(
                "missing_dependency_node::Downstream task '{to}' does not exist in milestone."
            )));
        }
        if from == to {
            return Err(Error::OrchestratorConflict(format!(
                "dependency_cycle::Cycle detected: {from} -> {to}"
            )));
        }
        if !seen_edges.insert((from.to_owned(), to.to_owned())) {
            return Err(Error::OrchestratorConflict(format!(
                "duplicate_dependency::Duplicate dependency edge '{from} -> {to}'."
            )));
        }
        if let Some(children) = adj.get_mut(from) {
            children.push(to.to_owned());
        }
        if let Some(deg) = indegree.get_mut(to) {
            *deg += 1;
        }
    }

    for children in adj.values_mut() {
        children.sort();
    }

    // Kahn's topological sort using a sorted set for deterministic tie-breaking.
    let mut ready: BTreeSet<String> = indegree
        .iter()
        .filter(|&(_, &deg)| deg == 0)
        .map(|(node, _)| node.clone())
        .collect();
    let mut order = Vec::with_capacity(node_set.len());
    while let Some(node) = ready.pop_first() {
        order.push(node.clone());
        if let Some(children) = adj.get(&node) {
            for child in children {
                if let Some(deg) = indegree.get_mut(child) {
                    *deg = deg.saturating_sub(1);
                    if *deg == 0 {
                        ready.insert(child.clone());
                    }
                }
            }
        }
    }

    if order.len() == node_set.len() {
        return Ok(order);
    }

    let cycle = find_cycle_path(&node_set, &adj);
    Err(Error::OrchestratorConflict(format!(
        "dependency_cycle::Cycle detected: {}",
        cycle.join(" -> ")
    )))
}

fn find_cycle_path(nodes: &BTreeSet<String>, adj: &BTreeMap<String, Vec<String>>) -> Vec<String> {
    fn dfs(
        node: &str,
        adj: &BTreeMap<String, Vec<String>>,
        color: &mut BTreeMap<String, u8>,
        stack: &mut Vec<String>,
    ) -> Option<Vec<String>> {
        color.insert(node.to_owned(), 1);
        stack.push(node.to_owned());
        if let Some(children) = adj.get(node) {
            for next in children {
                match color.get(next).copied().unwrap_or(0) {
                    1 => {
                        let start = stack.iter().position(|n| n == next).unwrap_or(0);
                        let mut cycle = stack[start..].to_vec();
                        cycle.push(next.clone());
                        return Some(cycle);
                    }
                    0 => {
                        if let Some(cycle) = dfs(next, adj, color, stack) {
                            return Some(cycle);
                        }
                    }
                    _ => {}
                }
            }
        }
        stack.pop();
        color.insert(node.to_owned(), 2);
        None
    }

    // 0 = unvisited, 1 = visiting (on stack), 2 = visited
    let mut color: BTreeMap<String, u8> = BTreeMap::new();
    let mut stack: Vec<String> = Vec::new();

    for node in nodes {
        if color.get(node).copied().unwrap_or(0) == 0
            && let Some(cycle) = dfs(node, adj, &mut color, &mut stack)
        {
            return cycle;
        }
    }
    Vec::new()
}

/// Computes transitive upstream task keys for `target_task_key` in deterministic topological order
/// across all dependency edge kinds (`artifact_ready` and `evidence_ready`).
#[must_use]
pub fn transitive_upstream_order(
    topological_order: &[String],
    dependencies: &[MilestoneDependencyRecord],
    target_task_key: &str,
) -> Vec<String> {
    let mut reverse_adj: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for dep in dependencies {
        reverse_adj
            .entry(dep.to_task_key.as_str())
            .or_default()
            .push(dep.from_task_key.as_str());
    }
    let mut ancestors = BTreeSet::new();
    let mut queue = VecDeque::new();
    queue.push_back(target_task_key);
    while let Some(curr) = queue.pop_front() {
        if let Some(parents) = reverse_adj.get(curr) {
            for &parent in parents {
                if ancestors.insert(parent) {
                    queue.push_back(parent);
                }
            }
        }
    }
    topological_order
        .iter()
        .filter(|key| ancestors.contains(key.as_str()))
        .cloned()
        .collect()
}

/// Computes transitive upstream task keys reachable strictly via `artifact_ready` edges
/// (actual file/code inheritance), excluding `evidence_ready`-only ordering dependencies.
#[must_use]
pub fn transitive_artifact_inheritance_order(
    topological_order: &[String],
    dependencies: &[MilestoneDependencyRecord],
    target_task_key: &str,
) -> Vec<String> {
    let mut reverse_adj: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for dep in dependencies {
        if dep.kind == "artifact_ready" {
            reverse_adj
                .entry(dep.to_task_key.as_str())
                .or_default()
                .push(dep.from_task_key.as_str());
        }
    }
    let mut ancestors = BTreeSet::new();
    let mut queue = VecDeque::new();
    queue.push_back(target_task_key);
    while let Some(curr) = queue.pop_front() {
        if let Some(parents) = reverse_adj.get(curr) {
            for &parent in parents {
                if ancestors.insert(parent) {
                    queue.push_back(parent);
                }
            }
        }
    }
    topological_order
        .iter()
        .filter(|key| ancestors.contains(key.as_str()))
        .cloned()
        .collect()
}

/// Resolved upstream dependencies split between all dependencies (requiring live evidence
/// verification) and strictly `artifact_ready` ancestors (copied into synthetic baselines and
/// recorded in `dedup_sources`).
#[derive(Debug, Clone)]
pub struct ResolvedUpstreamDependencies {
    pub all_dependencies: Vec<MilestoneArtifactRecord>,
    pub artifact_inheritance: Vec<MilestoneArtifactRecord>,
}

/// Computes a milestone's truthful status, quality verdict, blockers, and next action.
#[must_use]
#[allow(clippy::too_many_lines)]
pub fn compute_milestone_summary(
    milestone: &MilestoneRecord,
    tasks: &[MilestoneTaskRecord],
    dependencies: &[MilestoneDependencyRecord],
    latest_integration: Option<&MilestoneIntegrationRecord>,
) -> MilestoneSummary {
    let required_tasks: Vec<&MilestoneTaskRecord> = tasks.iter().filter(|t| t.required).collect();
    let optional_tasks: Vec<&MilestoneTaskRecord> = tasks.iter().filter(|t| !t.required).collect();
    let required_total = required_tasks.len();
    let required_completed = required_tasks
        .iter()
        .filter(|t| t.state == "verified" && t.verified_artifact_digest.is_some())
        .count();
    let optional_total = optional_tasks.len();
    let optional_completed = optional_tasks
        .iter()
        .filter(|t| t.state == "verified" && t.verified_artifact_digest.is_some())
        .count();

    let mut blockers = Vec::new();
    for task in &required_tasks {
        match task.state.as_str() {
            "failed" => blockers.push(MilestoneBlocker {
                code: "task_failed".into(),
                reason: format!("Required task '{}' failed verification.", task.title),
                next_step: "Inspect failure evidence, fix or rework the task, then retry.".into(),
                task_key: Some(task.task_key.clone()),
                conflict_paths: Vec::new(),
            }),
            "invalidated" => blockers.push(MilestoneBlocker {
                code: "dependency_invalidated".into(),
                reason: task.invalidated_reason.clone().unwrap_or_else(|| {
                    format!(
                        "Task '{}' was invalidated because an upstream dependency changed.",
                        task.title
                    )
                }),
                next_step: "Wait for upstream task to re-verify, then re-run this task.".into(),
                task_key: Some(task.task_key.clone()),
                conflict_paths: Vec::new(),
            }),
            "cancelled" => blockers.push(MilestoneBlocker {
                code: "task_cancelled".into(),
                reason: format!("Required task '{}' was cancelled.", task.title),
                next_step: "Create a revised milestone version or re-authorize the task.".into(),
                task_key: Some(task.task_key.clone()),
                conflict_paths: Vec::new(),
            }),
            "frozen" => blockers.push(MilestoneBlocker {
                code: "task_frozen".into(),
                reason: format!("Required task '{}' is frozen.", task.title),
                next_step: "Resolve the freeze before continuing execution.".into(),
                task_key: Some(task.task_key.clone()),
                conflict_paths: Vec::new(),
            }),
            _ => {}
        }
    }

    // Detect dependency waits for visibility (not necessarily terminal blockers when upstream is running).
    let task_map: BTreeMap<&str, &MilestoneTaskRecord> =
        tasks.iter().map(|t| (t.task_key.as_str(), t)).collect();
    for dep in dependencies {
        if let (Some(up), Some(down)) = (
            task_map.get(dep.from_task_key.as_str()),
            task_map.get(dep.to_task_key.as_str()),
        ) && down.required
            && down.state != "verified"
            && up.state != "verified"
            && matches!(
                up.state.as_str(),
                "failed" | "invalidated" | "cancelled" | "frozen"
            )
        {
            blockers.push(MilestoneBlocker {
                code: "upstream_blocked".into(),
                reason: format!(
                    "Task '{}' is blocked by upstream task '{}' ({}).",
                    down.title, up.title, up.state
                ),
                next_step: format!("Resolve upstream task '{}' first.", up.title),
                task_key: Some(down.task_key.clone()),
                conflict_paths: Vec::new(),
            });
        }
    }

    let current_integration = latest_integration.filter(|i| {
        milestone
            .authorized_revision
            .is_some_and(|rev| i.milestone_revision == rev)
    });

    if let Some(integ) = current_integration {
        let conflicts: Vec<String> =
            serde_json::from_str(&integ.conflict_paths_json).unwrap_or_default();
        match integ.status.as_str() {
            "needs_integration" => blockers.push(MilestoneBlocker {
                code: "integration_conflict".into(),
                reason: integ.failure_reason.clone().unwrap_or_else(|| {
                    "Isolated integration detected conflicting changes across tasks.".into()
                }),
                next_step: "Resolve conflicting paths in the affected tasks and re-run integration."
                    .into(),
                task_key: None,
                conflict_paths: conflicts,
            }),
            "failed" => blockers.push(MilestoneBlocker {
                code: "integration_failed".into(),
                reason: integ.failure_reason.clone().unwrap_or_else(|| {
                    "Milestone integration tests or independent final review failed.".into()
                }),
                next_step:
                    "Review integration test output and review findings, rework the failing task, then re-integrate."
                        .into(),
                task_key: None,
                conflict_paths: conflicts,
            }),
            "invalidated" => blockers.push(MilestoneBlocker {
                code: "integration_invalidated".into(),
                reason: integ.failure_reason.clone().unwrap_or_else(|| {
                    "Previous integration candidate was invalidated by a required task update."
                        .into()
                }),
                next_step: "Run a fresh isolated integration on the latest verified artifacts."
                    .into(),
                task_key: None,
                conflict_paths: conflicts,
            }),
            _ => {}
        }
    }

    let all_required_verified = required_total > 0 && required_completed == required_total;
    let experience_matches_candidate = |integ: &MilestoneIntegrationRecord| {
        milestone.human_experience_status == "accepted"
            && milestone.human_experience_integration_id.as_deref() == Some(integ.id.as_str())
            && milestone.human_experience_build_id.as_deref() == Some(integ.build_id.as_str())
            && milestone.human_experience_candidate_digest.as_deref()
                == Some(integ.candidate_digest.as_str())
            && milestone.human_experience_revision == milestone.authorized_revision
    };

    let quality_verdict = match current_integration {
        Some(integ) if integ.status == "needs_integration" => "needs_integration",
        Some(integ) if integ.test_status == "failed" => "tests_failed",
        Some(integ) if integ.review_status == "changes_requested" => "review_requested_changes",
        Some(integ) if integ.status == "failed" || integ.status == "invalidated" => {
            "needs_integration"
        }
        Some(integ)
            if integ.status == "passed"
                && all_required_verified
                && (!milestone.requires_human_experience
                    || experience_matches_candidate(integ)) =>
        {
            "accepted"
        }
        Some(integ) if integ.status == "passed" && all_required_verified => {
            "verified_pending_experience"
        }
        _ => "not_evaluated",
    };

    let (status, next_action) = if milestone.cancelled || milestone.frozen || milestone.paused {
        let action = if milestone.cancelled {
            "Milestone cancelled; completed worktrees and evidence are preserved."
        } else if milestone.frozen {
            "Milestone frozen; review terms or create a new version."
        } else {
            "Resume milestone when ready to allow new task starts."
        };
        ("paused_or_cancelled", action)
    } else if milestone.authorized_revision.is_none() {
        (
            "draft",
            "Review milestone tasks, dependencies, and boundaries, then authorize this version.",
        )
    } else if !blockers.is_empty() {
        (
            "blocked",
            "Resolve listed blockers and re-run affected tasks or integration.",
        )
    } else if all_required_verified {
        match current_integration {
            Some(integ) if integ.status == "passed" => {
                if milestone.requires_human_experience && !experience_matches_candidate(integ) {
                    (
                        "awaiting_experience",
                        "All required tasks passed isolated integration; complete human experience acceptance.",
                    )
                } else {
                    ("accepted", "Milestone accepted and ready as next baseline.")
                }
            }
            Some(integ)
                if matches!(integ.status.as_str(), "preparing" | "testing" | "reviewing") =>
            {
                (
                    "integrating",
                    "Wait for isolated integration tests and independent final review to finish.",
                )
            }
            _ => (
                "integrating",
                "Run isolated milestone integration tests and independent final review.",
            ),
        }
    } else if tasks
        .iter()
        .any(|t| matches!(t.state.as_str(), "running" | "verified"))
    {
        (
            "in_progress",
            "Monitor active subtasks; downstream tasks will unlock automatically after upstream verification.",
        )
    } else {
        (
            "pending_start",
            "Start authorized root tasks or let the local pipeline claim ready subtasks.",
        )
    };

    MilestoneSummary {
        milestone_id: milestone.id.clone(),
        version_label: milestone.version_label.clone(),
        title: milestone.title.clone(),
        status: status.into(),
        quality_verdict: quality_verdict.into(),
        required_completed,
        required_total,
        optional_completed,
        optional_total,
        next_action: next_action.into(),
        blockers,
    }
}

/// Invalidates an upstream task and all transitive downstream milestone tasks inside the
/// caller's existing `BEGIN IMMEDIATE` transaction.
///
/// - Marks upstream & downstream verified artifacts as `invalidated`.
/// - Marks any milestone integration for the affected milestone as `invalidated`.
/// - Revokes downstream `claimed` runs back to `queued` (clearing lease).
/// - Requests cancellation on downstream `running` runs so late results are isolated.
/// - Leaves unaffected sibling branches untouched.
///
/// # Errors
/// Returns a storage error when `SQLite` updates fail.
#[allow(clippy::too_many_lines)]
pub(crate) async fn invalidate_milestone_downstream_in(
    tx: &mut Tx<'_>,
    repo_key: &str,
    task_id: &str,
    reason: &str,
    now_ms: i64,
) -> Result<Vec<String>> {
    let matches: Vec<(String, String)> = sqlx::query_as(
        "SELECT milestone_id, task_key FROM local_milestone_tasks
         WHERE repo_key = ?1 AND task_id = ?2",
    )
    .bind(repo_key)
    .bind(task_id)
    .fetch_all(&mut **tx)
    .await?;

    if matches.is_empty() {
        return Ok(Vec::new());
    }

    let now_rfc = Utc::now().to_rfc3339();
    let mut affected_downstream_keys = Vec::new();

    for (milestone_id, root_key) in matches {
        // 1. Invalidate the upstream task's verified status and artifacts.
        sqlx::query(
            "UPDATE local_milestone_tasks
             SET state = CASE WHEN state = 'verified' THEN 'invalidated' ELSE state END,
                 verified_artifact_digest = NULL,
                 verified_head_commit = NULL,
                 verified_fingerprint = NULL,
                 verified_at = NULL,
                 invalidated_reason = CASE WHEN state = 'verified' THEN ?1 ELSE invalidated_reason END,
                 updated_at = ?2
             WHERE milestone_id = ?3 AND repo_key = ?4 AND task_key = ?5",
        )
        .bind(reason)
        .bind(&now_rfc)
        .bind(&milestone_id)
        .bind(repo_key)
        .bind(&root_key)
        .execute(&mut **tx)
        .await?;

        sqlx::query(
            "UPDATE local_milestone_artifacts
             SET status = 'invalidated', invalidated_at = ?1
             WHERE repo_key = ?2 AND milestone_id = ?3 AND task_key = ?4 AND status = 'valid'",
        )
        .bind(&now_rfc)
        .bind(repo_key)
        .bind(&milestone_id)
        .bind(&root_key)
        .execute(&mut **tx)
        .await?;

        // 2. Any integration and prior acceptance for this milestone are now invalidated.
        sqlx::query(
            "UPDATE local_milestone_integrations
             SET status = 'invalidated', failure_reason = ?1, updated_at = ?2
             WHERE repo_key = ?3 AND milestone_id = ?4 AND status <> 'invalidated'",
        )
        .bind(reason)
        .bind(&now_rfc)
        .bind(repo_key)
        .bind(&milestone_id)
        .execute(&mut **tx)
        .await?;

        sqlx::query(
            "UPDATE local_milestones
             SET human_experience_status = 'pending',
                 human_experience_note = NULL,
                 human_experience_integration_id = NULL,
                 human_experience_build_id = NULL,
                 human_experience_candidate_digest = NULL,
                 human_experience_revision = NULL,
                 updated_at = ?1
             WHERE repo_key = ?2 AND id = ?3
               AND (human_experience_status <> 'pending' OR human_experience_integration_id IS NOT NULL)",
        )
        .bind(&now_rfc)
        .bind(repo_key)
        .bind(&milestone_id)
        .execute(&mut **tx)
        .await?;

        // 3. BFS forward over dependency edges to find all transitive downstream tasks.
        let edges: Vec<(String, String)> = sqlx::query_as(
            "SELECT from_task_key, to_task_key FROM local_milestone_dependencies
             WHERE milestone_id = ?1 AND repo_key = ?2",
        )
        .bind(&milestone_id)
        .bind(repo_key)
        .fetch_all(&mut **tx)
        .await?;

        let mut forward: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (from, to) in edges {
            forward.entry(from).or_default().push(to);
        }

        let mut visited = BTreeSet::new();
        let mut queue = VecDeque::new();
        queue.push_back(root_key.clone());
        while let Some(curr) = queue.pop_front() {
            if let Some(children) = forward.get(&curr) {
                for child in children {
                    if visited.insert(child.clone()) {
                        queue.push_back(child.clone());
                    }
                }
            }
        }

        for down_key in visited {
            affected_downstream_keys.push(down_key.clone());
            sqlx::query(
                "UPDATE local_milestone_tasks
                 SET state = CASE WHEN state IN ('cancelled', 'frozen') THEN state ELSE 'invalidated' END,
                     verified_artifact_digest = NULL,
                     verified_head_commit = NULL,
                     verified_fingerprint = NULL,
                     verified_at = NULL,
                     invalidated_reason = ?1,
                     updated_at = ?2
                 WHERE milestone_id = ?3 AND repo_key = ?4 AND task_key = ?5",
            )
            .bind(reason)
            .bind(&now_rfc)
            .bind(&milestone_id)
            .bind(repo_key)
            .bind(&down_key)
            .execute(&mut **tx)
            .await?;

            sqlx::query(
                "UPDATE local_milestone_artifacts
                 SET status = 'invalidated', invalidated_at = ?1
                 WHERE repo_key = ?2 AND milestone_id = ?3 AND task_key = ?4 AND status = 'valid'",
            )
            .bind(&now_rfc)
            .bind(repo_key)
            .bind(&milestone_id)
            .bind(&down_key)
            .execute(&mut **tx)
            .await?;

            let down_binding: Option<(Option<String>, Option<String>, Option<String>)> =
                sqlx::query_as(
                    "SELECT task_id, plan_id, synthetic_base_commit FROM local_milestone_tasks
                     WHERE milestone_id = ?1 AND repo_key = ?2 AND task_key = ?3",
                )
                .bind(&milestone_id)
                .bind(repo_key)
                .bind(&down_key)
                .fetch_optional(&mut **tx)
                .await?;

            if let Some((Some(down_tid), down_plan_id, down_synth_base)) = down_binding {
                let already_bound_to_old_base = down_plan_id.is_some() || down_synth_base.is_some();
                if already_bound_to_old_base {
                    // Downstream task already planned or materialized against the old upstream:
                    // pause its plan, cancel non-running runs, and freeze its stale lead request
                    // so the old submission can never deliver or resume without explicit replanning.
                    sqlx::query(
                        "UPDATE local_pipeline_plans SET paused = 1
                         WHERE repo_key = ?1 AND task_id = ?2",
                    )
                    .bind(repo_key)
                    .bind(&down_tid)
                    .execute(&mut **tx)
                    .await?;

                    sqlx::query(
                        "UPDATE local_lead_requests SET state = 'frozen'
                         WHERE repo = ?1 AND task_id = ?2 AND state <> 'replaced'",
                    )
                    .bind(repo_key)
                    .bind(&down_tid)
                    .execute(&mut **tx)
                    .await?;
                }

                // Revoke pre-launch claimed runs (and cancel queued runs for already-bound stale plans).
                let revoked: Vec<(String, String, i64)> = if already_bound_to_old_base {
                    sqlx::query_as(
                        "UPDATE local_pipeline_runs
                         SET state = 'cancelled', cancel_requested = 1, lease_token = NULL, lease_until_ms = NULL, updated_at_ms = ?1
                         WHERE state IN ('awaiting_approval', 'queued', 'claimed')
                           AND (plan_id, plan_version) IN (
                               SELECT plan_id, plan_version FROM local_pipeline_plans
                               WHERE repo_key = ?2 AND task_id = ?3
                           )
                         RETURNING id, plan_id, plan_version",
                    )
                    .bind(now_ms)
                    .bind(repo_key)
                    .bind(&down_tid)
                    .fetch_all(&mut **tx)
                    .await?
                } else {
                    sqlx::query_as(
                        "UPDATE local_pipeline_runs
                         SET state = 'queued', lease_token = NULL, lease_until_ms = NULL, updated_at_ms = ?1
                         WHERE state = 'claimed'
                           AND (plan_id, plan_version) IN (
                               SELECT plan_id, plan_version FROM local_pipeline_plans
                               WHERE repo_key = ?2 AND task_id = ?3
                           )
                         RETURNING id, plan_id, plan_version",
                    )
                    .bind(now_ms)
                    .bind(repo_key)
                    .bind(&down_tid)
                    .fetch_all(&mut **tx)
                    .await?
                };

                for (run_id, plan_id, plan_version) in revoked {
                    sqlx::query(
                        "INSERT INTO local_pipeline_events (plan_id, plan_version, run_id, kind, detail, at_ms)
                         VALUES (?, ?, ?, 'dependency_invalidated', ?, ?)",
                    )
                    .bind(&plan_id)
                    .bind(plan_version)
                    .bind(&run_id)
                    .bind(reason)
                    .bind(now_ms)
                    .execute(&mut **tx)
                    .await?;
                }

                // Request cancellation on running downstream steps so late results are isolated.
                let running: Vec<(String, String, i64)> = sqlx::query_as(
                    "UPDATE local_pipeline_runs
                     SET cancel_requested = 1, updated_at_ms = ?1
                     WHERE state = 'running' AND cancel_requested = 0
                       AND (plan_id, plan_version) IN (
                           SELECT plan_id, plan_version FROM local_pipeline_plans
                           WHERE repo_key = ?2 AND task_id = ?3
                       )
                     RETURNING id, plan_id, plan_version",
                )
                .bind(now_ms)
                .bind(repo_key)
                .bind(&down_tid)
                .fetch_all(&mut **tx)
                .await?;

                for (run_id, plan_id, plan_version) in running {
                    sqlx::query(
                        "INSERT INTO local_pipeline_events (plan_id, plan_version, run_id, kind, detail, at_ms)
                         VALUES (?, ?, ?, 'cancel_requested', ?, ?)",
                    )
                    .bind(&plan_id)
                    .bind(plan_version)
                    .bind(&run_id)
                    .bind(format!("dependency_invalidated::{reason}"))
                    .bind(now_ms)
                    .execute(&mut **tx)
                    .await?;
                }
            }
        }
    }

    Ok(affected_downstream_keys)
}

/// Validates whether a child topic belongs to an authorized milestone whose `parent_topic`
/// matches the confirmed discussion turn, allowing parent-topic confirmation to authorize
/// child-topic subtask proposals without relaxing single-task validation.
pub(crate) async fn verify_milestone_parent_chat_link_in(
    tx: &mut Tx<'_>,
    repo_key: &str,
    child_topic: &str,
    turn_topic: &str,
    turn_id: &str,
    terms: &Value,
) -> Result<bool> {
    let Some(milestone_id) = terms["milestoneId"].as_str() else {
        return Ok(false);
    };
    let Some(milestone_revision) = terms["milestoneRevision"].as_i64() else {
        return Ok(false);
    };
    let Some(task_key) = terms["taskKey"].as_str() else {
        return Ok(false);
    };
    let linked: bool = sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM local_milestones m
            JOIN local_milestone_tasks t ON t.milestone_id = m.id AND t.repo_key = m.repo_key
            WHERE m.id = ?1
              AND m.repo_key = ?2
              AND m.parent_topic = ?3
              AND m.authorized_revision = ?4
              AND m.cancelled = 0
              AND m.frozen = 0
              AND (m.authorized_turn_id IS NULL OR m.authorized_turn_id = ?5)
              AND t.task_key = ?6
              AND t.child_topic = ?7
        )",
    )
    .bind(milestone_id)
    .bind(repo_key)
    .bind(turn_topic)
    .bind(milestone_revision)
    .bind(turn_id)
    .bind(task_key)
    .bind(child_topic)
    .fetch_one(&mut **tx)
    .await?;
    Ok(linked)
}

async fn clear_milestone_human_experience_in(
    tx: &mut Tx<'_>,
    repo_key: &str,
    milestone_id: &str,
    now: &str,
) -> Result<()> {
    sqlx::query(
        "UPDATE local_milestones
         SET human_experience_status = 'pending',
             human_experience_note = NULL,
             human_experience_integration_id = NULL,
             human_experience_build_id = NULL,
             human_experience_candidate_digest = NULL,
             human_experience_revision = NULL,
             updated_at = ?1
         WHERE repo_key = ?2 AND id = ?3
           AND (human_experience_status <> 'pending' OR human_experience_integration_id IS NOT NULL)",
    )
    .bind(now)
    .bind(repo_key)
    .bind(milestone_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn load_graph_in(
    tx: &mut Tx<'_>,
    repo_key: &str,
    milestone_id: &str,
) -> Result<Option<MilestoneGraph>> {
    let milestone: Option<MilestoneRecord> =
        sqlx::query_as("SELECT * FROM local_milestones WHERE repo_key = ?1 AND id = ?2")
            .bind(repo_key)
            .bind(milestone_id)
            .fetch_optional(&mut **tx)
            .await?;

    let Some(milestone) = milestone else {
        return Ok(None);
    };

    let tasks: Vec<MilestoneTaskRecord> = sqlx::query_as(
        "SELECT * FROM local_milestone_tasks
         WHERE repo_key = ?1 AND milestone_id = ?2
         ORDER BY order_index ASC, task_key ASC",
    )
    .bind(repo_key)
    .bind(milestone_id)
    .fetch_all(&mut **tx)
    .await?;

    let dependencies: Vec<MilestoneDependencyRecord> = sqlx::query_as(
        "SELECT * FROM local_milestone_dependencies
         WHERE repo_key = ?1 AND milestone_id = ?2
         ORDER BY from_task_key ASC, to_task_key ASC",
    )
    .bind(repo_key)
    .bind(milestone_id)
    .fetch_all(&mut **tx)
    .await?;

    let artifacts: Vec<MilestoneArtifactRecord> = sqlx::query_as(
        "SELECT * FROM local_milestone_artifacts
         WHERE repo_key = ?1 AND milestone_id = ?2
         ORDER BY created_at DESC, id DESC",
    )
    .bind(repo_key)
    .bind(milestone_id)
    .fetch_all(&mut **tx)
    .await?;

    let latest_integration: Option<MilestoneIntegrationRecord> = sqlx::query_as(
        "SELECT * FROM local_milestone_integrations
         WHERE repo_key = ?1 AND milestone_id = ?2
         ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(repo_key)
    .bind(milestone_id)
    .fetch_optional(&mut **tx)
    .await?;

    let keys: Vec<String> = tasks.iter().map(|t| t.task_key.clone()).collect();
    let dep_inputs: Vec<MilestoneDependencyInput> = dependencies
        .iter()
        .map(|d| MilestoneDependencyInput {
            from_task_key: d.from_task_key.clone(),
            to_task_key: d.to_task_key.clone(),
            kind: d.kind.clone(),
            required_condition: d.required_condition.clone(),
            repo_key: Some(d.repo_key.clone()),
        })
        .collect();
    let topological_order = validate_dag_and_toposort(repo_key, &keys, &dep_inputs).unwrap_or(keys);
    let summary = compute_milestone_summary(
        &milestone,
        &tasks,
        &dependencies,
        latest_integration.as_ref(),
    );

    Ok(Some(MilestoneGraph {
        milestone,
        tasks,
        dependencies,
        artifacts,
        latest_integration,
        summary,
        topological_order,
    }))
}

impl LocalSnapshotStore {
    /// Creates or updates a milestone draft atomically with CAS revision checks,
    /// full DAG validation, cycle path reporting, and required-task protection.
    ///
    /// # Errors
    /// Returns `OrchestratorConflict` on CAS mismatch, cycles, missing nodes,
    /// cross-project edges, duplicate edges, or forbidden edits after authorization.
    #[allow(clippy::too_many_lines)]
    pub async fn save_milestone_draft(
        &self,
        input: &SaveMilestoneDraftInput,
    ) -> Result<MilestoneGraph> {
        if input.repo_key.trim().is_empty()
            || input.parent_topic.trim().is_empty()
            || input.version_label.trim().is_empty()
            || input.title.trim().is_empty()
        {
            return Err(Error::OrchestratorConflict(
                "invalid_milestone::Repository, parent topic, version label, and title are required."
                    .into(),
            ));
        }
        if !matches!(input.commit_policy.as_str(), "allow_commit" | "no_commit") {
            return Err(Error::OrchestratorConflict(format!(
                "invalid_commit_policy::Unsupported commit policy '{}'.",
                input.commit_policy
            )));
        }
        if input.tasks.is_empty() {
            return Err(Error::OrchestratorConflict(
                "empty_milestone::A milestone must contain at least one task.".into(),
            ));
        }

        let task_keys: Vec<String> = input
            .tasks
            .iter()
            .map(|t| t.task_key.trim().to_owned())
            .collect();
        validate_dag_and_toposort(&input.repo_key, &task_keys, &input.dependencies)?;

        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().to_rfc3339();
        let milestone_id = input
            .id
            .as_deref()
            .filter(|id| !id.trim().is_empty())
            .map_or_else(|| format!("ms-{}", Uuid::new_v4()), ToOwned::to_owned);

        let existing: Option<MilestoneRecord> =
            sqlx::query_as("SELECT * FROM local_milestones WHERE id = ?1")
                .bind(&milestone_id)
                .fetch_optional(&mut *tx)
                .await?;

        let existing_tasks: BTreeMap<String, MilestoneTaskRecord> = if let Some(ref current) =
            existing
        {
            if current.repo_key != input.repo_key {
                return Err(Error::OrchestratorConflict(
                    "cross_project_milestone::Milestone belongs to another repository.".into(),
                ));
            }
            if current.cancelled || current.frozen {
                return Err(Error::OrchestratorConflict(
                    "milestone_immutable::Cancelled or frozen milestones cannot be edited; create a new version."
                        .into(),
                ));
            }
            if current.authorized_revision.is_some() {
                return Err(Error::OrchestratorConflict(
                    "milestone_already_authorized::Authorized milestone graph is locked and cannot be edited in place; clone into a new version draft to replan and re-authorize."
                        .into(),
                ));
            }
            let expected = input.expected_graph_revision.ok_or_else(|| {
                Error::OrchestratorConflict(
                    "cas_conflict::expectedGraphRevision is required when updating a milestone."
                        .into(),
                )
            })?;
            if current.graph_revision != expected {
                return Err(Error::OrchestratorConflict(format!(
                    "cas_conflict::Milestone graph revision mismatch (expected {expected}, actual {}).",
                    current.graph_revision
                )));
            }
            let rows: Vec<MilestoneTaskRecord> = sqlx::query_as(
                "SELECT * FROM local_milestone_tasks WHERE repo_key = ?1 AND milestone_id = ?2",
            )
            .bind(&input.repo_key)
            .bind(&milestone_id)
            .fetch_all(&mut *tx)
            .await?;

            rows.into_iter().map(|r| (r.task_key.clone(), r)).collect()
        } else {
            if let Some(expected) = input.expected_graph_revision
                && expected != 0
            {
                return Err(Error::OrchestratorConflict(format!(
                    "cas_conflict::New milestone requires expectedGraphRevision 0 or null, got {expected}."
                )));
            }
            BTreeMap::new()
        };

        if let Some(ref pred_id) = input.predecessor_milestone_id
            && !pred_id.trim().is_empty()
        {
            let pred_exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM local_milestones WHERE id = ?1 AND repo_key = ?2)",
            )
            .bind(pred_id)
            .bind(&input.repo_key)
            .fetch_one(&mut *tx)
            .await?;
            if !pred_exists {
                return Err(Error::OrchestratorConflict(format!(
                    "invalid_predecessor::Predecessor milestone '{pred_id}' was not found in this project."
                )));
            }
        }

        if let Some(current) = existing {
            let next_rev = current.graph_revision + 1;
            sqlx::query(
                "UPDATE local_milestones
                 SET version_label = ?1,
                     title = ?2,
                     user_outcome = ?3,
                     scope = ?4,
                     exclusions = ?5,
                     predecessor_milestone_id = ?6,
                     key_risks = ?7,
                     delivery_criteria = ?8,
                     base_commit = ?9,
                     commit_policy = ?10,
                     requires_human_experience = ?11,
                     graph_revision = ?12,
                     updated_at = ?13
                 WHERE id = ?14 AND repo_key = ?15 AND graph_revision = ?16",
            )
            .bind(input.version_label.trim())
            .bind(input.title.trim())
            .bind(&input.user_outcome)
            .bind(&input.scope)
            .bind(&input.exclusions)
            .bind(&input.predecessor_milestone_id)
            .bind(&input.key_risks)
            .bind(&input.delivery_criteria)
            .bind(&input.base_commit)
            .bind(&input.commit_policy)
            .bind(input.requires_human_experience)
            .bind(next_rev)
            .bind(&now)
            .bind(&milestone_id)
            .bind(&input.repo_key)
            .bind(current.graph_revision)
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query(
                "INSERT INTO local_milestones (
                    id, repo_key, repository_id, parent_topic, version_label, title,
                    user_outcome, scope, exclusions, predecessor_milestone_id, key_risks,
                    delivery_criteria, base_commit, commit_policy, requires_human_experience,
                    graph_revision, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, 1, ?16, ?16)",
            )
            .bind(&milestone_id)
            .bind(&input.repo_key)
            .bind(&input.repository_id)
            .bind(input.parent_topic.trim())
            .bind(input.version_label.trim())
            .bind(input.title.trim())
            .bind(&input.user_outcome)
            .bind(&input.scope)
            .bind(&input.exclusions)
            .bind(&input.predecessor_milestone_id)
            .bind(&input.key_risks)
            .bind(&input.delivery_criteria)
            .bind(&input.base_commit)
            .bind(&input.commit_policy)
            .bind(input.requires_human_experience)
            .bind(&now)
            .execute(&mut *tx)
            .await?;
        }

        // Replace dependency edges cleanly first (FK references tasks).
        sqlx::query(
            "DELETE FROM local_milestone_dependencies WHERE milestone_id = ?1 AND repo_key = ?2",
        )
        .bind(&milestone_id)
        .bind(&input.repo_key)
        .execute(&mut *tx)
        .await?;

        let incoming_keys: BTreeSet<&str> = input.tasks.iter().map(|t| t.task_key.trim()).collect();
        for old_key in existing_tasks.keys() {
            if !incoming_keys.contains(old_key.as_str()) {
                sqlx::query(
                    "DELETE FROM local_milestone_tasks WHERE milestone_id = ?1 AND repo_key = ?2 AND task_key = ?3",
                )
                .bind(&milestone_id)
                .bind(&input.repo_key)
                .bind(old_key)
                .execute(&mut *tx)
                .await?;
            }
        }

        for (idx, task) in input.tasks.iter().enumerate() {
            let key = task.task_key.trim();
            if task.title.trim().is_empty() || task.goal.trim().is_empty() {
                return Err(Error::OrchestratorConflict(format!(
                    "invalid_task::Task '{key}' requires a non-empty title and goal."
                )));
            }
            let ac_json = serde_json::to_string(&task.acceptance_criteria)?;
            let order_index = if task.order_index > 0 {
                task.order_index
            } else {
                i64::try_from(idx + 1).unwrap_or(i64::MAX)
            };
            if existing_tasks.contains_key(key) {
                sqlx::query(
                    "UPDATE local_milestone_tasks
                     SET title = ?1, goal = ?2, scope = ?3, exclusions = ?4,
                         acceptance_criteria_json = ?5, required = ?6, order_index = ?7,
                         updated_at = ?8
                     WHERE milestone_id = ?9 AND repo_key = ?10 AND task_key = ?11",
                )
                .bind(task.title.trim())
                .bind(task.goal.trim())
                .bind(&task.scope)
                .bind(&task.exclusions)
                .bind(&ac_json)
                .bind(task.required)
                .bind(order_index)
                .bind(&now)
                .bind(&milestone_id)
                .bind(&input.repo_key)
                .bind(key)
                .execute(&mut *tx)
                .await?;
            } else {
                let child_topic = Uuid::new_v4().to_string();
                sqlx::query(
                    "INSERT INTO local_milestone_tasks (
                        milestone_id, task_key, repo_key, child_topic, title, goal,
                        scope, exclusions, acceptance_criteria_json, required, order_index,
                        state, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'draft', ?12)",
                )
                .bind(&milestone_id)
                .bind(key)
                .bind(&input.repo_key)
                .bind(&child_topic)
                .bind(task.title.trim())
                .bind(task.goal.trim())
                .bind(&task.scope)
                .bind(&task.exclusions)
                .bind(&ac_json)
                .bind(task.required)
                .bind(order_index)
                .bind(&now)
                .execute(&mut *tx)
                .await?;
            }
        }

        for dep in &input.dependencies {
            sqlx::query(
                "INSERT INTO local_milestone_dependencies (
                    milestone_id, repo_key, from_task_key, to_task_key, kind, required_condition
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .bind(&milestone_id)
            .bind(&input.repo_key)
            .bind(dep.from_task_key.trim())
            .bind(dep.to_task_key.trim())
            .bind(&dep.kind)
            .bind(&dep.required_condition)
            .execute(&mut *tx)
            .await?;
        }

        let graph = load_graph_in(&mut tx, &input.repo_key, &milestone_id)
            .await?
            .ok_or_else(|| Error::OrchestratorConflict("milestone_missing".into()))?;
        let now_ms = Utc::now().timestamp_millis();
        let root_id = crate::lead_follow_up::resolve_or_register_requirement_root_in(
            &mut tx,
            &input.repo_key,
            None,
            None,
            Some(&graph.milestone.parent_topic),
            Some(&milestone_id),
            None,
            now_ms,
        )
        .await?;
        let summary = json!({
            "milestoneId": graph.milestone.id,
            "versionLabel": graph.milestone.version_label,
            "graphRevision": graph.milestone.graph_revision,
            "status": graph.summary.status,
        })
        .to_string();
        let digest = crate::lead_follow_up::sha256_hex(&format!(
            "ms_draft|{}|{}|{}",
            graph.milestone.id,
            graph.milestone.graph_revision,
            graph.tasks.len()
        ));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key: &input.repo_key,
                repository_id: None,
                object_type: "milestone",
                object_id: &milestone_id,
                revision: graph.milestone.graph_revision,
                trigger_kind: "milestone_draft_saved",
                priority: crate::lead_follow_up::OutboxPriority::Routine,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: Some(&root_id),
                milestone_id: Some(&milestone_id),
                topic: Some(&graph.milestone.parent_topic),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: now_ms,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(graph)
    }

    /// Lists all milestones (with full graphs and computed summaries) for a repository.
    ///
    /// # Errors
    /// Returns a storage error when `SQLite` queries fail.
    pub async fn list_milestones(&self, repo_key: &str) -> Result<Vec<MilestoneGraph>> {
        let mut tx = self.pool.begin().await?;
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM local_milestones WHERE repo_key = ?1 ORDER BY updated_at DESC, id DESC",
        )
        .bind(repo_key)
        .fetch_all(&mut *tx)
        .await?;
        let mut graphs = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(graph) = load_graph_in(&mut tx, repo_key, &id).await? {
                graphs.push(graph);
            }
        }
        tx.commit().await?;
        Ok(graphs)
    }

    /// Loads one milestone graph by repository and ID.
    ///
    /// # Errors
    /// Returns a storage error when `SQLite` queries fail.
    pub async fn get_milestone_graph(
        &self,
        repo_key: &str,
        milestone_id: &str,
    ) -> Result<Option<MilestoneGraph>> {
        let mut tx = self.pool.begin().await?;
        let graph = load_graph_in(&mut tx, repo_key, milestone_id).await?;
        tx.commit().await?;
        Ok(graph)
    }

    /// Explicitly authorizes a specific milestone version (or a subset of its tasks),
    /// locking the task list, autonomy level, policy revision, budget, team collaboration,
    /// commit policy, and baseline snapshot without touching sibling draft versions.
    ///
    /// # Errors
    /// Rejects stale graph revisions, cancelled/frozen milestones, unaccepted predecessor
    /// baselines, invalid autonomy levels, or missing acceptance criteria.
    #[allow(clippy::too_many_lines)]
    pub async fn authorize_milestone(
        &self,
        input: &AuthorizeMilestoneInput,
    ) -> Result<MilestoneGraph> {
        if !matches!(input.level.as_str(), "L1" | "L2" | "L3" | "L4") {
            return Err(Error::OrchestratorConflict(format!(
                "invalid_level::Unsupported autonomy level '{}'.",
                input.level
            )));
        }
        if input.budget <= 0 {
            return Err(Error::OrchestratorConflict(
                "invalid_budget::Milestone authorization budget must be positive.".into(),
            ));
        }

        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let Some(graph) = load_graph_in(&mut tx, &input.repo_key, &input.milestone_id).await?
        else {
            return Err(Error::OrchestratorConflict(
                "milestone_not_found::Milestone does not exist.".into(),
            ));
        };

        if graph.milestone.cancelled || graph.milestone.frozen {
            return Err(Error::OrchestratorConflict(
                "milestone_immutable::Cancelled or frozen milestones cannot be authorized.".into(),
            ));
        }
        if graph.milestone.graph_revision != input.expected_graph_revision {
            return Err(Error::OrchestratorConflict(format!(
                "cas_conflict::Milestone changed before authorization (expected revision {}, actual {}).",
                input.expected_graph_revision, graph.milestone.graph_revision
            )));
        }

        // Non-accepted predecessor versions cannot automatically become the next baseline.
        if let Some(ref pred_id) = graph.milestone.predecessor_milestone_id
            && !pred_id.trim().is_empty()
        {
            let Some(pred) = load_graph_in(&mut tx, &input.repo_key, pred_id).await? else {
                return Err(Error::OrchestratorConflict(format!(
                    "invalid_predecessor::Predecessor milestone '{pred_id}' does not exist."
                )));
            };
            if pred.summary.status != "accepted" {
                return Err(Error::OrchestratorConflict(format!(
                    "predecessor_not_accepted::Predecessor milestone '{}' is '{}'; non-accepted versions cannot automatically become the next baseline.",
                    pred.milestone.version_label, pred.summary.status
                )));
            }
        }

        let policy_rev: i64 = sqlx::query_scalar(
            "SELECT COALESCE((SELECT revision FROM local_pipeline_policy WHERE repo_key = ?1), 0)",
        )
        .bind(&input.repo_key)
        .fetch_one(&mut *tx)
        .await?;
        if policy_rev != input.policy_revision {
            return Err(Error::OrchestratorConflict(format!(
                "policy_changed::Project policy revision changed (expected {}, actual {policy_rev}).",
                input.policy_revision
            )));
        }

        let target_keys: BTreeSet<String> = if let Some(keys) = &input.task_keys {
            let trimmed: BTreeSet<String> = keys
                .iter()
                .map(|k| k.trim().to_owned())
                .filter(|k| !k.is_empty())
                .collect();
            if trimmed.is_empty() {
                return Err(Error::OrchestratorConflict(
                    "empty_task_keys::taskKeys cannot be an empty array; pass null to authorize the entire milestone or provide explicit task keys."
                        .into(),
                ));
            }
            trimmed
        } else {
            graph.tasks.iter().map(|t| t.task_key.clone()).collect()
        };

        let existing_keys: BTreeSet<&str> =
            graph.tasks.iter().map(|t| t.task_key.as_str()).collect();
        for key in &target_keys {
            if !existing_keys.contains(key.as_str()) {
                return Err(Error::OrchestratorConflict(format!(
                    "missing_task::Task '{key}' does not exist in milestone."
                )));
            }
        }

        let commit_policy = input
            .commit_policy
            .as_deref()
            .unwrap_or(&graph.milestone.commit_policy);
        if !matches!(commit_policy, "allow_commit" | "no_commit") {
            return Err(Error::OrchestratorConflict(format!(
                "invalid_commit_policy::Unsupported commit policy '{commit_policy}'."
            )));
        }

        let base_commit = input
            .base_commit
            .as_deref()
            .or(graph.milestone.base_commit.as_deref());

        let snapshot_json = serde_json::to_string(&json!({
            "milestoneId": graph.milestone.id,
            "versionLabel": graph.milestone.version_label,
            "graphRevision": graph.milestone.graph_revision,
            "baseCommit": base_commit,
            "commitPolicy": commit_policy,
            "level": input.level,
            "policyRevision": input.policy_revision,
            "budget": input.budget,
            "authorizedTaskKeys": target_keys,
            "tasks": graph.tasks,
            "dependencies": graph.dependencies,
        }))?;

        let now = Utc::now().to_rfc3339();
        sqlx::query(
            "UPDATE local_milestones
             SET authorized_revision = graph_revision,
                 authorized_at = ?1,
                 authorized_turn_id = ?2,
                 authorized_level = ?3,
                 authorized_policy_revision = ?4,
                 authorized_budget = ?5,
                 authorized_collaboration_json = ?6,
                 authorized_snapshot_json = ?7,
                 base_commit = COALESCE(?8, base_commit),
                 commit_policy = ?9,
                 updated_at = ?1
             WHERE id = ?10 AND repo_key = ?11 AND graph_revision = ?12",
        )
        .bind(&now)
        .bind(&input.authorized_turn_id)
        .bind(&input.level)
        .bind(input.policy_revision)
        .bind(input.budget)
        .bind(&input.collaboration_json)
        .bind(&snapshot_json)
        .bind(base_commit)
        .bind(commit_policy)
        .bind(&input.milestone_id)
        .bind(&input.repo_key)
        .bind(input.expected_graph_revision)
        .execute(&mut *tx)
        .await?;

        // Transition newly authorized tasks from draft -> ready or waiting_dependency.
        let deps_by_target: BTreeSet<&str> = graph
            .dependencies
            .iter()
            .map(|d| d.to_task_key.as_str())
            .collect();
        for key in &target_keys {
            let next_state = if deps_by_target.contains(key.as_str()) {
                "waiting_dependency"
            } else {
                "ready"
            };
            sqlx::query(
                "UPDATE local_milestone_tasks
                 SET state = CASE WHEN state = 'draft' THEN ?1 ELSE state END,
                     updated_at = ?2
                 WHERE milestone_id = ?3 AND repo_key = ?4 AND task_key = ?5",
            )
            .bind(next_state)
            .bind(&now)
            .bind(&input.milestone_id)
            .bind(&input.repo_key)
            .bind(key)
            .execute(&mut *tx)
            .await?;
        }

        let updated = load_graph_in(&mut tx, &input.repo_key, &input.milestone_id)
            .await?
            .ok_or_else(|| Error::OrchestratorConflict("milestone_missing".into()))?;
        let now_ms = Utc::now().timestamp_millis();
        let root_id = crate::lead_follow_up::resolve_or_register_requirement_root_in(
            &mut tx,
            &input.repo_key,
            None,
            None,
            Some(&updated.milestone.parent_topic),
            Some(&updated.milestone.id),
            None,
            now_ms,
        )
        .await?;
        let summary = json!({
            "milestoneId": updated.milestone.id,
            "versionLabel": updated.milestone.version_label,
            "authorizedRevision": updated.milestone.authorized_revision,
            "level": input.level,
            "policyRevision": input.policy_revision,
        })
        .to_string();
        let digest = crate::lead_follow_up::sha256_hex(&format!(
            "ms_auth|{}|{}|{}",
            updated.milestone.id, updated.milestone.graph_revision, input.policy_revision
        ));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key: &input.repo_key,
                repository_id: None,
                object_type: "milestone",
                object_id: &updated.milestone.id,
                revision: updated.milestone.graph_revision,
                trigger_kind: "milestone_authorized",
                priority: crate::lead_follow_up::OutboxPriority::Important,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: Some(&root_id),
                milestone_id: Some(&updated.milestone.id),
                topic: Some(&updated.milestone.parent_topic),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: now_ms,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(updated)
    }

    /// Checks or records per-subtask batch authorization idempotency keyed by
    /// `(repo_key, milestone_id, milestone_revision, task_key)`.
    ///
    /// # Errors
    /// Returns `idempotency_conflict::...` if the key already exists with a different `request_hash`.
    pub async fn lookup_milestone_batch_idempotency(
        &self,
        repo_key: &str,
        milestone_id: &str,
        milestone_revision: i64,
        task_key: &str,
        request_hash: &str,
    ) -> Result<Option<String>> {
        let existing: Option<(String, String)> = sqlx::query_as(
            "SELECT request_hash, response_json FROM local_milestone_batch_idempotency
             WHERE repo_key = ?1 AND milestone_id = ?2 AND milestone_revision = ?3 AND task_key = ?4",
        )
        .bind(repo_key)
        .bind(milestone_id)
        .bind(milestone_revision)
        .bind(task_key)
        .fetch_optional(&self.pool)
        .await?;
        let Some((saved_hash, saved_response)) = existing else {
            return Ok(None);
        };
        if saved_hash != request_hash {
            return Err(Error::OrchestratorConflict(
                "idempotency_conflict::Milestone subtask authorization key already used with different terms."
                    .into(),
            ));
        }
        Ok(Some(saved_response))
    }

    /// Saves a committed batch subtask idempotency receipt.
    ///
    /// # Errors
    /// Returns `idempotency_conflict::...` on conflicting concurrent writes.
    pub async fn record_milestone_batch_idempotency(
        &self,
        repo_key: &str,
        milestone_id: &str,
        milestone_revision: i64,
        task_key: &str,
        request_hash: &str,
        response_json: &str,
    ) -> Result<String> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        if let Some((saved_hash, saved_response)) = sqlx::query_as::<_, (String, String)>(
            "SELECT request_hash, response_json FROM local_milestone_batch_idempotency
             WHERE repo_key = ?1 AND milestone_id = ?2 AND milestone_revision = ?3 AND task_key = ?4",
        )
        .bind(repo_key)
        .bind(milestone_id)
        .bind(milestone_revision)
        .bind(task_key)
        .fetch_optional(&mut *tx)
        .await?
        {
            if saved_hash != request_hash {
                return Err(Error::OrchestratorConflict(
                    "idempotency_conflict::Milestone subtask authorization key already used with different terms."
                        .into(),
                ));
            }
            tx.commit().await?;
            return Ok(saved_response);
        }
        sqlx::query(
            "INSERT INTO local_milestone_batch_idempotency (
                repo_key, milestone_id, milestone_revision, task_key,
                request_hash, response_json, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )
        .bind(repo_key)
        .bind(milestone_id)
        .bind(milestone_revision)
        .bind(task_key)
        .bind(request_hash)
        .bind(response_json)
        .bind(Utc::now().to_rfc3339())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(response_json.to_owned())
    }

    /// Binds a concrete Lead proposal, task ID/revision, and optional pipeline plan to a milestone subtask.
    ///
    /// # Errors
    /// Returns an error if the milestone task does not exist or persistence fails.
    #[allow(clippy::too_many_arguments)]
    pub async fn bind_milestone_task_execution(
        &self,
        repo_key: &str,
        milestone_id: &str,
        task_key: &str,
        task_id: &str,
        task_revision: i64,
        proposal_id: Option<&str>,
        plan_id: Option<&str>,
        plan_version: Option<i64>,
        state: Option<&str>,
    ) -> Result<()> {
        let now = Utc::now().to_rfc3339();
        let now_ms = Utc::now().timestamp_millis();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let affected = sqlx::query(
            "UPDATE local_milestone_tasks
             SET task_id = ?1,
                 task_revision = ?2,
                 proposal_id = COALESCE(?3, proposal_id),
                 plan_id = COALESCE(?4, plan_id),
                 plan_version = COALESCE(?5, plan_version),
                 state = COALESCE(?6, state),
                 updated_at = ?7
             WHERE repo_key = ?8 AND milestone_id = ?9 AND task_key = ?10",
        )
        .bind(task_id)
        .bind(task_revision)
        .bind(proposal_id)
        .bind(plan_id)
        .bind(plan_version)
        .bind(state)
        .bind(&now)
        .bind(repo_key)
        .bind(milestone_id)
        .bind(task_key)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if affected != 1 {
            return Err(Error::OrchestratorConflict(format!(
                "missing_task::Milestone task '{task_key}' was not found."
            )));
        }
        let parent_topic: Option<String> = sqlx::query_scalar(
            "SELECT parent_topic FROM local_milestones WHERE repo_key = ?1 AND id = ?2",
        )
        .bind(repo_key)
        .bind(milestone_id)
        .fetch_optional(&mut *tx)
        .await?;
        let _ = crate::lead_follow_up::resolve_or_register_requirement_root_in(
            &mut tx,
            repo_key,
            Some(task_id),
            plan_id,
            parent_topic.as_deref(),
            Some(milestone_id),
            None,
            now_ms,
        )
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Records a verified handoff artifact for a milestone subtask and updates downstream
    /// dependency readiness. If this required task's artifact changed after an earlier
    /// integration passed, that integration is atomically invalidated.
    ///
    /// # Errors
    /// Returns an error when the task binding does not match or `SQLite` fails.
    #[allow(clippy::too_many_lines)]
    pub async fn record_milestone_task_artifact(
        &self,
        input: &RecordMilestoneArtifactInput,
    ) -> Result<MilestoneArtifactRecord> {
        if input.content_digest.trim().is_empty() || input.base_commit.trim().is_empty() {
            return Err(Error::OrchestratorConflict(
                "invalid_artifact::Artifact base commit and content digest are required.".into(),
            ));
        }

        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().to_rfc3339();
        let now_ms = Utc::now().timestamp_millis();

        let milestone: Option<MilestoneRecord> =
            sqlx::query_as("SELECT * FROM local_milestones WHERE repo_key = ?1 AND id = ?2")
                .bind(&input.repo_key)
                .bind(&input.milestone_id)
                .fetch_optional(&mut *tx)
                .await?;
        let Some(milestone) = milestone else {
            return Err(Error::OrchestratorConflict("milestone_not_found".into()));
        };
        if milestone.paused
            || milestone.cancelled
            || milestone.frozen
            || milestone.authorized_revision.is_none()
            || milestone.authorized_revision != Some(milestone.graph_revision)
        {
            return Err(Error::OrchestratorConflict(
                "milestone_inactive::Cannot record handoff artifact while milestone is paused, cancelled, frozen, or unauthorized."
                    .into(),
            ));
        }

        let existing: Option<MilestoneTaskRecord> = sqlx::query_as(
            "SELECT * FROM local_milestone_tasks
             WHERE repo_key = ?1 AND milestone_id = ?2 AND task_key = ?3",
        )
        .bind(&input.repo_key)
        .bind(&input.milestone_id)
        .bind(&input.task_key)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(task) = existing else {
            return Err(Error::OrchestratorConflict(
                "missing_task::Milestone task was not found.".into(),
            ));
        };
        if matches!(task.state.as_str(), "draft" | "cancelled" | "frozen") {
            return Err(Error::OrchestratorConflict(format!(
                "task_immutable::Cannot record verified artifact for {} task '{}'.",
                task.state, task.task_key
            )));
        }
        if let Some(ref bound_tid) = task.task_id
            && bound_tid != &input.task_id
        {
            return Err(Error::OrchestratorConflict(
                "task_mismatch::Artifact task ID does not match milestone subtask.".into(),
            ));
        }
        if let Some(bound_rev) = task.task_revision
            && bound_rev != input.task_revision
        {
            return Err(Error::OrchestratorConflict(format!(
                "stale_task_revision::Artifact revision {} does not match current milestone task revision {bound_rev}.",
                input.task_revision
            )));
        }
        if task.plan_id.is_some()
            && (input.plan_id != task.plan_id || input.plan_version != task.plan_version)
        {
            return Err(Error::OrchestratorConflict(
                "stale_plan_binding::Artifact plan binding does not match the current milestone task plan."
                    .into(),
            ));
        }
        if let (Some(pid), Some(pver)) = (&input.plan_id, input.plan_version) {
            let plan_row: Option<(String, bool)> = sqlx::query_as(
                "SELECT task_id, paused FROM local_pipeline_plans
                 WHERE repo_key = ?1 AND plan_id = ?2 AND plan_version = ?3",
            )
            .bind(&input.repo_key)
            .bind(pid)
            .bind(pver)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some((plan_tid, plan_paused)) = plan_row
                && (plan_tid != input.task_id || plan_paused)
            {
                return Err(Error::OrchestratorConflict(
                    "stale_plan_binding::Pipeline plan is paused, invalidated, or bound to another task."
                        .into(),
                ));
            }
        }

        // Verify the exact set of incoming dependencies inside the transaction.
        let incoming_upstreams: Vec<String> = sqlx::query_scalar(
            "SELECT from_task_key FROM local_milestone_dependencies
             WHERE repo_key = ?1 AND milestone_id = ?2 AND to_task_key = ?3",
        )
        .bind(&input.repo_key)
        .bind(&input.milestone_id)
        .bind(&input.task_key)
        .fetch_all(&mut *tx)
        .await?;
        let incoming_set: BTreeSet<&str> = incoming_upstreams.iter().map(String::as_str).collect();
        let expected_set: BTreeSet<&str> = input
            .expected_upstream_digests
            .keys()
            .map(String::as_str)
            .collect();
        if incoming_set != expected_set {
            return Err(Error::OrchestratorConflict(
                "stale_upstream_revision::Expected upstream digest set does not match the current milestone dependency graph."
                    .into(),
            ));
        }
        for (up_key, expected_digest) in &input.expected_upstream_digests {
            let actual: Option<(String, Option<String>)> = sqlx::query_as(
                "SELECT state, verified_artifact_digest FROM local_milestone_tasks
                 WHERE repo_key = ?1 AND milestone_id = ?2 AND task_key = ?3",
            )
            .bind(&input.repo_key)
            .bind(&input.milestone_id)
            .bind(up_key)
            .fetch_optional(&mut *tx)
            .await?;
            let matches = actual.is_some_and(|(st, dig)| {
                st == "verified" && dig.as_deref() == Some(expected_digest.as_str())
            });
            if !matches {
                return Err(Error::OrchestratorConflict(format!(
                    "stale_upstream_revision::Upstream task '{up_key}' changed or invalidated before this result finished."
                )));
            }
        }

        let previous_digest = task.verified_artifact_digest.clone();
        // If this task already had a verified artifact and is replacing it with a new content
        // digest, atomically cascade downstream invalidation BEFORE publishing the new artifact
        // so downstream tasks built on the old digest cannot stay verified or deliver stale output.
        if previous_digest
            .as_deref()
            .is_some_and(|prev| prev != input.content_digest.as_str())
        {
            invalidate_milestone_downstream_in(
                &mut tx,
                &input.repo_key,
                &input.task_id,
                "upstream_artifact_replaced",
                now_ms,
            )
            .await?;
        }
        let artifact_id = format!("msa-{}", Uuid::new_v4());
        let dedup_json = serde_json::to_string(&input.dedup_sources)?;

        // Supersede any prior valid artifact for this task key.
        sqlx::query(
            "UPDATE local_milestone_artifacts
             SET status = 'invalidated', invalidated_at = ?1
             WHERE repo_key = ?2 AND milestone_id = ?3 AND task_key = ?4 AND status = 'valid'",
        )
        .bind(&now)
        .bind(&input.repo_key)
        .bind(&input.milestone_id)
        .bind(&input.task_key)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "INSERT INTO local_milestone_artifacts (
                id, repo_key, milestone_id, task_key, task_id, task_revision,
                plan_id, plan_version, base_commit, commit_oid, source_fingerprint,
                source_worktree_path, content_digest, manifest_json, patch_text,
                dedup_sources_json, status, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, 'valid', ?17)",
        )
        .bind(&artifact_id)
        .bind(&input.repo_key)
        .bind(&input.milestone_id)
        .bind(&input.task_key)
        .bind(&input.task_id)
        .bind(input.task_revision)
        .bind(&input.plan_id)
        .bind(input.plan_version)
        .bind(&input.base_commit)
        .bind(&input.commit_oid)
        .bind(&input.source_fingerprint)
        .bind(&input.source_worktree_path)
        .bind(&input.content_digest)
        .bind(&input.manifest_json)
        .bind(&input.patch_text)
        .bind(&dedup_json)
        .bind(&now)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE local_milestone_tasks
             SET task_id = ?1,
                 task_revision = ?2,
                 plan_id = COALESCE(?3, plan_id),
                 plan_version = COALESCE(?4, plan_version),
                 state = 'verified',
                 verified_artifact_digest = ?5,
                 verified_head_commit = ?6,
                 verified_fingerprint = ?7,
                 verified_at = ?8,
                 invalidated_reason = NULL,
                 updated_at = ?8
             WHERE repo_key = ?9 AND milestone_id = ?10 AND task_key = ?11",
        )
        .bind(&input.task_id)
        .bind(input.task_revision)
        .bind(&input.plan_id)
        .bind(input.plan_version)
        .bind(&input.content_digest)
        .bind(&input.commit_oid)
        .bind(&input.source_fingerprint)
        .bind(&now)
        .bind(&input.repo_key)
        .bind(&input.milestone_id)
        .bind(&input.task_key)
        .execute(&mut *tx)
        .await?;

        // Update outgoing dependency bindings to the newly verified revision & digest.
        sqlx::query(
            "UPDATE local_milestone_dependencies
             SET upstream_task_revision = ?1, upstream_artifact_digest = ?2
             WHERE repo_key = ?3 AND milestone_id = ?4 AND from_task_key = ?5",
        )
        .bind(input.task_revision)
        .bind(&input.content_digest)
        .bind(&input.repo_key)
        .bind(&input.milestone_id)
        .bind(&input.task_key)
        .execute(&mut *tx)
        .await?;

        // If this required artifact changed (or replaced an earlier one), invalidate any prior integration & acceptance.
        if task.required && previous_digest.as_deref() != Some(input.content_digest.as_str()) {
            sqlx::query(
                "UPDATE local_milestone_integrations
                 SET status = 'invalidated',
                     failure_reason = ?1,
                     updated_at = ?2
                 WHERE repo_key = ?3 AND milestone_id = ?4 AND status <> 'invalidated'",
            )
            .bind(format!(
                "Required task '{}' produced a new artifact digest; previous integration candidate is invalidated.",
                task.task_key
            ))
            .bind(&now)
            .bind(&input.repo_key)
            .bind(&input.milestone_id)
            .execute(&mut *tx)
            .await?;

            sqlx::query(
                "UPDATE local_milestones
                 SET human_experience_status = 'pending',
                     human_experience_note = NULL,
                     human_experience_integration_id = NULL,
                     human_experience_build_id = NULL,
                     human_experience_candidate_digest = NULL,
                     human_experience_revision = NULL,
                     updated_at = ?1
                 WHERE repo_key = ?2 AND id = ?3
                   AND (human_experience_status <> 'pending' OR human_experience_integration_id IS NOT NULL)",
            )
            .bind(&now)
            .bind(&input.repo_key)
            .bind(&input.milestone_id)
            .execute(&mut *tx)
            .await?;
        }

        // Recompute readiness ONLY for downstream tasks that have NOT already been planned or
        // materialized on an old upstream baseline (waiting tasks or unbound invalidated tasks).
        // Downstream tasks with an existing `plan_id` or `synthetic_base_commit` remain invalidated
        // so stale plans/submissions cannot auto-resume or deliver after upstream replacement.
        sqlx::query(
            "UPDATE local_milestone_tasks
             SET state = 'ready', invalidated_reason = NULL, updated_at = ?1
             WHERE repo_key = ?2 AND milestone_id = ?3
               AND (
                   state = 'waiting_dependency'
                   OR (state = 'invalidated' AND plan_id IS NULL AND synthetic_base_commit IS NULL)
               )
               AND NOT EXISTS (
                   SELECT 1 FROM local_milestone_dependencies d
                   JOIN local_milestone_tasks up
                     ON up.milestone_id = d.milestone_id
                    AND up.repo_key = d.repo_key
                    AND up.task_key = d.from_task_key
                   WHERE d.milestone_id = local_milestone_tasks.milestone_id
                     AND d.repo_key = local_milestone_tasks.repo_key
                     AND d.to_task_key = local_milestone_tasks.task_key
                     AND (up.state <> 'verified' OR up.verified_artifact_digest IS NULL)
               )",
        )
        .bind(&now)
        .bind(&input.repo_key)
        .bind(&input.milestone_id)
        .execute(&mut *tx)
        .await?;

        let artifact: MilestoneArtifactRecord =
            sqlx::query_as("SELECT * FROM local_milestone_artifacts WHERE id = ?1")
                .bind(&artifact_id)
                .fetch_one(&mut *tx)
                .await?;
        if let Some(graph) = load_graph_in(&mut tx, &input.repo_key, &input.milestone_id).await? {
            let root_id = crate::lead_follow_up::resolve_or_register_requirement_root_in(
                &mut tx,
                &input.repo_key,
                Some(&input.task_id),
                input.plan_id.as_deref(),
                Some(&graph.milestone.parent_topic),
                Some(&input.milestone_id),
                None,
                now_ms,
            )
            .await?;
            let all_required_verified = graph.summary.required_total > 0
                && graph.summary.required_completed == graph.summary.required_total;
            let trigger_kind = if all_required_verified {
                "milestone_ready_for_integration"
            } else {
                "milestone_artifact_verified"
            };
            let priority = if all_required_verified {
                crate::lead_follow_up::OutboxPriority::Important
            } else {
                crate::lead_follow_up::OutboxPriority::Routine
            };
            let summary = json!({
                "milestoneId": input.milestone_id,
                "versionLabel": graph.milestone.version_label,
                "taskKey": input.task_key,
                "artifactId": artifact.id,
                "requiredCompleted": graph.summary.required_completed,
                "requiredTotal": graph.summary.required_total,
                "status": graph.summary.status,
            })
            .to_string();
            let digest = crate::lead_follow_up::sha256_hex(&format!(
                "{trigger_kind}|{}|{}|{}",
                input.milestone_id, input.task_key, input.content_digest
            ));
            crate::lead_follow_up::emit_outbox_event_in(
                &mut tx,
                &crate::lead_follow_up::NewLeadOutboxEvent {
                    repo_key: &input.repo_key,
                    repository_id: None,
                    object_type: "milestone",
                    object_id: &input.milestone_id,
                    revision: graph.milestone.graph_revision,
                    trigger_kind,
                    priority,
                    evidence_digest: &digest,
                    scope_json: "{}",
                    summary_json: &summary,
                    root_requirement_id: Some(&root_id),
                    milestone_id: Some(&input.milestone_id),
                    topic: Some(&graph.milestone.parent_topic),
                    task_id: Some(&input.task_id),
                    plan_id: input.plan_id.as_deref(),
                    plan_version: input.plan_version,
                    handled_by_rework: false,
                    occurred_at_ms: now_ms,
                },
            )
            .await?;
        }
        tx.commit().await?;
        Ok(artifact)
    }

    /// Explicitly triggers reverse-dependency invalidation for a milestone task in one write transaction.
    ///
    /// # Errors
    /// Returns a storage error when `SQLite` fails.
    pub async fn invalidate_milestone_task(
        &self,
        repo_key: &str,
        task_id: &str,
        reason: &str,
    ) -> Result<Vec<String>> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now_ms = Utc::now().timestamp_millis();
        let affected =
            invalidate_milestone_downstream_in(&mut tx, repo_key, task_id, reason, now_ms).await?;
        tx.commit().await?;
        Ok(affected)
    }

    /// Pauses or resumes a milestone. Pausing blocks new claims/starts and revokes unstarted claims.
    ///
    /// # Errors
    /// Rejects resuming a cancelled or frozen milestone.
    #[allow(clippy::too_many_lines)]
    pub async fn set_milestone_paused(
        &self,
        repo_key: &str,
        milestone_id: &str,
        pause: bool,
    ) -> Result<MilestoneGraph> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().to_rfc3339();
        let now_ms = Utc::now().timestamp_millis();
        let current: Option<MilestoneRecord> =
            sqlx::query_as("SELECT * FROM local_milestones WHERE repo_key = ?1 AND id = ?2")
                .bind(repo_key)
                .bind(milestone_id)
                .fetch_optional(&mut *tx)
                .await?;
        let Some(current) = current else {
            return Err(Error::OrchestratorConflict("milestone_not_found".into()));
        };
        if !pause && (current.cancelled || current.frozen) {
            return Err(Error::OrchestratorConflict(
                "milestone_immutable::Cancelled or frozen milestones cannot be resumed.".into(),
            ));
        }
        sqlx::query(
            "UPDATE local_milestones SET paused = ?1, updated_at = ?2 WHERE repo_key = ?3 AND id = ?4",
        )
        .bind(pause)
        .bind(&now)
        .bind(repo_key)
        .bind(milestone_id)
        .execute(&mut *tx)
        .await?;

        if pause {
            sqlx::query(
                "UPDATE local_pipeline_plans SET paused = 1
                 WHERE repo_key = ?1 AND task_id IN (
                     SELECT task_id FROM local_milestone_tasks
                     WHERE repo_key = ?1 AND milestone_id = ?2 AND task_id IS NOT NULL
                 )",
            )
            .bind(repo_key)
            .bind(milestone_id)
            .execute(&mut *tx)
            .await?;

            sqlx::query(
                "UPDATE local_pipeline_runs
                 SET state = 'queued', lease_token = NULL, lease_until_ms = NULL, updated_at_ms = ?1
                 WHERE state = 'claimed'
                   AND (plan_id, plan_version) IN (
                       SELECT p.plan_id, p.plan_version
                       FROM local_pipeline_plans p
                       JOIN local_milestone_tasks t ON t.repo_key = p.repo_key AND t.task_id = p.task_id
                       WHERE t.repo_key = ?2 AND t.milestone_id = ?3
                   )",
            )
            .bind(now_ms)
            .bind(repo_key)
            .bind(milestone_id)
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query(
                "UPDATE local_pipeline_plans SET paused = 0
                 WHERE repo_key = ?1 AND task_id IN (
                     SELECT task_id FROM local_milestone_tasks
                     WHERE repo_key = ?1 AND milestone_id = ?2
                       AND task_id IS NOT NULL
                       AND state NOT IN ('cancelled', 'frozen')
                 )
                 AND NOT EXISTS (
                     SELECT 1 FROM local_pipeline_events e
                     WHERE e.plan_id = local_pipeline_plans.plan_id
                       AND e.plan_version = local_pipeline_plans.plan_version
                       AND e.kind = 'task_cancelled'
                 )",
            )
            .bind(repo_key)
            .bind(milestone_id)
            .execute(&mut *tx)
            .await?;
        }

        let graph = load_graph_in(&mut tx, repo_key, milestone_id)
            .await?
            .ok_or_else(|| Error::OrchestratorConflict("milestone_missing".into()))?;
        let tk = if pause {
            "milestone_paused"
        } else {
            "milestone_resumed"
        };
        let summary = json!({
            "milestoneId": milestone_id,
            "versionLabel": graph.milestone.version_label,
            "paused": pause,
        })
        .to_string();
        let digest = crate::lead_follow_up::sha256_hex(&format!("{tk}|{milestone_id}|{now_ms}"));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key,
                repository_id: None,
                object_type: "milestone",
                object_id: milestone_id,
                revision: graph.milestone.graph_revision,
                trigger_kind: tk,
                priority: crate::lead_follow_up::OutboxPriority::Important,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: None,
                milestone_id: Some(milestone_id),
                topic: Some(&graph.milestone.parent_topic),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: now_ms,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(graph)
    }

    /// Cancels a milestone and propagates cancellation to all unfinished subtasks while
    /// preserving completed (`verified`) tasks, their artifacts, worktrees, and evidence.
    ///
    /// # Errors
    /// Returns an error if the milestone does not exist or `SQLite` fails.
    #[allow(clippy::too_many_lines)]
    pub async fn cancel_milestone(
        &self,
        repo_key: &str,
        milestone_id: &str,
    ) -> Result<MilestoneGraph> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().to_rfc3339();
        let now_ms = Utc::now().timestamp_millis();

        let updated = sqlx::query(
            "UPDATE local_milestones SET cancelled = 1, paused = 1, updated_at = ?1
             WHERE repo_key = ?2 AND id = ?3",
        )
        .bind(&now)
        .bind(repo_key)
        .bind(milestone_id)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            return Err(Error::OrchestratorConflict("milestone_not_found".into()));
        }

        // Cancel unfinished tasks only; keep verified tasks and their evidence intact.
        let unfinished_task_ids: Vec<String> = sqlx::query_scalar(
            "SELECT task_id FROM local_milestone_tasks
             WHERE repo_key = ?1 AND milestone_id = ?2
               AND state NOT IN ('verified', 'cancelled')
               AND task_id IS NOT NULL",
        )
        .bind(repo_key)
        .bind(milestone_id)
        .fetch_all(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE local_milestone_tasks
             SET state = 'cancelled', updated_at = ?1
             WHERE repo_key = ?2 AND milestone_id = ?3 AND state NOT IN ('verified', 'cancelled')",
        )
        .bind(&now)
        .bind(repo_key)
        .bind(milestone_id)
        .execute(&mut *tx)
        .await?;

        for tid in unfinished_task_ids {
            sqlx::query(
                "UPDATE local_pipeline_plans SET paused = 1 WHERE repo_key = ?1 AND task_id = ?2",
            )
            .bind(repo_key)
            .bind(&tid)
            .execute(&mut *tx)
            .await?;

            let stopped: Vec<(String, String, i64, String)> = sqlx::query_as(
                "UPDATE local_pipeline_runs
                 SET state = CASE WHEN state = 'running' THEN state ELSE 'cancelled' END,
                     cancel_requested = 1,
                     lease_token = CASE WHEN state = 'running' THEN lease_token ELSE NULL END,
                     lease_until_ms = CASE WHEN state = 'running' THEN lease_until_ms ELSE NULL END,
                     updated_at_ms = ?1
                 WHERE state IN ('awaiting_approval', 'queued', 'claimed', 'running')
                   AND (plan_id, plan_version) IN (
                       SELECT plan_id, plan_version FROM local_pipeline_plans
                       WHERE repo_key = ?2 AND task_id = ?3
                   )
                 RETURNING id, plan_id, plan_version, state",
            )
            .bind(now_ms)
            .bind(repo_key)
            .bind(&tid)
            .fetch_all(&mut *tx)
            .await?;

            for (run_id, plan_id, plan_version, state) in stopped {
                let kind = if state == "running" {
                    "cancel_requested"
                } else {
                    "cancelled"
                };
                sqlx::query(
                    "INSERT INTO local_pipeline_events (plan_id, plan_version, run_id, kind, detail, at_ms)
                     VALUES (?, ?, ?, ?, 'milestone_cancelled', ?)",
                )
                .bind(&plan_id)
                .bind(plan_version)
                .bind(&run_id)
                .bind(kind)
                .bind(now_ms)
                .execute(&mut *tx)
                .await?;
            }

            sqlx::query(
                "UPDATE local_lead_requests SET state = 'frozen'
                 WHERE repo = ?1 AND task_id = ?2 AND state <> 'replaced'",
            )
            .bind(repo_key)
            .bind(&tid)
            .execute(&mut *tx)
            .await?;
        }

        let graph = load_graph_in(&mut tx, repo_key, milestone_id)
            .await?
            .ok_or_else(|| Error::OrchestratorConflict("milestone_missing".into()))?;
        let summary = json!({
            "milestoneId": milestone_id,
            "versionLabel": graph.milestone.version_label,
            "cancelled": true,
        })
        .to_string();
        let digest =
            crate::lead_follow_up::sha256_hex(&format!("ms_cancel|{milestone_id}|{now_ms}"));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key,
                repository_id: None,
                object_type: "milestone",
                object_id: milestone_id,
                revision: graph.milestone.graph_revision,
                trigger_kind: "milestone_cancelled",
                priority: crate::lead_follow_up::OutboxPriority::Critical,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: None,
                milestone_id: Some(milestone_id),
                topic: Some(&graph.milestone.parent_topic),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: now_ms,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(graph)
    }

    /// Freezes a milestone and revokes unstarted claims for all its subtasks.
    ///
    /// # Errors
    /// Returns an error if the milestone does not exist or `SQLite` fails.
    #[allow(clippy::too_many_lines)]
    pub async fn freeze_milestone(
        &self,
        repo_key: &str,
        milestone_id: &str,
    ) -> Result<MilestoneGraph> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().to_rfc3339();
        let now_ms = Utc::now().timestamp_millis();

        let updated = sqlx::query(
            "UPDATE local_milestones SET frozen = 1, paused = 1, updated_at = ?1
             WHERE repo_key = ?2 AND id = ?3",
        )
        .bind(&now)
        .bind(repo_key)
        .bind(milestone_id)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            return Err(Error::OrchestratorConflict("milestone_not_found".into()));
        }

        sqlx::query(
            "UPDATE local_milestone_tasks
             SET state = CASE WHEN state IN ('verified', 'cancelled') THEN state ELSE 'frozen' END,
                 updated_at = ?1
             WHERE repo_key = ?2 AND milestone_id = ?3",
        )
        .bind(&now)
        .bind(repo_key)
        .bind(milestone_id)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE local_pipeline_plans SET paused = 1
             WHERE repo_key = ?1 AND task_id IN (
                 SELECT task_id FROM local_milestone_tasks
                 WHERE repo_key = ?1 AND milestone_id = ?2 AND task_id IS NOT NULL
             )",
        )
        .bind(repo_key)
        .bind(milestone_id)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE local_pipeline_runs
             SET state = 'queued', lease_token = NULL, lease_until_ms = NULL, updated_at_ms = ?1
             WHERE state = 'claimed'
               AND (plan_id, plan_version) IN (
                   SELECT p.plan_id, p.plan_version
                   FROM local_pipeline_plans p
                   JOIN local_milestone_tasks t ON t.repo_key = p.repo_key AND t.task_id = p.task_id
                   WHERE t.repo_key = ?2 AND t.milestone_id = ?3
               )",
        )
        .bind(now_ms)
        .bind(repo_key)
        .bind(milestone_id)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE local_lead_requests SET state = 'frozen'
             WHERE repo = ?1 AND state <> 'replaced'
               AND task_id IN (
                   SELECT task_id FROM local_milestone_tasks
                   WHERE repo_key = ?1 AND milestone_id = ?2 AND task_id IS NOT NULL
               )",
        )
        .bind(repo_key)
        .bind(milestone_id)
        .execute(&mut *tx)
        .await?;

        let graph = load_graph_in(&mut tx, repo_key, milestone_id)
            .await?
            .ok_or_else(|| Error::OrchestratorConflict("milestone_missing".into()))?;
        let summary = json!({
            "milestoneId": milestone_id,
            "versionLabel": graph.milestone.version_label,
            "frozen": true,
        })
        .to_string();
        let digest =
            crate::lead_follow_up::sha256_hex(&format!("ms_freeze|{milestone_id}|{now_ms}"));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key,
                repository_id: None,
                object_type: "milestone",
                object_id: milestone_id,
                revision: graph.milestone.graph_revision,
                trigger_kind: "milestone_frozen",
                priority: crate::lead_follow_up::OutboxPriority::Critical,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: None,
                milestone_id: Some(milestone_id),
                topic: Some(&graph.milestone.parent_topic),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: now_ms,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(graph)
    }

    /// Removes or tombstones an optional task from a milestone if no other task depends on it.
    ///
    /// - Deleting a required task or a task with downstream dependents is strictly rejected.
    /// - If the optional task was already bound to a `task_id` (authorized), its row is kept as
    ///   a `cancelled` tombstone while all `local_lead_requests`, `local_lead_permits`,
    ///   `local_pipeline_plans`, `local_pipeline_runs`, and artifacts are atomically drained so
    ///   it can NEVER escape `NOT EXISTS` into standalone execution.
    ///
    /// # Errors
    /// Rejects deleting required tasks, tasks with downstream dependents, or edits on cancelled/frozen milestones.
    #[allow(clippy::too_many_lines)]
    pub async fn delete_optional_milestone_task(
        &self,
        repo_key: &str,
        milestone_id: &str,
        task_key: &str,
        expected_graph_revision: i64,
    ) -> Result<MilestoneGraph> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().to_rfc3339();
        let now_ms = Utc::now().timestamp_millis();
        let current: Option<MilestoneRecord> =
            sqlx::query_as("SELECT * FROM local_milestones WHERE repo_key = ?1 AND id = ?2")
                .bind(repo_key)
                .bind(milestone_id)
                .fetch_optional(&mut *tx)
                .await?;
        let Some(current) = current else {
            return Err(Error::OrchestratorConflict("milestone_not_found".into()));
        };
        if current.cancelled || current.frozen {
            return Err(Error::OrchestratorConflict(
                "milestone_immutable::Cancelled or frozen milestones cannot remove tasks.".into(),
            ));
        }
        if current.graph_revision != expected_graph_revision {
            return Err(Error::OrchestratorConflict(format!(
                "cas_conflict::Expected graph revision {expected_graph_revision}, actual {}.",
                current.graph_revision
            )));
        }
        let task: Option<MilestoneTaskRecord> = sqlx::query_as(
            "SELECT * FROM local_milestone_tasks WHERE repo_key = ?1 AND milestone_id = ?2 AND task_key = ?3",
        )
        .bind(repo_key)
        .bind(milestone_id)
        .bind(task_key)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(task) = task else {
            return Err(Error::OrchestratorConflict("missing_task".into()));
        };
        if task.required {
            return Err(Error::OrchestratorConflict(format!(
                "required_task_protected::Task '{task_key}' is required and cannot be deleted."
            )));
        }
        let has_dependents: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM local_milestone_dependencies
             WHERE repo_key = ?1 AND milestone_id = ?2 AND from_task_key = ?3)",
        )
        .bind(repo_key)
        .bind(milestone_id)
        .bind(task_key)
        .fetch_one(&mut *tx)
        .await?;
        if has_dependents {
            return Err(Error::OrchestratorConflict(format!(
                "dependency_protected::Optional task '{task_key}' still has downstream dependents."
            )));
        }

        if let Some(ref tid) = task.task_id {
            // Drain all execution state and retain a cancelled tombstone in `local_milestone_tasks`
            // so gate SQL (`NOT EXISTS`) permanently blocks this task from escaping as standalone.
            // Note: `local_lead_permits` is a VIEW backed by `local_lead_requests` (state='queued')
            // and `workspace_records` (status='open'); transitioning those source rows revokes the
            // permit atomically without mutating the view directly.
            sqlx::query(
                "UPDATE local_lead_requests SET state = 'replaced'
                 WHERE repo = ?1 AND task_id = ?2 AND state <> 'replaced'",
            )
            .bind(repo_key)
            .bind(tid)
            .execute(&mut *tx)
            .await?;

            sqlx::query(
                "UPDATE workspace_records SET status = 'cancelled', updated_at = ?1
                 WHERE entity_type = 'agent_task' AND scope_key = ?2 AND record_key = ?3
                   AND workspace_id = 'personal' AND deleted_at IS NULL",
            )
            .bind(&now)
            .bind(repo_key)
            .bind(tid)
            .execute(&mut *tx)
            .await?;

            sqlx::query(
                "UPDATE local_pipeline_plans SET paused = 1 WHERE repo_key = ?1 AND task_id = ?2",
            )
            .bind(repo_key)
            .bind(tid)
            .execute(&mut *tx)
            .await?;

            let stopped: Vec<(String, String, i64, String)> = sqlx::query_as(
                "UPDATE local_pipeline_runs
                 SET state = CASE WHEN state = 'running' THEN state ELSE 'cancelled' END,
                     cancel_requested = 1,
                     lease_token = CASE WHEN state = 'running' THEN lease_token ELSE NULL END,
                     lease_until_ms = CASE WHEN state = 'running' THEN lease_until_ms ELSE NULL END,
                     updated_at_ms = ?1
                 WHERE state IN ('awaiting_approval', 'queued', 'claimed', 'running', 'interrupted')
                   AND (plan_id, plan_version) IN (
                       SELECT plan_id, plan_version FROM local_pipeline_plans
                       WHERE repo_key = ?2 AND task_id = ?3
                   )
                 RETURNING id, plan_id, plan_version, state",
            )
            .bind(now_ms)
            .bind(repo_key)
            .bind(tid)
            .fetch_all(&mut *tx)
            .await?;

            for (run_id, plan_id, plan_version, state) in stopped {
                let kind = if state == "running" {
                    "cancel_requested"
                } else {
                    "cancelled"
                };
                sqlx::query(
                    "INSERT INTO local_pipeline_events (plan_id, plan_version, run_id, kind, detail, at_ms)
                     VALUES (?, ?, ?, ?, 'optional_task_removed', ?)",
                )
                .bind(&plan_id)
                .bind(plan_version)
                .bind(&run_id)
                .bind(kind)
                .bind(now_ms)
                .execute(&mut *tx)
                .await?;
            }

            sqlx::query(
                "UPDATE local_milestone_artifacts
                 SET status = 'invalidated', invalidated_at = ?1
                 WHERE repo_key = ?2 AND milestone_id = ?3 AND task_key = ?4 AND status = 'valid'",
            )
            .bind(&now)
            .bind(repo_key)
            .bind(milestone_id)
            .bind(task_key)
            .execute(&mut *tx)
            .await?;

            sqlx::query(
                "UPDATE local_milestone_tasks
                 SET state = 'cancelled',
                     verified_artifact_digest = NULL,
                     verified_head_commit = NULL,
                     verified_fingerprint = NULL,
                     verified_at = NULL,
                     invalidated_reason = 'optional_task_removed',
                     updated_at = ?1
                 WHERE repo_key = ?2 AND milestone_id = ?3 AND task_key = ?4",
            )
            .bind(&now)
            .bind(repo_key)
            .bind(milestone_id)
            .bind(task_key)
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query(
                "DELETE FROM local_milestone_tasks WHERE repo_key = ?1 AND milestone_id = ?2 AND task_key = ?3",
            )
            .bind(repo_key)
            .bind(milestone_id)
            .bind(task_key)
            .execute(&mut *tx)
            .await?;
        }

        if current.authorized_revision.is_none() {
            sqlx::query(
                "UPDATE local_milestones SET graph_revision = graph_revision + 1, updated_at = ?1
                 WHERE repo_key = ?2 AND id = ?3",
            )
            .bind(&now)
            .bind(repo_key)
            .bind(milestone_id)
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query(
                "UPDATE local_milestones SET updated_at = ?1 WHERE repo_key = ?2 AND id = ?3",
            )
            .bind(&now)
            .bind(repo_key)
            .bind(milestone_id)
            .execute(&mut *tx)
            .await?;
        }

        let graph = load_graph_in(&mut tx, repo_key, milestone_id)
            .await?
            .ok_or_else(|| Error::OrchestratorConflict("milestone_missing".into()))?;
        tx.commit().await?;
        Ok(graph)
    }

    /// Persists an isolated integration candidate result bound to `(candidate_digest, build_id)`
    /// and revokes any prior human experience acceptance so the new candidate defaults to awaiting
    /// experience.
    ///
    /// # Errors
    /// Returns an error if the milestone does not exist, is immutable, has a different authorized
    /// revision (late/stale write), or `SQLite` fails.
    #[allow(clippy::too_many_lines)]
    pub async fn save_milestone_integration(
        &self,
        input: &SaveMilestoneIntegrationInput,
    ) -> Result<MilestoneIntegrationRecord> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().to_rfc3339();
        let milestone: Option<MilestoneRecord> =
            sqlx::query_as("SELECT * FROM local_milestones WHERE repo_key = ?1 AND id = ?2")
                .bind(&input.repo_key)
                .bind(&input.milestone_id)
                .fetch_optional(&mut *tx)
                .await?;
        let Some(milestone) = milestone else {
            return Err(Error::OrchestratorConflict("milestone_not_found".into()));
        };
        if milestone.cancelled || milestone.frozen {
            return Err(Error::OrchestratorConflict(
                "milestone_immutable::Cancelled or frozen milestones cannot accept new integration results."
                    .into(),
            ));
        }
        if milestone.authorized_revision != Some(input.milestone_revision) {
            return Err(Error::OrchestratorConflict(
                "integration_stale::Integration result revision does not match current authorized milestone revision."
                    .into(),
            ));
        }

        let included_json = serde_json::to_string(&input.included_artifact_ids)?;
        let dedup_json = serde_json::to_string(&input.dedup_order)?;
        let conflicts_json = serde_json::to_string(&input.conflict_paths)?;

        sqlx::query(
            "INSERT INTO local_milestone_integrations (
                id, repo_key, milestone_id, milestone_revision, candidate_digest, build_id,
                base_commit, synthetic_commit_oid, worktree_path, worktree_identity,
                included_artifact_ids_json, dedup_order_json, conflict_paths_json,
                test_status, test_exit_code, test_summary, status, failure_reason,
                created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?19)
             ON CONFLICT(id) DO UPDATE SET
                synthetic_commit_oid = excluded.synthetic_commit_oid,
                worktree_path = excluded.worktree_path,
                worktree_identity = excluded.worktree_identity,
                conflict_paths_json = excluded.conflict_paths_json,
                test_status = excluded.test_status,
                test_exit_code = excluded.test_exit_code,
                test_summary = excluded.test_summary,
                status = excluded.status,
                failure_reason = excluded.failure_reason,
                updated_at = excluded.updated_at",
        )
        .bind(&input.id)
        .bind(&input.repo_key)
        .bind(&input.milestone_id)
        .bind(input.milestone_revision)
        .bind(&input.candidate_digest)
        .bind(&input.build_id)
        .bind(&input.base_commit)
        .bind(&input.synthetic_commit_oid)
        .bind(&input.worktree_path)
        .bind(&input.worktree_identity)
        .bind(&included_json)
        .bind(&dedup_json)
        .bind(&conflicts_json)
        .bind(&input.test_status)
        .bind(input.test_exit_code)
        .bind(&input.test_summary)
        .bind(&input.status)
        .bind(&input.failure_reason)
        .bind(&now)
        .execute(&mut *tx)
        .await?;

        // Switching to a new integration candidate MUST revoke any prior human acceptance so
        // acceptance is strictly per-candidate and never carries over across builds.
        clear_milestone_human_experience_in(&mut tx, &input.repo_key, &input.milestone_id, &now)
            .await?;

        let row: MilestoneIntegrationRecord =
            sqlx::query_as("SELECT * FROM local_milestone_integrations WHERE id = ?1")
                .bind(&input.id)
                .fetch_one(&mut *tx)
                .await?;
        let now_ms = Utc::now().timestamp_millis();
        let is_failed = matches!(row.status.as_str(), "failed" | "conflict")
            || row.test_status == "failed"
            || !input.conflict_paths.is_empty();
        let trigger_kind = if is_failed {
            "milestone_integration_failed"
        } else {
            "milestone_integration_saved"
        };
        let priority = if is_failed {
            crate::lead_follow_up::OutboxPriority::Critical
        } else {
            crate::lead_follow_up::OutboxPriority::Important
        };
        let summary = json!({
            "integrationId": row.id,
            "milestoneId": row.milestone_id,
            "buildId": row.build_id,
            "status": row.status,
            "testStatus": row.test_status,
            "conflictPaths": input.conflict_paths,
            "failureReason": row.failure_reason,
        })
        .to_string();
        let digest = crate::lead_follow_up::sha256_hex(&format!(
            "{trigger_kind}|{}|{}|{}|{}",
            row.id, row.candidate_digest, row.status, row.test_status
        ));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key: &input.repo_key,
                repository_id: None,
                object_type: "integration",
                object_id: &row.id,
                revision: row.milestone_revision,
                trigger_kind,
                priority,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: None,
                milestone_id: Some(&row.milestone_id),
                topic: Some(&milestone.parent_topic),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: now_ms,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(row)
    }

    /// Records the independent final review verdict strictly bound to the exact
    /// `(integration_id, candidate_digest, build_id)` and verifies that all required
    /// tasks still match the included artifact IDs and tests passed.
    ///
    /// Client self-reported success without a valid backend integration record and
    /// matching candidate digest is strictly rejected.
    ///
    /// # Errors
    /// Rejects mismatched candidate digests, build IDs, invalidated candidates,
    /// failed tests, or modified required artifacts.
    #[allow(clippy::too_many_lines)]
    pub async fn record_milestone_integration_review(
        &self,
        input: &RecordIntegrationReviewInput,
    ) -> Result<MilestoneIntegrationRecord> {
        if !matches!(
            input.review_verdict.as_str(),
            "APPROVE" | "REQUEST_CHANGES" | "REJECT"
        ) {
            return Err(Error::OrchestratorConflict(format!(
                "invalid_verdict::Unsupported integration review verdict '{}'.",
                input.review_verdict
            )));
        }
        if input.review_artifact_id.trim().is_empty() {
            return Err(Error::OrchestratorConflict(
                "missing_review_artifact::Independent final review must reference a persisted review artifact."
                    .into(),
            ));
        }

        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().to_rfc3339();
        let milestone: Option<MilestoneRecord> =
            sqlx::query_as("SELECT * FROM local_milestones WHERE repo_key = ?1 AND id = ?2")
                .bind(&input.repo_key)
                .bind(&input.milestone_id)
                .fetch_optional(&mut *tx)
                .await?;
        let Some(milestone) = milestone else {
            return Err(Error::OrchestratorConflict("milestone_not_found".into()));
        };
        if milestone.paused || milestone.cancelled || milestone.frozen {
            return Err(Error::OrchestratorConflict(
                "milestone_paused::Cannot publish review verdict while milestone is paused, cancelled, or frozen."
                    .into(),
            ));
        }
        let integ: Option<MilestoneIntegrationRecord> = sqlx::query_as(
            "SELECT * FROM local_milestone_integrations
             WHERE id = ?1 AND repo_key = ?2 AND milestone_id = ?3",
        )
        .bind(&input.integration_id)
        .bind(&input.repo_key)
        .bind(&input.milestone_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(integ) = integ else {
            return Err(Error::OrchestratorConflict(
                "integration_not_found::Integration candidate does not exist.".into(),
            ));
        };
        if milestone.authorized_revision != Some(integ.milestone_revision) {
            return Err(Error::OrchestratorConflict(
                "integration_stale::Integration revision does not match current authorized milestone revision."
                    .into(),
            ));
        }
        if integ.status == "invalidated" || integ.status == "needs_integration" {
            return Err(Error::OrchestratorConflict(format!(
                "integration_invalidated::Integration candidate is '{}'; re-run isolated integration first.",
                integ.status
            )));
        }
        if integ.candidate_digest != input.candidate_digest || integ.build_id != input.build_id {
            return Err(Error::OrchestratorConflict(
                "candidate_mismatch::Review verdict is bound to a different candidate digest or build ID."
                    .into(),
            ));
        }
        if integ.test_status != "passed" {
            return Err(Error::OrchestratorConflict(format!(
                "integration_tests_required::Integration tests must pass before independent review can approve (actual: '{}').",
                integ.test_status
            )));
        }

        // Verify that every required task's currently valid artifact is still in included_artifact_ids.
        let included: BTreeSet<String> =
            serde_json::from_str(&integ.included_artifact_ids_json).unwrap_or_default();
        let required_tasks: Vec<MilestoneTaskRecord> = sqlx::query_as(
            "SELECT * FROM local_milestone_tasks
             WHERE repo_key = ?1 AND milestone_id = ?2 AND required = 1",
        )
        .bind(&input.repo_key)
        .bind(&input.milestone_id)
        .fetch_all(&mut *tx)
        .await?;
        for req in &required_tasks {
            let valid_id: Option<String> = sqlx::query_scalar(
                "SELECT id FROM local_milestone_artifacts
                 WHERE repo_key = ?1 AND milestone_id = ?2 AND task_key = ?3
                   AND status = 'valid' AND content_digest = ?4
                 ORDER BY created_at DESC LIMIT 1",
            )
            .bind(&input.repo_key)
            .bind(&input.milestone_id)
            .bind(&req.task_key)
            .bind(&req.verified_artifact_digest)
            .fetch_optional(&mut *tx)
            .await?;
            let still_matches = req.state == "verified"
                && valid_id.as_deref().is_some_and(|id| included.contains(id));
            if !still_matches {
                sqlx::query(
                    "UPDATE local_milestone_integrations
                     SET status = 'invalidated',
                         failure_reason = 'Required task artifact changed after candidate build.',
                         updated_at = ?1
                     WHERE id = ?2",
                )
                .bind(&now)
                .bind(&integ.id)
                .execute(&mut *tx)
                .await?;
                tx.commit().await?;
                return Err(Error::OrchestratorConflict(format!(
                    "candidate_stale::Required task '{}' changed after integration candidate was built.",
                    req.task_key
                )));
            }
        }

        let (review_status, next_status, failure_reason) =
            if input.review_verdict == "APPROVE" && integ.test_status == "passed" {
                ("passed", "passed", None)
            } else {
                (
                    "changes_requested",
                    "failed",
                    Some(format!(
                        "Independent final review returned {}: {}",
                        input.review_verdict, input.review_summary
                    )),
                )
            };

        sqlx::query(
            "UPDATE local_milestone_integrations
             SET review_status = ?1,
                 review_verdict = ?2,
                 review_artifact_id = ?3,
                 review_summary = ?4,
                 status = ?5,
                 failure_reason = COALESCE(?6, failure_reason),
                 updated_at = ?7
             WHERE id = ?8",
        )
        .bind(review_status)
        .bind(&input.review_verdict)
        .bind(&input.review_artifact_id)
        .bind(&input.review_summary)
        .bind(next_status)
        .bind(&failure_reason)
        .bind(&now)
        .bind(&integ.id)
        .execute(&mut *tx)
        .await?;

        let updated: MilestoneIntegrationRecord =
            sqlx::query_as("SELECT * FROM local_milestone_integrations WHERE id = ?1")
                .bind(&integ.id)
                .fetch_one(&mut *tx)
                .await?;
        let now_ms = Utc::now().timestamp_millis();
        let approved_review = updated.status == "passed" && updated.review_status == "passed";
        let trigger_kind = if approved_review {
            "milestone_integration_passed"
        } else {
            "milestone_review_changes_requested"
        };
        let summary = json!({
            "integrationId": updated.id,
            "milestoneId": updated.milestone_id,
            "versionLabel": milestone.version_label,
            "buildId": updated.build_id,
            "reviewVerdict": updated.review_verdict,
            "status": updated.status,
        })
        .to_string();
        let digest = crate::lead_follow_up::sha256_hex(&format!(
            "{trigger_kind}|{}|{}|{}",
            updated.id, updated.candidate_digest, input.review_verdict
        ));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key: &input.repo_key,
                repository_id: None,
                object_type: "integration",
                object_id: &updated.id,
                revision: updated.milestone_revision,
                trigger_kind,
                priority: crate::lead_follow_up::OutboxPriority::Critical,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: None,
                milestone_id: Some(&updated.milestone_id),
                topic: Some(&milestone.parent_topic),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: now_ms,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(updated)
    }

    /// Records the user's human experience outcome strictly bound to the exact
    /// `(integration_id, build_id, candidate_digest, milestone_revision)` of the latest candidate.
    ///
    /// Prevents stale UI tabs from accidentally accepting a newer candidate build and enforces
    /// concrete verification evidence before transitioning to `accepted`.
    ///
    /// # Errors
    /// Rejects candidate/revision mismatches, missing verification evidence, immutable milestones,
    /// or candidates that have not passed isolated integration tests and independent final review.
    #[allow(clippy::too_many_lines)]
    pub async fn record_milestone_human_experience(
        &self,
        input: &RecordHumanExperienceInput,
    ) -> Result<MilestoneGraph> {
        if !matches!(
            input.status.as_str(),
            "pending" | "accepted" | "changes_requested"
        ) {
            return Err(Error::OrchestratorConflict(format!(
                "invalid_experience_status::Unsupported status '{}'.",
                input.status
            )));
        }
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let Some(graph) = load_graph_in(&mut tx, &input.repo_key, &input.milestone_id).await?
        else {
            return Err(Error::OrchestratorConflict("milestone_not_found".into()));
        };
        if graph.milestone.authorized_revision != Some(input.expected_milestone_revision) {
            return Err(Error::OrchestratorConflict(
                "candidate_mismatch::Milestone authorized revision changed; refresh and verify the latest candidate."
                    .into(),
            ));
        }
        let Some(ref integ) = graph.latest_integration else {
            return Err(Error::OrchestratorConflict(
                "integration_required::No isolated integration candidate exists for this milestone."
                    .into(),
            ));
        };
        if integ.id != input.expected_integration_id
            || integ.build_id != input.expected_build_id
            || integ.candidate_digest != input.expected_candidate_digest
            || integ.milestone_revision != input.expected_milestone_revision
        {
            return Err(Error::OrchestratorConflict(
                "candidate_mismatch::Human experience decision is bound to a stale or different integration candidate; refresh and verify the latest build."
                    .into(),
            ));
        }

        let (bound_integ_id, bound_build_id, bound_digest, bound_rev) = if input.status
            == "accepted"
        {
            if graph.milestone.paused || graph.milestone.cancelled || graph.milestone.frozen {
                return Err(Error::OrchestratorConflict(
                    "milestone_paused::Paused, cancelled, or frozen milestones cannot be accepted."
                        .into(),
                ));
            }
            let evidence = input.note.as_deref().map(str::trim).unwrap_or_default();
            if evidence.chars().count() < 8 {
                return Err(Error::OrchestratorConflict(
                        "human_evidence_required::Record concrete human experience verification evidence (at least 8 characters) before accepting this milestone."
                            .into(),
                    ));
            }
            let passed = integ.status == "passed"
                && integ.test_status == "passed"
                && integ.review_status == "passed"
                && graph.summary.required_total > 0
                && graph.summary.required_completed == graph.summary.required_total;
            if !passed {
                return Err(Error::OrchestratorConflict(
                        "integration_required::Milestone cannot be accepted before all required tasks pass isolated integration tests and independent review."
                            .into(),
                    ));
            }
            (
                Some(integ.id.clone()),
                Some(integ.build_id.clone()),
                Some(integ.candidate_digest.clone()),
                Some(input.expected_milestone_revision),
            )
        } else {
            (None, None, None, None)
        };

        sqlx::query(
            "UPDATE local_milestones
             SET human_experience_status = ?1,
                 human_experience_note = ?2,
                 human_experience_integration_id = ?3,
                 human_experience_build_id = ?4,
                 human_experience_candidate_digest = ?5,
                 human_experience_revision = ?6,
                 updated_at = ?7
             WHERE repo_key = ?8 AND id = ?9",
        )
        .bind(&input.status)
        .bind(&input.note)
        .bind(&bound_integ_id)
        .bind(&bound_build_id)
        .bind(&bound_digest)
        .bind(bound_rev)
        .bind(Utc::now().to_rfc3339())
        .bind(&input.repo_key)
        .bind(&input.milestone_id)
        .execute(&mut *tx)
        .await?;
        let updated = load_graph_in(&mut tx, &input.repo_key, &input.milestone_id)
            .await?
            .ok_or_else(|| Error::OrchestratorConflict("milestone_missing".into()))?;
        let now_ms = Utc::now().timestamp_millis();
        let trigger_kind = match input.status.as_str() {
            "accepted" => "milestone_accepted",
            "changes_requested" => "milestone_experience_changes_requested",
            _ => "milestone_experience_updated",
        };
        let priority = if input.status == "pending" {
            crate::lead_follow_up::OutboxPriority::Routine
        } else {
            crate::lead_follow_up::OutboxPriority::Important
        };
        let summary = json!({
            "milestoneId": updated.milestone.id,
            "versionLabel": updated.milestone.version_label,
            "experienceStatus": input.status,
            "buildId": input.expected_build_id,
            "note": input.note,
        })
        .to_string();
        let digest = crate::lead_follow_up::sha256_hex(&format!(
            "{trigger_kind}|{}|{}|{}",
            updated.milestone.id, input.expected_candidate_digest, input.status
        ));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key: &input.repo_key,
                repository_id: None,
                object_type: "milestone",
                object_id: &updated.milestone.id,
                revision: input.expected_milestone_revision,
                trigger_kind,
                priority,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: None,
                milestone_id: Some(&updated.milestone.id),
                topic: Some(&updated.milestone.parent_topic),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: now_ms,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(updated)
    }

    /// Recomputes milestone task states after process restart / interrupted-run reconciliation.
    ///
    /// # Errors
    /// Returns a storage error when `SQLite` queries fail.
    pub async fn reconcile_milestones_after_restart(&self, repo_key: &str) -> Result<u64> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().to_rfc3339();
        // Reset tasks marked 'running' whose bound pipeline runs are no longer running/claimed.
        let reset = sqlx::query(
            "UPDATE local_milestone_tasks
             SET state = CASE
                 WHEN EXISTS (
                     SELECT 1 FROM local_milestone_dependencies d
                     JOIN local_milestone_tasks up
                       ON up.milestone_id = d.milestone_id
                      AND up.repo_key = d.repo_key
                      AND up.task_key = d.from_task_key
                     WHERE d.milestone_id = local_milestone_tasks.milestone_id
                       AND d.repo_key = local_milestone_tasks.repo_key
                       AND d.to_task_key = local_milestone_tasks.task_key
                       AND (up.state <> 'verified' OR up.verified_artifact_digest IS NULL)
                 ) THEN 'waiting_dependency'
                 ELSE 'ready'
             END,
             updated_at = ?1
             WHERE repo_key = ?2
               AND state = 'running'
               AND NOT EXISTS (
                   SELECT 1 FROM local_pipeline_plans p
                   JOIN local_pipeline_runs r USING (plan_id, plan_version)
                   WHERE p.repo_key = local_milestone_tasks.repo_key
                     AND p.task_id = local_milestone_tasks.task_id
                     AND r.state IN ('claimed', 'running')
               )",
        )
        .bind(&now)
        .bind(repo_key)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        tx.commit().await?;
        Ok(reset)
    }

    /// Reconciles stuck `running` milestone subtasks across all repositories after process
    /// restart (intended to be called right after `interrupt_expired_pipeline_runs`).
    ///
    /// # Errors
    /// Returns a storage error when `SQLite` queries fail.
    pub async fn reconcile_all_milestones_after_restart(&self) -> Result<u64> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().to_rfc3339();
        let reset = sqlx::query(
            "UPDATE local_milestone_tasks
             SET state = CASE
                 WHEN EXISTS (
                     SELECT 1 FROM local_milestone_dependencies d
                     JOIN local_milestone_tasks up
                       ON up.milestone_id = d.milestone_id
                      AND up.repo_key = d.repo_key
                      AND up.task_key = d.from_task_key
                     WHERE d.milestone_id = local_milestone_tasks.milestone_id
                       AND d.repo_key = local_milestone_tasks.repo_key
                       AND d.to_task_key = local_milestone_tasks.task_key
                       AND (up.state <> 'verified' OR up.verified_artifact_digest IS NULL)
                 ) THEN 'waiting_dependency'
                 ELSE 'ready'
             END,
             updated_at = ?1
             WHERE state = 'running'
               AND NOT EXISTS (
                   SELECT 1 FROM local_pipeline_plans p
                   JOIN local_pipeline_runs r USING (plan_id, plan_version)
                   WHERE p.repo_key = local_milestone_tasks.repo_key
                     AND p.task_id = local_milestone_tasks.task_id
                     AND r.state IN ('claimed', 'running')
               )",
        )
        .bind(&now)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        tx.commit().await?;
        Ok(reset)
    }

    /// Invalidates a milestone integration whose isolated candidate worktree drifted or disappeared
    /// on disk, and revokes any `accepted` human experience status on that milestone so stale
    /// versions can neither display as accepted nor act as the next version's predecessor baseline.
    ///
    /// # Errors
    /// Returns a storage error when `SQLite` updates fail.
    pub async fn invalidate_milestone_integration(
        &self,
        repo_key: &str,
        milestone_id: &str,
        integration_id: &str,
        reason: &str,
    ) -> Result<bool> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = Utc::now().to_rfc3339();
        let updated = sqlx::query(
            "UPDATE local_milestone_integrations
             SET status = 'invalidated',
                 failure_reason = ?1,
                 updated_at = ?2
             WHERE id = ?3 AND repo_key = ?4 AND milestone_id = ?5
               AND status <> 'invalidated'",
        )
        .bind(reason)
        .bind(&now)
        .bind(integration_id)
        .bind(repo_key)
        .bind(milestone_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if updated > 0 {
            sqlx::query(
                "UPDATE local_milestones
                 SET human_experience_status = 'pending',
                     human_experience_note = NULL,
                     human_experience_integration_id = NULL,
                     human_experience_build_id = NULL,
                     human_experience_candidate_digest = NULL,
                     human_experience_revision = NULL,
                     updated_at = ?1
                 WHERE repo_key = ?2 AND id = ?3
                   AND (human_experience_status <> 'pending' OR human_experience_integration_id IS NOT NULL)",
            )
            .bind(&now)
            .bind(repo_key)
            .bind(milestone_id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(updated > 0)
    }

    /// Looks up the milestone and subtask record bound to a given `(repo_key, task_id)`.
    ///
    /// # Errors
    /// Returns a storage error when `SQLite` queries fail.
    pub async fn get_milestone_task_by_task_id(
        &self,
        repo_key: &str,
        task_id: &str,
    ) -> Result<Option<(MilestoneRecord, MilestoneTaskRecord)>> {
        let task: Option<MilestoneTaskRecord> = sqlx::query_as(
            "SELECT * FROM local_milestone_tasks
             WHERE repo_key = ?1 AND task_id = ?2
             ORDER BY updated_at DESC LIMIT 1",
        )
        .bind(repo_key)
        .bind(task_id)
        .fetch_optional(&self.pool)
        .await?;
        let Some(task) = task else {
            return Ok(None);
        };
        let milestone: Option<MilestoneRecord> =
            sqlx::query_as("SELECT * FROM local_milestones WHERE repo_key = ?1 AND id = ?2")
                .bind(repo_key)
                .bind(&task.milestone_id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(milestone.map(|m| (m, task)))
    }

    /// Resolves all upstream dependencies for `task_key` (verifying both `artifact_ready` and
    /// `evidence_ready` ancestors are verified) and separates them into:
    /// - `all_dependencies`: every ancestor with a valid artifact (for live disk re-verification)
    /// - `artifact_inheritance`: strictly `artifact_ready` ancestors (for synthetic baseline
    ///   materialization and `dedup_sources`).
    ///
    /// # Errors
    /// Returns `OrchestratorConflict` if any upstream is unverified or an `artifact_ready`
    /// ancestor's artifact is missing/invalidated.
    pub async fn resolve_upstream_dependencies_for_task(
        &self,
        repo_key: &str,
        milestone_id: &str,
        task_key: &str,
    ) -> Result<ResolvedUpstreamDependencies> {
        let Some(graph) = self.get_milestone_graph(repo_key, milestone_id).await? else {
            return Err(Error::OrchestratorConflict("milestone_not_found".into()));
        };
        let ordered_all =
            transitive_upstream_order(&graph.topological_order, &graph.dependencies, task_key);
        let artifact_inheritance_keys: BTreeSet<String> = transitive_artifact_inheritance_order(
            &graph.topological_order,
            &graph.dependencies,
            task_key,
        )
        .into_iter()
        .collect();
        let tasks_by_key: BTreeMap<&str, &MilestoneTaskRecord> = graph
            .tasks
            .iter()
            .map(|t| (t.task_key.as_str(), t))
            .collect();

        let mut all_dependencies = Vec::new();
        let mut artifact_inheritance = Vec::new();
        for up_key in ordered_all {
            let Some(up_task) = tasks_by_key.get(up_key.as_str()) else {
                continue;
            };
            if up_task.state != "verified" {
                return Err(Error::OrchestratorConflict(format!(
                    "upstream_unverified::Upstream task '{up_key}' is '{}' (not verified).",
                    up_task.state
                )));
            }
            let Some(digest) = up_task.verified_artifact_digest.as_deref() else {
                return Err(Error::OrchestratorConflict(format!(
                    "upstream_unverified::Upstream task '{up_key}' has no verified artifact digest."
                )));
            };
            let is_code_inherited = artifact_inheritance_keys.contains(&up_key);
            let found = graph.artifacts.iter().find(|a| {
                a.task_key == up_key && a.status == "valid" && a.content_digest == digest
            });
            if let Some(artifact) = found {
                all_dependencies.push(artifact.clone());
                if is_code_inherited {
                    artifact_inheritance.push(artifact.clone());
                }
            } else if is_code_inherited {
                return Err(Error::OrchestratorConflict(format!(
                    "upstream_artifact_missing::Upstream task '{up_key}' artifact '{digest}' is missing or invalidated."
                )));
            }
        }
        Ok(ResolvedUpstreamDependencies {
            all_dependencies,
            artifact_inheritance,
        })
    }

    /// Returns strictly the `artifact_ready` upstream handoff artifacts inherited by `task_key`,
    /// ordered deterministically in topological order, while still verifying all `evidence_ready`
    /// ancestors are verified.
    ///
    /// # Errors
    /// Returns `OrchestratorConflict` if any upstream is unverified or an `artifact_ready`
    /// upstream has no valid artifact.
    pub async fn resolve_upstream_artifacts_for_task(
        &self,
        repo_key: &str,
        milestone_id: &str,
        task_key: &str,
    ) -> Result<Vec<MilestoneArtifactRecord>> {
        Ok(self
            .resolve_upstream_dependencies_for_task(repo_key, milestone_id, task_key)
            .await?
            .artifact_inheritance)
    }

    /// Updates a milestone subtask's runtime state (e.g., `running`, `failed`) when linked to a pipeline run.
    ///
    /// # Errors
    /// Returns a storage error when `SQLite` fails.
    pub async fn set_milestone_task_state(
        &self,
        repo_key: &str,
        milestone_id: &str,
        task_key: &str,
        state: &str,
        reason: Option<&str>,
    ) -> Result<()> {
        sqlx::query(
            "UPDATE local_milestone_tasks
             SET state = ?1,
                 invalidated_reason = COALESCE(?2, invalidated_reason),
                 updated_at = ?3
             WHERE repo_key = ?4 AND milestone_id = ?5 AND task_key = ?6
               AND state NOT IN ('cancelled', 'frozen')",
        )
        .bind(state)
        .bind(reason)
        .bind(Utc::now().to_rfc3339())
        .bind(repo_key)
        .bind(milestone_id)
        .bind(task_key)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Atomically authorizes a milestone version (or explicit task subset) in ONE
    /// `BEGIN IMMEDIATE` transaction:
    /// - Checks and commits `(repo_key, milestone_id, milestone_revision, task_key)` idempotency;
    /// - Validates policy revision, autonomy ceiling, budget `1..=4`, predecessor acceptance,
    ///   and optional parent discussion turn in `workspace_records`;
    /// - Locks milestone terms and inserts ONE real `local_lead_requests` row + ONE sync-safe
    ///   `workspace_records` (`agent_task`) row per authorized subtask without touching sibling
    ///   draft versions or storing local execution grants/paths in `workspace_records`.
    ///
    /// # Errors
    /// Rejects CAS mismatches, idempotency hash conflicts, policy/autonomy/budget violations,
    /// missing acceptance criteria, unaccepted predecessors, or invalid parent turns.
    #[allow(clippy::too_many_lines)]
    pub async fn authorize_milestone_atomic(
        &self,
        input: &AuthorizeMilestoneAtomicInput,
    ) -> Result<AuthorizeMilestoneAtomicResult> {
        if !matches!(input.level.as_str(), "L1" | "L2" | "L3" | "L4") {
            return Err(Error::OrchestratorConflict(format!(
                "invalid_level::Unsupported autonomy level '{}'.",
                input.level
            )));
        }
        if !(1..=4).contains(&input.budget) {
            return Err(Error::OrchestratorConflict(
                "invalid_budget::Milestone authorization budget must be between 1 and 4.".into(),
            ));
        }
        if input.verified_base_commit.trim().is_empty()
            || input.verified_workspace_fingerprint.trim().is_empty()
            || input.verified_workspace_fingerprint == "unavailable"
        {
            return Err(Error::OrchestratorConflict(
                "baseline_invalid::Verified repository HEAD and fingerprint are required.".into(),
            ));
        }
        if input.request_hash.trim().is_empty() {
            return Err(Error::OrchestratorConflict(
                "invalid_request_hash::Authorization request hash is required.".into(),
            ));
        }

        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let Some(graph) = load_graph_in(&mut tx, &input.repo_key, &input.milestone_id).await?
        else {
            return Err(Error::OrchestratorConflict(
                "milestone_not_found::Milestone does not exist.".into(),
            ));
        };

        if graph.milestone.cancelled || graph.milestone.frozen {
            return Err(Error::OrchestratorConflict(
                "milestone_immutable::Cancelled or frozen milestones cannot be authorized.".into(),
            ));
        }
        if graph.milestone.graph_revision != input.expected_graph_revision {
            return Err(Error::OrchestratorConflict(format!(
                "cas_conflict::Milestone changed before authorization (expected revision {}, actual {}).",
                input.expected_graph_revision, graph.milestone.graph_revision
            )));
        }

        let target_keys: Vec<String> = if let Some(keys) = &input.task_keys {
            let mut dedup = Vec::new();
            let mut seen = BTreeSet::new();
            for k in keys {
                let trimmed = k.trim().to_owned();
                if !trimmed.is_empty() && seen.insert(trimmed.clone()) {
                    dedup.push(trimmed);
                }
            }
            if dedup.is_empty() {
                return Err(Error::OrchestratorConflict(
                    "empty_task_keys::taskKeys cannot be an empty array; pass null to authorize the entire milestone or provide explicit task keys."
                        .into(),
                ));
            }
            dedup
        } else {
            graph.tasks.iter().map(|t| t.task_key.clone()).collect()
        };

        let tasks_by_key: BTreeMap<&str, &MilestoneTaskRecord> = graph
            .tasks
            .iter()
            .map(|t| (t.task_key.as_str(), t))
            .collect();
        for key in &target_keys {
            if !tasks_by_key.contains_key(key.as_str()) {
                return Err(Error::OrchestratorConflict(format!(
                    "missing_task::Task '{key}' does not exist in milestone."
                )));
            }
        }

        // 1. Atomic idempotency check for concurrent dual-window / crash replay.
        let milestone_rev = graph.milestone.graph_revision;
        let mut cached_receipts = Vec::new();
        let mut missing_keys = Vec::new();
        for key in &target_keys {
            if let Some((saved_hash, saved_json)) = sqlx::query_as::<_, (String, String)>(
                "SELECT request_hash, response_json FROM local_milestone_batch_idempotency
                 WHERE repo_key = ?1 AND milestone_id = ?2 AND milestone_revision = ?3 AND task_key = ?4",
            )
            .bind(&input.repo_key)
            .bind(&input.milestone_id)
            .bind(milestone_rev)
            .bind(key)
            .fetch_optional(&mut *tx)
            .await?
            {
                if saved_hash != input.request_hash {
                    return Err(Error::OrchestratorConflict(
                        "idempotency_conflict::Milestone authorization already committed with different terms."
                            .into(),
                    ));
                }
                let mut receipt: AuthorizedMilestoneTaskReceipt = serde_json::from_str(&saved_json)?;
                receipt.replayed = true;
                cached_receipts.push(receipt);
            } else {
                missing_keys.push(key.clone());
            }
        }
        if missing_keys.is_empty() {
            tx.commit().await?;
            return Ok(AuthorizeMilestoneAtomicResult {
                graph,
                authorized_tasks: cached_receipts,
            });
        }

        // 2. Enforce project policy revision, autonomy ceiling, and L4-only recovery flags.
        let (policy_rev, ceiling, rollout): (i64, Option<String>, String) = sqlx::query_as(
            "SELECT revision, autonomy, rollout FROM local_pipeline_policy WHERE repo_key = ?1",
        )
        .bind(&input.repo_key)
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or((0, None, "observe".to_owned()));
        if policy_rev != input.policy_revision {
            return Err(Error::OrchestratorConflict(format!(
                "policy_changed::Project policy revision changed (expected {}, actual {policy_rev}).",
                input.policy_revision
            )));
        }
        if ceiling
            .as_deref()
            .is_some_and(|limit| input.level.as_str() > limit)
        {
            return Err(Error::OrchestratorConflict(format!(
                "autonomy_exceeded::Requested level '{}' exceeds project ceiling.",
                input.level
            )));
        }
        if (input.cross_engine_recovery || input.online_dependencies)
            && (input.level != "L4" || rollout != "auto")
        {
            return Err(Error::OrchestratorConflict(
                "policy_violation::Cross-engine recovery and online dependencies require L4 with rollout=auto."
                    .into(),
            ));
        }

        // 3. Enforce accepted predecessor baseline rule.
        if let Some(ref pred_id) = graph.milestone.predecessor_milestone_id
            && !pred_id.trim().is_empty()
        {
            let Some(pred) = load_graph_in(&mut tx, &input.repo_key, pred_id).await? else {
                return Err(Error::OrchestratorConflict(format!(
                    "invalid_predecessor::Predecessor milestone '{pred_id}' does not exist."
                )));
            };
            if pred.summary.status != "accepted" {
                return Err(Error::OrchestratorConflict(format!(
                    "predecessor_not_accepted::Predecessor milestone '{}' is '{}'; non-accepted versions cannot automatically become the next baseline.",
                    pred.milestone.version_label, pred.summary.status
                )));
            }
        }

        // 4. Verify parent discussion turn if provided (never trust client-forged parentTopic).
        if let Some(ref turn_id) = input.authorized_turn_id
            && !turn_id.trim().is_empty()
        {
            let scope = json!([input.repo_key, input.project_root]).to_string();
            let valid_turn: bool = sqlx::query_scalar(
                "SELECT EXISTS(
                    SELECT 1 FROM workspace_records
                    WHERE entity_type = 'agent_discussion'
                      AND scope_key = ?1
                      AND record_key = ?2
                      AND workspace_id = 'personal'
                      AND visibility = 'personal'
                      AND deleted_at IS NULL
                      AND json_valid(payload_json)
                      AND json_extract(payload_json, '$.topic') = ?3
                      AND json_extract(payload_json, '$.status') = 'done'
                )",
            )
            .bind(&scope)
            .bind(turn_id)
            .bind(&graph.milestone.parent_topic)
            .fetch_one(&mut *tx)
            .await?;
            if !valid_turn {
                return Err(Error::OrchestratorConflict(
                    "invalid_parent_turn::Confirmed parent discussion turn was not found for this milestone."
                        .into(),
                ));
            }
        }

        // 5. Validate acceptance criteria and commit policy.
        let commit_policy = input
            .commit_policy
            .as_deref()
            .unwrap_or(&graph.milestone.commit_policy);
        if !matches!(commit_policy, "allow_commit" | "no_commit") {
            return Err(Error::OrchestratorConflict(format!(
                "invalid_commit_policy::Unsupported commit policy '{commit_policy}'."
            )));
        }
        let collab_val: Option<Value> = input
            .collaboration_json
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?;

        // Incremental authorization within the same milestone revision MUST preserve the exact
        // locked terms (team, baseline, level, budget, policy revision, commit policy, recovery
        // flags); changing terms requires cloning into a new draft revision and re-confirming.
        let mut combined_authorized_keys: BTreeSet<String> = target_keys.iter().cloned().collect();
        if graph.milestone.authorized_revision == Some(milestone_rev) {
            let existing_collab_val: Option<Value> = graph
                .milestone
                .authorized_collaboration_json
                .as_deref()
                .map(serde_json::from_str)
                .transpose()?;
            let existing_snapshot: Option<Value> = graph
                .milestone
                .authorized_snapshot_json
                .as_deref()
                .map(serde_json::from_str)
                .transpose()?;
            let existing_cross = existing_snapshot
                .as_ref()
                .and_then(|s| s["crossEngineRecovery"].as_bool())
                .unwrap_or(false);
            let existing_online = existing_snapshot
                .as_ref()
                .and_then(|s| s["onlineDependencies"].as_bool())
                .unwrap_or(false);
            let terms_match = graph.milestone.authorized_level.as_deref()
                == Some(input.level.as_str())
                && graph.milestone.authorized_policy_revision == Some(input.policy_revision)
                && graph.milestone.authorized_budget == Some(input.budget)
                && graph.milestone.base_commit.as_deref()
                    == Some(input.verified_base_commit.as_str())
                && graph.milestone.commit_policy == commit_policy
                && existing_collab_val == collab_val
                && existing_cross == input.cross_engine_recovery
                && existing_online == input.online_dependencies;
            if !terms_match {
                return Err(Error::OrchestratorConflict(
                    "authorization_terms_mismatch::Additional tasks in an already-authorized milestone must match the locked team, baseline, autonomy level, budget, policy revision, and commit policy; clone to a new version draft to change terms."
                        .into(),
                ));
            }
            if let Some(prev_keys) = existing_snapshot
                .as_ref()
                .and_then(|s| s["authorizedTaskKeys"].as_array())
            {
                for k in prev_keys {
                    if let Some(s) = k.as_str() {
                        combined_authorized_keys.insert(s.to_owned());
                    }
                }
            }
        }

        for key in &missing_keys {
            let task = tasks_by_key[key.as_str()];
            let acs: Vec<MilestoneAcceptanceCriterion> =
                serde_json::from_str(&task.acceptance_criteria_json).unwrap_or_default();
            if acs.is_empty() || acs.iter().any(|ac| ac.text.trim().is_empty()) {
                return Err(Error::OrchestratorConflict(format!(
                    "missing_acceptance_criteria::Task '{key}' must define non-empty acceptance criteria (AC-xx) before authorization."
                )));
            }
        }

        let now = Utc::now().to_rfc3339();
        let snapshot_json = serde_json::to_string(&json!({
            "milestoneId": graph.milestone.id,
            "versionLabel": graph.milestone.version_label,
            "graphRevision": milestone_rev,
            "baseCommit": input.verified_base_commit,
            "workspaceFingerprint": input.verified_workspace_fingerprint,
            "commitPolicy": commit_policy,
            "level": input.level,
            "policyRevision": input.policy_revision,
            "budget": input.budget,
            "crossEngineRecovery": input.cross_engine_recovery,
            "onlineDependencies": input.online_dependencies,
            "collaboration": collab_val,
            "authorizedTaskKeys": combined_authorized_keys,
            "tasks": graph.tasks,
            "dependencies": graph.dependencies,
        }))?;

        // 6. Lock milestone record (preserving original authorized_at on incremental authorization).
        sqlx::query(
            "UPDATE local_milestones
             SET authorized_revision = graph_revision,
                 authorized_at = COALESCE(authorized_at, ?1),
                 authorized_turn_id = COALESCE(?2, authorized_turn_id),
                 authorized_level = ?3,
                 authorized_policy_revision = ?4,
                 authorized_budget = ?5,
                 authorized_collaboration_json = ?6,
                 authorized_snapshot_json = ?7,
                 base_commit = ?8,
                 commit_policy = ?9,
                 updated_at = ?1
             WHERE id = ?10 AND repo_key = ?11 AND graph_revision = ?12",
        )
        .bind(&now)
        .bind(&input.authorized_turn_id)
        .bind(&input.level)
        .bind(input.policy_revision)
        .bind(input.budget)
        .bind(&input.collaboration_json)
        .bind(&snapshot_json)
        .bind(&input.verified_base_commit)
        .bind(commit_policy)
        .bind(&input.milestone_id)
        .bind(&input.repo_key)
        .bind(input.expected_graph_revision)
        .execute(&mut *tx)
        .await?;

        let deps_by_target: BTreeSet<&str> = graph
            .dependencies
            .iter()
            .map(|d| d.to_task_key.as_str())
            .collect();

        // 7. Create ONE real local_lead_requests row + ONE sync-safe agent_task per newly authorized subtask.
        let mut all_receipts = cached_receipts;
        for key in &missing_keys {
            let task = tasks_by_key[key.as_str()];
            let task_id = task
                .task_id
                .clone()
                .filter(|id| id.starts_with("lead-"))
                .unwrap_or_else(|| format!("lead-{}", Uuid::new_v4()));
            let task_revision = task.task_revision.unwrap_or(0) + 1;
            let proposal_id = format!("msprop-{}-r{}-{}", graph.milestone.id, milestone_rev, key);
            let ticket = format!("msticket-{}", Uuid::new_v4());

            let acs: Vec<MilestoneAcceptanceCriterion> =
                serde_json::from_str(&task.acceptance_criteria_json).unwrap_or_default();
            let ac_lines = acs
                .iter()
                .map(|ac| format!("[{}] {}", ac.id.trim(), ac.text.trim()))
                .collect::<Vec<_>>()
                .join("\n");

            let full_goal = format!(
                "{}\n\nMilestone: {} ({})\nApproved scope: {}\nExclusions: {}\nCommit policy: {}",
                task.goal,
                graph.milestone.version_label,
                graph.milestone.title,
                if task.scope.is_empty() {
                    &graph.milestone.scope
                } else {
                    &task.scope
                },
                if task.exclusions.is_empty() {
                    &graph.milestone.exclusions
                } else {
                    &task.exclusions
                },
                commit_policy
            );

            let mut options = json!({
                "priority": 0,
                "autonomy": input.level,
                "confirmEach": input.level == "L1",
                "autonomousRecovery": input.level == "L4",
                "onlineDependencies": input.online_dependencies,
                "crossEngineRecovery": input.cross_engine_recovery,
                "budget": input.budget,
            });
            if let Some(ref collab) = collab_val {
                options["collaboration"] = collab.clone();
            }

            // Sync-safe agent_task payload: NEVER stores local tickets, proofs, worktree paths, or credentials.
            let sync_safe_task = json!({
                "id": task_id,
                "repoKey": input.repo_key,
                "title": format!("[{}] {}", graph.milestone.version_label, task.title),
                "goal": full_goal,
                "acceptanceCriteria": ac_lines,
                "stage": "plan",
                "revision": task_revision,
                "deviceWorktreePath": Value::Null,
                "baseCommit": input.verified_base_commit,
                "targetCommit": Value::Null,
                "isWorktreeSnapshot": false,
                "diffFingerprint": Value::Null,
                "contextPaths": [],
                "createdAt": now,
                "updatedAt": now,
                "options": options,
            });
            let sync_safe_task_str = sync_safe_task.to_string();

            // Insert or update workspace_records (sync-safe) inside the same transaction.
            let existing_ws: Option<String> = sqlx::query_scalar(
                "SELECT id FROM workspace_records
                 WHERE entity_type = 'agent_task' AND scope_key = ?1 AND record_key = ?2
                   AND workspace_id = 'personal' AND deleted_at IS NULL",
            )
            .bind(&input.repo_key)
            .bind(&task_id)
            .fetch_optional(&mut *tx)
            .await?;
            if existing_ws.is_some() {
                sqlx::query(
                    "UPDATE workspace_records
                     SET payload_json = ?1, updated_at = ?2, version = version + 1, status = 'open'
                     WHERE entity_type = 'agent_task' AND scope_key = ?3 AND record_key = ?4
                       AND workspace_id = 'personal' AND deleted_at IS NULL",
                )
                .bind(&sync_safe_task_str)
                .bind(&now)
                .bind(&input.repo_key)
                .bind(&task_id)
                .execute(&mut *tx)
                .await?;
            } else {
                sqlx::query(
                    "INSERT INTO workspace_records(
                        id, entity_type, scope_key, record_key, workspace_id, owner_id,
                        visibility, status, version, payload_json, created_at, updated_at
                     ) VALUES (?1, 'agent_task', ?2, ?3, 'personal', 'local', 'personal', 'open', 1, ?4, ?5, ?5)",
                )
                .bind(Uuid::new_v4().to_string())
                .bind(&input.repo_key)
                .bind(&task_id)
                .bind(&sync_safe_task_str)
                .bind(&now)
                .execute(&mut *tx)
                .await?;
            }

            // Local-only execution proof stored exclusively in local_lead_requests.
            let mut proof_val = json!({
                "root": input.project_root,
                "window": "main",
                "milestoneId": graph.milestone.id,
                "milestoneRevision": milestone_rev,
                "taskKey": key,
                "parentTopic": graph.milestone.parent_topic,
                "level": input.level,
                "policy": input.policy_revision,
                "cross": input.cross_engine_recovery,
                "online": input.online_dependencies,
                "budget": input.budget,
                "commitPolicy": commit_policy,
                "checkout": Value::Null,
                "chat": input.authorized_turn_id,
                "standalone": false,
                "baseCommit": input.verified_base_commit,
                "workspaceFingerprint": input.verified_workspace_fingerprint,
            });
            if let Some(ref collab) = collab_val {
                proof_val["collaboration"] = collab.clone();
            }

            // Retire any superseded frozen request for this child topic before inserting the new one.
            let replaced_task_id: Option<String> = sqlx::query_scalar(
                "SELECT task_id FROM local_lead_requests
                 WHERE repo = ?1 AND topic = ?2 AND state = 'frozen'
                 ORDER BY revision DESC LIMIT 1",
            )
            .bind(&input.repo_key)
            .bind(&task.child_topic)
            .fetch_optional(&mut *tx)
            .await?;

            sqlx::query(
                "UPDATE local_lead_requests SET state = 'replaced'
                 WHERE repo = ?1 AND topic = ?2 AND state = 'frozen'",
            )
            .bind(&input.repo_key)
            .bind(&task.child_topic)
            .execute(&mut *tx)
            .await?;

            sqlx::query(
                "INSERT INTO local_lead_requests (
                    repo, topic, proposal, revision, task_id, task_revision,
                    ticket, proof, snapshot, task, state
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'pending')",
            )
            .bind(&input.repo_key)
            .bind(&task.child_topic)
            .bind(&proposal_id)
            .bind(milestone_rev)
            .bind(&task_id)
            .bind(task_revision)
            .bind(&ticket)
            .bind(proof_val.to_string())
            .bind(&snapshot_json)
            .bind(&sync_safe_task_str)
            .execute(&mut *tx)
            .await?;

            let now_ms = Utc::now().timestamp_millis();
            let _ = crate::lead_follow_up::resolve_or_register_requirement_root_in(
                &mut tx,
                &input.repo_key,
                Some(&task_id),
                None,
                Some(&graph.milestone.parent_topic),
                Some(&input.milestone_id),
                replaced_task_id.as_deref(),
                now_ms,
            )
            .await?;

            let initial_state = if deps_by_target.contains(key.as_str()) {
                "waiting_dependency"
            } else {
                "ready"
            };
            sqlx::query(
                "UPDATE local_milestone_tasks
                 SET task_id = ?1,
                     task_revision = ?2,
                     proposal_id = ?3,
                     state = CASE WHEN state IN ('draft', 'pending', 'invalidated') THEN ?4 ELSE state END,
                     updated_at = ?5
                 WHERE repo_key = ?6 AND milestone_id = ?7 AND task_key = ?8",
            )
            .bind(&task_id)
            .bind(task_revision)
            .bind(&proposal_id)
            .bind(initial_state)
            .bind(&now)
            .bind(&input.repo_key)
            .bind(&input.milestone_id)
            .bind(key)
            .execute(&mut *tx)
            .await?;

            let receipt = AuthorizedMilestoneTaskReceipt {
                task_key: key.clone(),
                child_topic: task.child_topic.clone(),
                proposal_id,
                task_id,
                task_revision,
                replayed: false,
            };
            sqlx::query(
                "INSERT INTO local_milestone_batch_idempotency (
                    repo_key, milestone_id, milestone_revision, task_key,
                    request_hash, response_json, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )
            .bind(&input.repo_key)
            .bind(&input.milestone_id)
            .bind(milestone_rev)
            .bind(key)
            .bind(&input.request_hash)
            .bind(serde_json::to_string(&receipt)?)
            .bind(&now)
            .execute(&mut *tx)
            .await?;

            all_receipts.push(receipt);
        }

        let updated = load_graph_in(&mut tx, &input.repo_key, &input.milestone_id)
            .await?
            .ok_or_else(|| Error::OrchestratorConflict("milestone_missing".into()))?;
        let now_ms = Utc::now().timestamp_millis();
        let root_id = crate::lead_follow_up::resolve_or_register_requirement_root_in(
            &mut tx,
            &input.repo_key,
            None,
            None,
            Some(&updated.milestone.parent_topic),
            Some(&updated.milestone.id),
            None,
            now_ms,
        )
        .await?;
        let summary = json!({
            "milestoneId": updated.milestone.id,
            "versionLabel": updated.milestone.version_label,
            "authorizedRevision": updated.milestone.authorized_revision,
            "level": input.level,
            "policyRevision": input.policy_revision,
            "authorizedTaskCount": all_receipts.len(),
        })
        .to_string();
        let digest = crate::lead_follow_up::sha256_hex(&format!(
            "ms_auth_atomic|{}|{}|{}|{}",
            updated.milestone.id,
            updated.milestone.graph_revision,
            input.policy_revision,
            all_receipts.len()
        ));
        crate::lead_follow_up::emit_outbox_event_in(
            &mut tx,
            &crate::lead_follow_up::NewLeadOutboxEvent {
                repo_key: &input.repo_key,
                repository_id: None,
                object_type: "milestone",
                object_id: &updated.milestone.id,
                revision: updated.milestone.graph_revision,
                trigger_kind: "milestone_authorized",
                priority: crate::lead_follow_up::OutboxPriority::Important,
                evidence_digest: &digest,
                scope_json: "{}",
                summary_json: &summary,
                root_requirement_id: Some(&root_id),
                milestone_id: Some(&updated.milestone.id),
                topic: Some(&updated.milestone.parent_topic),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: now_ms,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(AuthorizeMilestoneAtomicResult {
            graph: updated,
            authorized_tasks: all_receipts,
        })
    }

    /// Records the isolated synthetic baseline commit OID created when a downstream subtask
    /// inherits verified upstream artifacts.
    ///
    /// # Errors
    /// Returns a storage error when `SQLite` fails.
    pub async fn set_milestone_task_synthetic_base(
        &self,
        repo_key: &str,
        milestone_id: &str,
        task_key: &str,
        synthetic_base_commit: &str,
    ) -> Result<()> {
        sqlx::query(
            "UPDATE local_milestone_tasks
             SET synthetic_base_commit = ?1, updated_at = ?2
             WHERE repo_key = ?3 AND milestone_id = ?4 AND task_key = ?5",
        )
        .bind(synthetic_base_commit)
        .bind(Utc::now().to_rfc3339())
        .bind(repo_key)
        .bind(milestone_id)
        .bind(task_key)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Returns `true` if `task_id` is either independent or all its milestone dependencies
    /// are currently satisfied (and the milestone is active and authorized).
    ///
    /// # Errors
    /// Returns a storage error when `SQLite` queries fail.
    pub async fn are_milestone_task_dependencies_satisfied(
        &self,
        repo_key: &str,
        task_id: &str,
    ) -> Result<bool> {
        let ready: bool = sqlx::query_scalar(
            "SELECT NOT EXISTS (
                SELECT 1 FROM local_milestone_tasks mt
                JOIN local_milestones m ON m.id = mt.milestone_id AND m.repo_key = mt.repo_key
                WHERE mt.repo_key = ?1
                  AND mt.task_id = ?2
                  AND (
                    m.paused <> 0
                    OR m.cancelled <> 0
                    OR m.frozen <> 0
                    OR m.authorized_revision IS NULL
                    OR m.authorized_revision <> m.graph_revision
                    OR mt.state IN ('draft', 'cancelled', 'frozen', 'invalidated')
                    OR EXISTS (
                        SELECT 1 FROM local_milestone_dependencies dep
                        LEFT JOIN local_milestone_tasks up
                          ON up.milestone_id = dep.milestone_id
                         AND up.repo_key = dep.repo_key
                         AND up.task_key = dep.from_task_key
                        WHERE dep.milestone_id = mt.milestone_id
                          AND dep.repo_key = mt.repo_key
                          AND dep.to_task_key = mt.task_key
                          AND (
                            up.task_key IS NULL
                            OR up.state <> 'verified'
                            OR up.task_id IS NULL
                            OR up.task_revision IS NULL
                            OR up.verified_artifact_digest IS NULL
                            OR up.verified_artifact_digest = ''
                            OR (dep.upstream_task_revision IS NOT NULL AND up.task_revision <> dep.upstream_task_revision)
                            OR (dep.upstream_artifact_digest IS NOT NULL AND up.verified_artifact_digest <> dep.upstream_artifact_digest)
                            OR (
                                dep.kind = 'artifact_ready'
                                AND NOT EXISTS (
                                    SELECT 1 FROM local_milestone_artifacts a
                                    WHERE a.repo_key = up.repo_key
                                      AND a.milestone_id = up.milestone_id
                                      AND a.task_key = up.task_key
                                      AND a.task_id = up.task_id
                                      AND a.task_revision = up.task_revision
                                      AND a.content_digest = up.verified_artifact_digest
                                      AND a.status = 'valid'
                                )
                            )
                          )
                    )
                  )
            )",
        )
        .bind(repo_key)
        .bind(task_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(ready)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline_store::{
        PipelineClaimLimits, PipelineOutcome, PipelinePlan, PipelineRunState, PipelineStep,
    };

    fn task_input(key: &str, required: bool) -> MilestoneTaskInput {
        MilestoneTaskInput {
            task_key: key.into(),
            title: format!("Task {key}"),
            goal: format!("Deliver {key}"),
            scope: format!("src/{key}.rs"),
            exclusions: String::new(),
            acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                id: format!("AC-{key}"),
                text: format!("{key} passes checks"),
            }],
            required,
            order_index: 0,
        }
    }

    fn dep_input(from: &str, to: &str, kind: &str) -> MilestoneDependencyInput {
        MilestoneDependencyInput {
            from_task_key: from.into(),
            to_task_key: to.into(),
            kind: kind.into(),
            required_condition: format!("{from} verified"),
            repo_key: None,
        }
    }

    fn draft_input(
        repo: &str,
        version: &str,
        tasks: Vec<MilestoneTaskInput>,
        dependencies: Vec<MilestoneDependencyInput>,
    ) -> SaveMilestoneDraftInput {
        SaveMilestoneDraftInput {
            id: None,
            repo_key: repo.into(),
            repository_id: Some("repo-id-1".into()),
            parent_topic: "parent-topic-1".into(),
            version_label: version.into(),
            title: format!("Milestone {version}"),
            user_outcome: "Outcome".into(),
            scope: "Scope".into(),
            exclusions: "Exclusions".into(),
            predecessor_milestone_id: None,
            key_risks: "Risks".into(),
            delivery_criteria: "All required tasks verified".into(),
            base_commit: Some("a".repeat(40)),
            commit_policy: "no_commit".into(),
            requires_human_experience: true,
            expected_graph_revision: Some(0),
            tasks,
            dependencies,
        }
    }

    async fn setup_approved_task_plan(
        store: &LocalSnapshotStore,
        repo: &str,
        task_id: &str,
        plan_id: &str,
        worktree: &str,
    ) {
        let now = Utc::now().to_rfc3339();
        let payload = json!({
            "id": plan_id,
            "repoKey": repo,
            "taskId": task_id,
            "version": 1,
            "approvedVersion": 1,
            "approved": true,
            "autonomyLevel": "L3",
            "updatedAt": now,
        })
        .to_string();
        store
            .upsert_orchestrator_plan(plan_id, repo, worktree, "approved", &payload, &now, &now)
            .await
            .unwrap();
        let plan = PipelinePlan {
            plan_id: plan_id.into(),
            plan_version: 1,
            repo_key: repo.into(),
            task_id: task_id.into(),
            worktree_path: worktree.into(),
            worktree_identity: format!("id-{worktree}"),
            execution_json: json!({ "taskRevision": 1, "options": { "priority": 0 } }).to_string(),
            paused: false,
        };
        let steps = vec![PipelineStep {
            id: "build".into(),
            engine: "codex".into(),
            writes: true,
            dependencies: vec![],
            state: PipelineRunState::Queued,
        }];
        assert!(store.enqueue_pipeline(&plan, &steps).await.unwrap());
    }

    struct PermittedLeadEnqueue<'a> {
        repo: &'a str,
        project_root: &'a str,
        proposal_id: &'a str,
        task_id: &'a str,
        plan_id: &'a str,
        worktree: &'a str,
        worktree_identity: &'a str,
        engine: &'a str,
    }

    async fn claim_bind_and_enqueue_lead_task(
        store: &LocalSnapshotStore,
        spec: &PermittedLeadEnqueue<'_>,
    ) {
        let claimed = store
            .claim_lead(spec.repo, spec.proposal_id, "worker-1", false)
            .await
            .unwrap();
        let bound = store
            .bind_lead(spec.repo, &claimed, spec.worktree, spec.worktree_identity)
            .await
            .unwrap();
        assert_eq!(bound["deviceWorktreePath"], spec.worktree);

        let now = Utc::now().to_rfc3339();
        let plan_doc = json!({
            "id": spec.plan_id,
            "repoKey": spec.repo,
            "taskId": spec.task_id,
            "worktreePath": spec.worktree,
            "version": 1,
            "approvedVersion": 1,
            "approved": true,
            "status": "in_progress",
            "autonomyLevel": "L3",
            "createdAt": now,
            "updatedAt": now,
        });
        store
            .upsert_orchestrator_plan(
                spec.plan_id,
                spec.repo,
                spec.worktree,
                "in_progress",
                &plan_doc.to_string(),
                &now,
                &now,
            )
            .await
            .unwrap();
        let lead_run_id = claimed.run.unwrap();
        let criteria: Vec<&str> = bound["acceptanceCriteria"]
            .as_str()
            .unwrap()
            .lines()
            .collect();
        let exec_json = json!({
            "taskRevision": 1,
            "projectPath": spec.project_root,
            "taskGoal": bound["goal"],
            "criteria": criteria,
            "turnV2": { "leadRunId": lead_run_id, "autonomyLevel": "L3" },
            "options": bound["options"],
            "policy": { "revision": 0, "rollout": "observe" }
        })
        .to_string();
        let enqueued = store
            .enqueue_pipeline(
                &PipelinePlan {
                    plan_id: spec.plan_id.into(),
                    plan_version: 1,
                    repo_key: spec.repo.into(),
                    task_id: spec.task_id.into(),
                    worktree_path: spec.worktree.into(),
                    worktree_identity: spec.worktree_identity.into(),
                    execution_json: exec_json,
                    paused: false,
                },
                &[PipelineStep {
                    id: "write".into(),
                    engine: spec.engine.into(),
                    writes: true,
                    dependencies: vec![],
                    state: PipelineRunState::Queued,
                }],
            )
            .await
            .unwrap();
        assert!(enqueued);
        let permit_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM local_lead_permits WHERE repo = ?1 AND task_id = ?2 AND plan = ?3",
        )
        .bind(spec.repo)
        .bind(spec.task_id)
        .bind(spec.plan_id)
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert_eq!(permit_count, 1);
    }

    #[tokio::test]
    async fn migrates_v16_to_v17_tracks_storage_usage_and_clears_on_factory_reset() {
        let dir = std::env::temp_dir().join(format!("nodal-ms-mig-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("store.sqlite3");
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(&db)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
        sqlx::query("PRAGMA user_version = 16")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;

        let store = LocalSnapshotStore::open_path(&db).await.unwrap();
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        assert_eq!(version, crate::LOCAL_SCHEMA_VERSION);

        let before = store.storage_usage().await.unwrap();
        let graph = store
            .save_milestone_draft(&draft_input(
                "repo-mig",
                "V1.1",
                vec![task_input("A", true), task_input("B", true)],
                vec![dep_input("A", "B", "artifact_ready")],
            ))
            .await
            .unwrap();
        assert_eq!(graph.summary.status, "draft");

        // Ensure milestone data stays purely in local_* tables, never workspace_records.
        let ws_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM workspace_records")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        assert_eq!(ws_count, 0);

        let after = store.storage_usage().await.unwrap();
        assert!(after.semantic_bytes > before.semantic_bytes);

        store.factory_reset().await.unwrap();
        assert!(store.list_milestones("repo-mig").await.unwrap().is_empty());
        store.close().await;
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn rejects_cycles_with_path_missing_nodes_duplicates_and_cross_project_edges() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

        // Cycle A -> B -> C -> A
        let cycle_err = store
            .save_milestone_draft(&draft_input(
                "repo-dag",
                "V1.1",
                vec![
                    task_input("A", true),
                    task_input("B", true),
                    task_input("C", true),
                ],
                vec![
                    dep_input("A", "B", "artifact_ready"),
                    dep_input("B", "C", "artifact_ready"),
                    dep_input("C", "A", "artifact_ready"),
                ],
            ))
            .await
            .unwrap_err()
            .to_string();
        assert!(cycle_err.contains("dependency_cycle::"));
        assert!(cycle_err.contains("A -> B -> C -> A"));

        // Self-loop
        let self_err = store
            .save_milestone_draft(&draft_input(
                "repo-dag",
                "V1.1",
                vec![task_input("A", true)],
                vec![dep_input("A", "A", "artifact_ready")],
            ))
            .await
            .unwrap_err()
            .to_string();
        assert!(self_err.contains("dependency_cycle::"));

        // Missing node
        let missing_err = store
            .save_milestone_draft(&draft_input(
                "repo-dag",
                "V1.1",
                vec![task_input("A", true)],
                vec![dep_input("A", "Z", "artifact_ready")],
            ))
            .await
            .unwrap_err()
            .to_string();
        assert!(missing_err.contains("missing_dependency_node::"));

        // Duplicate edge
        let dup_err = store
            .save_milestone_draft(&draft_input(
                "repo-dag",
                "V1.1",
                vec![task_input("A", true), task_input("B", true)],
                vec![
                    dep_input("A", "B", "artifact_ready"),
                    dep_input("A", "B", "evidence_ready"),
                ],
            ))
            .await
            .unwrap_err()
            .to_string();
        assert!(dup_err.contains("duplicate_dependency::"));

        // Cross-project edge
        let mut cross_dep = dep_input("A", "B", "artifact_ready");
        cross_dep.repo_key = Some("other-repo".into());
        let cross_err = store
            .save_milestone_draft(&draft_input(
                "repo-dag",
                "V1.1",
                vec![task_input("A", true), task_input("B", true)],
                vec![cross_dep],
            ))
            .await
            .unwrap_err()
            .to_string();
        assert!(cross_err.contains("cross_project_dependency::"));
    }

    #[tokio::test]
    async fn cas_prevents_concurrent_opposite_edges_forming_cycle() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let initial = store
            .save_milestone_draft(&draft_input(
                "repo-cas",
                "V1.1",
                vec![task_input("A", true), task_input("B", true)],
                vec![],
            ))
            .await
            .unwrap();
        assert_eq!(initial.milestone.graph_revision, 1);

        // Writer 1 reads rev 1 and adds A -> B.
        let mut writer1 = draft_input(
            "repo-cas",
            "V1.1",
            vec![task_input("A", true), task_input("B", true)],
            vec![dep_input("A", "B", "artifact_ready")],
        );
        writer1.id = Some(initial.milestone.id.clone());
        writer1.expected_graph_revision = Some(1);
        let updated = store.save_milestone_draft(&writer1).await.unwrap();
        assert_eq!(updated.milestone.graph_revision, 2);

        // Writer 2 also read rev 1 and tries to add B -> A -> rejected by CAS.
        let mut writer2 = draft_input(
            "repo-cas",
            "V1.1",
            vec![task_input("A", true), task_input("B", true)],
            vec![dep_input("B", "A", "artifact_ready")],
        );
        writer2.id = Some(initial.milestone.id.clone());
        writer2.expected_graph_revision = Some(1);
        let cas_err = store
            .save_milestone_draft(&writer2)
            .await
            .unwrap_err()
            .to_string();
        assert!(cas_err.contains("cas_conflict::"));

        // Writer 2 reloads rev 2 (which already has A -> B) and tries to add B -> A -> cycle rejected.
        writer2.expected_graph_revision = Some(2);
        writer2
            .dependencies
            .push(dep_input("A", "B", "artifact_ready"));
        let cycle_err = store
            .save_milestone_draft(&writer2)
            .await
            .unwrap_err()
            .to_string();
        assert!(cycle_err.contains("dependency_cycle::"));
    }

    #[test]
    fn randomized_dags_match_reference_topological_sort() {
        // Deterministic LCG for reproducible random DAG property verification.
        let mut seed: u64 = 0x5EED_CAFE_1234_5678;
        let mut next_u64 = || {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            seed
        };

        for trial in 0..40_usize {
            let n = 5 + (trial % 12);
            let nodes: Vec<String> = (0..n).map(|i| format!("N{i:02}")).collect();
            let mut edges = Vec::new();
            let mut raw_edges = Vec::new();
            for i in 0..n {
                for j in (i + 1)..n {
                    if (next_u64() % 100) < 30 {
                        edges.push(dep_input(&nodes[i], &nodes[j], "artifact_ready"));
                        raw_edges.push((nodes[i].clone(), nodes[j].clone()));
                    }
                }
            }
            let topo = validate_dag_and_toposort("repo-rand", &nodes, &edges).unwrap();
            assert_eq!(topo.len(), n);

            // Reference verification: every directed edge u -> v must have pos(u) < pos(v).
            let pos: BTreeMap<&str, usize> = topo
                .iter()
                .enumerate()
                .map(|(idx, key)| (key.as_str(), idx))
                .collect();
            for (u, v) in &raw_edges {
                assert!(
                    pos[u.as_str()] < pos[v.as_str()],
                    "trial {trial}: violated topological order for {u} -> {v}"
                );
            }

            // Inject a back-edge if at least one forward edge exists and verify cycle detection.
            if let Some((u, v)) = raw_edges.first() {
                let mut cyclic = edges.clone();
                cyclic.push(dep_input(v, u, "artifact_ready"));
                let err = validate_dag_and_toposort("repo-rand", &nodes, &cyclic)
                    .unwrap_err()
                    .to_string();
                assert!(err.contains("dependency_cycle::"));
            }
        }
    }

    #[tokio::test]
    async fn multi_version_authorization_isolates_v1_1_from_v1_2_and_blocks_unaccepted_predecessor()
    {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let v1_1 = store
            .save_milestone_draft(&draft_input(
                "repo-mv",
                "V1.1",
                vec![task_input("A", true)],
                vec![],
            ))
            .await
            .unwrap();
        let v1_2 = store
            .save_milestone_draft(&draft_input(
                "repo-mv",
                "V1.2",
                vec![task_input("X", true)],
                vec![],
            ))
            .await
            .unwrap();

        let auth_1_1 = store
            .authorize_milestone(&AuthorizeMilestoneInput {
                repo_key: "repo-mv".into(),
                milestone_id: v1_1.milestone.id.clone(),
                expected_graph_revision: 1,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                base_commit: None,
                commit_policy: None,
                task_keys: None,
            })
            .await
            .unwrap();
        assert_eq!(auth_1_1.milestone.authorized_revision, Some(1));

        // V1.2 must remain untouched draft.
        let reloaded_1_2 = store
            .get_milestone_graph("repo-mv", &v1_2.milestone.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reloaded_1_2.milestone.authorized_revision, None);
        assert_eq!(reloaded_1_2.summary.status, "draft");

        // V1.3 pointing to unaccepted V1.1 as predecessor cannot be authorized.
        let mut v1_3_input = draft_input("repo-mv", "V1.3", vec![task_input("Y", true)], vec![]);
        v1_3_input.predecessor_milestone_id = Some(v1_1.milestone.id.clone());
        let v1_3 = store.save_milestone_draft(&v1_3_input).await.unwrap();
        let err = store
            .authorize_milestone(&AuthorizeMilestoneInput {
                repo_key: "repo-mv".into(),
                milestone_id: v1_3.milestone.id,
                expected_graph_revision: 1,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                base_commit: None,
                commit_policy: None,
                task_keys: None,
            })
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("predecessor_not_accepted::"));
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn claim_and_start_enforce_dependency_gate_toctou_and_capacity_serial_vs_parallel() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-gate";
        let draft = store
            .save_milestone_draft(&draft_input(
                repo,
                "V1.1",
                vec![
                    task_input("A", true),
                    task_input("B", true),
                    task_input("C", true),
                ],
                vec![dep_input("A", "B", "artifact_ready")],
            ))
            .await
            .unwrap();
        store
            .authorize_milestone(&AuthorizeMilestoneInput {
                repo_key: repo.into(),
                milestone_id: draft.milestone.id.clone(),
                expected_graph_revision: 1,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                base_commit: None,
                commit_policy: None,
                task_keys: None,
            })
            .await
            .unwrap();

        // Bind milestone tasks A, B, C + standalone task S.
        for (key, tid, pid, wt) in [
            ("A", "task-a", "plan-a", "/tmp/wt-a"),
            ("B", "task-b", "plan-b", "/tmp/wt-b"),
            ("C", "task-c", "plan-c", "/tmp/wt-c"),
        ] {
            store
                .bind_milestone_task_execution(
                    repo,
                    &draft.milestone.id,
                    key,
                    tid,
                    1,
                    None,
                    Some(pid),
                    Some(1),
                    None,
                )
                .await
                .unwrap();
            setup_approved_task_plan(&store, repo, tid, pid, wt).await;
        }
        setup_approved_task_plan(&store, repo, "task-standalone", "plan-s", "/tmp/wt-s").await;

        // With capacity = 2: A and C can claim in parallel, B CANNOT claim while A is unverified.
        let limits_cap2 = PipelineClaimLimits {
            project: 2,
            engine: 2,
            lease_ms: 30_000,
        };
        let first = store
            .claim_pipeline_run("codex", limits_cap2)
            .await
            .unwrap()
            .unwrap();
        let second = store
            .claim_pipeline_run("codex", limits_cap2)
            .await
            .unwrap()
            .unwrap();
        assert_ne!(first.plan_id, "plan-b");
        assert_ne!(second.plan_id, "plan-b");

        // Complete A and record its verified artifact; release C too.
        assert!(
            store
                .start_pipeline_run(&first.id, first.lease_token.as_deref().unwrap(), "{}", 4)
                .await
                .unwrap()
        );
        assert!(
            store
                .finish_pipeline_run(
                    &first.id,
                    first.lease_token.as_deref().unwrap(),
                    PipelineOutcome::Completed,
                    "{}"
                )
                .await
                .unwrap()
        );
        assert!(
            store
                .start_pipeline_run(&second.id, second.lease_token.as_deref().unwrap(), "{}", 4)
                .await
                .unwrap()
        );
        assert!(
            store
                .finish_pipeline_run(
                    &second.id,
                    second.lease_token.as_deref().unwrap(),
                    PipelineOutcome::Completed,
                    "{}"
                )
                .await
                .unwrap()
        );

        // Drain standalone S too so only B remains queued.
        if let Some(third) = store
            .claim_pipeline_run("codex", limits_cap2)
            .await
            .unwrap()
        {
            assert_eq!(third.plan_id, "plan-s");
            assert!(
                store
                    .start_pipeline_run(&third.id, third.lease_token.as_deref().unwrap(), "{}", 4)
                    .await
                    .unwrap()
            );
            assert!(
                store
                    .finish_pipeline_run(
                        &third.id,
                        third.lease_token.as_deref().unwrap(),
                        PipelineOutcome::Completed,
                        "{}"
                    )
                    .await
                    .unwrap()
            );
        }

        // Before A's verified artifact is recorded, B STILL cannot be claimed (even though A's run completed — manual archive/no artifact cannot satisfy!).
        assert!(
            store
                .claim_pipeline_run("codex", limits_cap2)
                .await
                .unwrap()
                .is_none()
        );

        // Record A's verified handoff artifact.
        store
            .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                repo_key: repo.into(),
                milestone_id: draft.milestone.id.clone(),
                task_key: "A".into(),
                task_id: "task-a".into(),
                task_revision: 1,
                plan_id: Some("plan-a".into()),
                plan_version: Some(1),
                base_commit: "a".repeat(40),
                commit_oid: None,
                source_fingerprint: "fp-a".into(),
                source_worktree_path: None,
                content_digest: "digest-a-1".into(),
                manifest_json: "{}".into(),
                patch_text: String::new(),
                dedup_sources: vec![],
                expected_upstream_digests: BTreeMap::new(),
            })
            .await
            .unwrap();

        // Now B can be claimed!
        let claimed_b = store
            .claim_pipeline_run("codex", limits_cap2)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(claimed_b.plan_id, "plan-b");
        let lease_b = claimed_b.lease_token.clone().unwrap();

        // TOCTOU check: upstream A is invalidated AFTER B was claimed, BEFORE B calls start_pipeline_run.
        let affected = store
            .invalidate_milestone_task(repo, "task-a", "upstream_rework")
            .await
            .unwrap();
        assert_eq!(affected, vec!["B".to_owned()]);
        assert!(
            !store
                .start_pipeline_run(&claimed_b.id, &lease_b, "{}", 4)
                .await
                .unwrap(),
            "start_pipeline_run must reject B after upstream invalidation"
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn upstream_invalidation_isolates_late_result_and_preserves_independent_branch() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-rev";
        let draft = store
            .save_milestone_draft(&draft_input(
                repo,
                "V1.1",
                vec![
                    task_input("A", true),
                    task_input("B", true),
                    task_input("C", true),
                ],
                vec![dep_input("A", "B", "artifact_ready")],
            ))
            .await
            .unwrap();
        store
            .authorize_milestone(&AuthorizeMilestoneInput {
                repo_key: repo.into(),
                milestone_id: draft.milestone.id.clone(),
                expected_graph_revision: 1,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                base_commit: None,
                commit_policy: None,
                task_keys: None,
            })
            .await
            .unwrap();

        for (key, tid, pid) in [
            ("A", "task-a", "plan-a"),
            ("B", "task-b", "plan-b"),
            ("C", "task-c", "plan-c"),
        ] {
            store
                .bind_milestone_task_execution(
                    repo,
                    &draft.milestone.id,
                    key,
                    tid,
                    1,
                    None,
                    Some(pid),
                    Some(1),
                    None,
                )
                .await
                .unwrap();
        }

        // Verify A so B can run alongside independent C.
        store
            .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                repo_key: repo.into(),
                milestone_id: draft.milestone.id.clone(),
                task_key: "A".into(),
                task_id: "task-a".into(),
                task_revision: 1,
                plan_id: Some("plan-a".into()),
                plan_version: Some(1),
                base_commit: "a".repeat(40),
                commit_oid: None,
                source_fingerprint: "fp-a".into(),
                source_worktree_path: None,
                content_digest: "digest-a".into(),
                manifest_json: "{}".into(),
                patch_text: String::new(),
                dedup_sources: vec![],
                expected_upstream_digests: BTreeMap::new(),
            })
            .await
            .unwrap();

        setup_approved_task_plan(&store, repo, "task-b", "plan-b", "/tmp/rev-b").await;
        setup_approved_task_plan(&store, repo, "task-c", "plan-c", "/tmp/rev-c").await;

        let limits = PipelineClaimLimits {
            project: 4,
            engine: 4,
            lease_ms: 30_000,
        };
        let run1 = store
            .claim_pipeline_run("codex", limits)
            .await
            .unwrap()
            .unwrap();
        let run2 = store
            .claim_pipeline_run("codex", limits)
            .await
            .unwrap()
            .unwrap();
        let (run_b, run_c) = if run1.plan_id == "plan-b" {
            (run1, run2)
        } else {
            (run2, run1)
        };
        assert!(
            store
                .start_pipeline_run(&run_b.id, run_b.lease_token.as_deref().unwrap(), "{}", 4)
                .await
                .unwrap()
        );
        assert!(
            store
                .start_pipeline_run(&run_c.id, run_c.lease_token.as_deref().unwrap(), "{}", 4)
                .await
                .unwrap()
        );

        // Invalidate upstream A while B and C are both running.
        store
            .invalidate_milestone_task(repo, "task-a", "upstream_changed")
            .await
            .unwrap();

        // B has cancel_requested=1 so its late completion becomes cancelled (never corrupts state).
        assert!(
            store
                .finish_pipeline_run(
                    &run_b.id,
                    run_b.lease_token.as_deref().unwrap(),
                    PipelineOutcome::Completed,
                    "{\"status\":\"completed\"}",
                )
                .await
                .unwrap()
        );
        let b_after = store
            .get_pipeline_run(repo, &run_b.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(b_after.state, PipelineRunState::Cancelled);

        // Independent branch C is unaffected and completes cleanly!
        assert!(
            store
                .finish_pipeline_run(
                    &run_c.id,
                    run_c.lease_token.as_deref().unwrap(),
                    PipelineOutcome::Completed,
                    "{\"status\":\"completed\"}",
                )
                .await
                .unwrap()
        );
        let c_after = store
            .get_pipeline_run(repo, &run_c.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(c_after.state, PipelineRunState::Completed);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn pause_cancel_freeze_and_lru_protection_work_together() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-lru";
        let draft = store
            .save_milestone_draft(&draft_input(
                repo,
                "V1.1",
                vec![
                    task_input("A", true),
                    task_input("B", true),
                    task_input("OPT", false),
                ],
                vec![dep_input("A", "B", "artifact_ready")],
            ))
            .await
            .unwrap();
        let auth = store
            .authorize_milestone(&AuthorizeMilestoneInput {
                repo_key: repo.into(),
                milestone_id: draft.milestone.id.clone(),
                expected_graph_revision: 1,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                base_commit: None,
                commit_policy: None,
                task_keys: None,
            })
            .await
            .unwrap();

        // Deleting required task A must fail; deleting optional task OPT succeeds.
        assert!(
            store
                .delete_optional_milestone_task(repo, &auth.milestone.id, "A", 1)
                .await
                .is_err()
        );
        let after_del = store
            .delete_optional_milestone_task(repo, &auth.milestone.id, "OPT", 1)
            .await
            .unwrap();
        assert_eq!(after_del.tasks.len(), 2);

        // Bind plan-ms-a and artifact-ms-a to active milestone task A, then exceed LRU (>55 plans & >55 artifacts).
        store
            .bind_milestone_task_execution(
                repo,
                &auth.milestone.id,
                "A",
                "task-a",
                1,
                None,
                Some("plan-ms-a"),
                Some(1),
                None,
            )
            .await
            .unwrap();
        let old_ts = "2025-01-01T00:00:00Z";
        store
            .upsert_orchestrator_plan(
                "plan-ms-a",
                repo,
                "/tmp/ms-a",
                "accepted",
                &json!({"id":"plan-ms-a","version":1,"updatedAt":old_ts}).to_string(),
                old_ts,
                old_ts,
            )
            .await
            .unwrap();
        store
            .upsert_orchestrator_artifact(
                "art-ms-a",
                repo,
                Some("plan-ms-a"),
                Some("review"),
                "del-ms-a",
                "{\"verdict\":\"APPROVE\"}",
                old_ts,
            )
            .await
            .unwrap();

        let now = Utc::now().to_rfc3339();
        for i in 0..56_usize {
            let pid = format!("unrelated-plan-{i:03}");
            let aid = format!("unrelated-art-{i:03}");
            store
                .upsert_orchestrator_plan(
                    &pid,
                    repo,
                    "/tmp/other",
                    "accepted",
                    &json!({"id":pid,"version":1,"updatedAt":now}).to_string(),
                    &now,
                    &now,
                )
                .await
                .unwrap();
            store
                .upsert_orchestrator_artifact(&aid, repo, Some(&pid), None, &aid, "{}", &now)
                .await
                .unwrap();
        }
        // Protected by active milestone despite being older than 55 newer rows & older than 30 days!
        assert!(
            store
                .get_orchestrator_plan("plan-ms-a")
                .await
                .unwrap()
                .is_some()
        );
        assert!(
            store
                .get_orchestrator_artifact("art-ms-a")
                .await
                .unwrap()
                .is_some()
        );

        // Verify A, then cancel milestone -> A stays verified, B is cancelled!
        store
            .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                repo_key: repo.into(),
                milestone_id: auth.milestone.id.clone(),
                task_key: "A".into(),
                task_id: "task-a".into(),
                task_revision: 1,
                plan_id: Some("plan-ms-a".into()),
                plan_version: Some(1),
                base_commit: "a".repeat(40),
                commit_oid: None,
                source_fingerprint: "fp-a".into(),
                source_worktree_path: None,
                content_digest: "digest-a".into(),
                manifest_json: "{}".into(),
                patch_text: String::new(),
                dedup_sources: vec![],
                expected_upstream_digests: BTreeMap::new(),
            })
            .await
            .unwrap();
        let paused = store
            .set_milestone_paused(repo, &auth.milestone.id, true)
            .await
            .unwrap();
        assert_eq!(paused.summary.status, "paused_or_cancelled");
        let cancelled = store
            .cancel_milestone(repo, &auth.milestone.id)
            .await
            .unwrap();
        assert_eq!(cancelled.summary.status, "paused_or_cancelled");
        assert_eq!(
            cancelled
                .tasks
                .iter()
                .find(|t| t.task_key == "A")
                .unwrap()
                .state,
            "verified"
        );
        assert_eq!(
            cancelled
                .tasks
                .iter()
                .find(|t| t.task_key == "B")
                .unwrap()
                .state,
            "cancelled"
        );
        // Resuming a cancelled milestone is rejected.
        assert!(
            store
                .set_milestone_paused(repo, &auth.milestone.id, false)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn atomic_dual_window_authorization_lead_permits_and_stale_write_rejection() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-atomic";
        let parent_topic = Uuid::new_v4().to_string();

        let mut d1 = draft_input(
            repo,
            "V1.1",
            vec![task_input("A", true), task_input("B", true)],
            vec![dep_input("A", "B", "artifact_ready")],
        );
        d1.parent_topic.clone_from(&parent_topic);
        let v1_1 = store.save_milestone_draft(&d1).await.unwrap();

        let mut d2 = draft_input(repo, "V1.2", vec![task_input("C", true)], vec![]);
        d2.parent_topic = parent_topic;
        let v1_2 = store.save_milestone_draft(&d2).await.unwrap();

        let input = AuthorizeMilestoneAtomicInput {
            repo_key: repo.into(),
            project_root: "/tmp/demo-project".into(),
            milestone_id: v1_1.milestone.id.clone(),
            expected_graph_revision: 1,
            authorized_turn_id: None,
            level: "L3".into(),
            policy_revision: 0,
            budget: 2,
            collaboration_json: Some(
                json!({
                    "developer": {"engine": "claude_code", "model": "sonnet"},
                    "reviewer": {"engine": "codex", "model": "gpt-5.4"}
                })
                .to_string(),
            ),
            verified_base_commit: "a".repeat(40),
            verified_workspace_fingerprint: "fp-base".into(),
            commit_policy: Some("no_commit".into()),
            cross_engine_recovery: false,
            online_dependencies: false,
            task_keys: None,
            request_hash: "req-hash-v1-1".into(),
        };

        // Concurrent dual-window authorization of V1.1 -> exactly 1 local_lead_request per task,
        // V1.2 untouched draft!
        let (r1, r2) = tokio::join!(
            store.authorize_milestone_atomic(&input),
            store.authorize_milestone_atomic(&input),
        );
        let a1 = r1.unwrap();
        let a2 = r2.unwrap();
        assert_eq!(a1.authorized_tasks.len(), 2);
        assert_eq!(a2.authorized_tasks.len(), 2);
        assert_eq!(
            a1.authorized_tasks[0].task_id,
            a2.authorized_tasks[0].task_id
        );
        assert_ne!(
            a1.authorized_tasks[0].replayed,
            a2.authorized_tasks[0].replayed
        );

        let lead_reqs = store.lead_requests(repo).await.unwrap();
        assert_eq!(lead_reqs.len(), 2);
        assert!(lead_reqs.iter().all(|r| r.task_id.starts_with("lead-")));
        let v1_2_check = store
            .get_milestone_graph(repo, &v1_2.milestone.id)
            .await
            .unwrap()
            .unwrap();
        assert!(v1_2_check.milestone.authorized_revision.is_none());
        assert_eq!(v1_2_check.tasks[0].state, "draft");

        // Sync-safety: agent_task workspace_records must NOT carry local worktree paths, tickets, or proofs.
        let ws_tasks = store
            .list_workspace_records(Some("agent_task"), Some(repo), false)
            .await
            .unwrap();
        assert_eq!(ws_tasks.len(), 2);
        for rec in &ws_tasks {
            let payload: Value = serde_json::from_str(&rec.payload_json).unwrap();
            assert!(payload["deviceWorktreePath"].is_null());
            assert!(payload.get("ticket").is_none());
            assert!(payload.get("proof").is_none());
            assert_eq!(payload["options"]["confirmEach"], false);
        }

        // Claim gating: B cannot be claimed while A is unverified; A can be claimed & bound to permit!
        let rec_a = a1
            .authorized_tasks
            .iter()
            .find(|t| t.task_key == "A")
            .unwrap();
        let rec_b = a1
            .authorized_tasks
            .iter()
            .find(|t| t.task_key == "B")
            .unwrap();
        assert!(
            store
                .claim_lead(repo, &rec_b.proposal_id, "worker-1", false)
                .await
                .is_err()
        );
        claim_bind_and_enqueue_lead_task(
            &store,
            &PermittedLeadEnqueue {
                repo,
                project_root: "/tmp/demo-project",
                proposal_id: &rec_a.proposal_id,
                task_id: &rec_a.task_id,
                plan_id: "plan-a",
                worktree: "/tmp/wt-a",
                worktree_identity: "ident-a",
                engine: "claude_code",
            },
        )
        .await;

        let claimed_run = store
            .claim_pipeline_run(
                "claude_code",
                PipelineClaimLimits {
                    project: 2,
                    engine: 2,
                    lease_ms: 30_000,
                },
            )
            .await
            .unwrap()
            .expect("permitted milestone task run should be claimed");
        let started = store
            .start_pipeline_run(
                &claimed_run.id,
                claimed_run.lease_token.as_deref().unwrap(),
                r#"{"checkout":{"fingerprint":"fp-a"}}"#,
                4,
            )
            .await
            .unwrap();
        assert!(started);

        // Late/stale artifact write with wrong task_revision MUST be rejected!
        assert!(
            store
                .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                    repo_key: repo.into(),
                    milestone_id: v1_1.milestone.id.clone(),
                    task_key: "A".into(),
                    task_id: rec_a.task_id.clone(),
                    task_revision: 99,
                    plan_id: Some("plan-a".into()),
                    plan_version: Some(1),
                    base_commit: "a".repeat(40),
                    commit_oid: None,
                    source_fingerprint: "fp-a".into(),
                    source_worktree_path: None,
                    content_digest: "digest-stale".into(),
                    manifest_json: "{}".into(),
                    patch_text: String::new(),
                    dedup_sources: vec![],
                    expected_upstream_digests: BTreeMap::new(),
                })
                .await
                .is_err()
        );

        // Simulated inbound sync tampering of B's workspace_record payload MUST fail bind_lead!
        store
            .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                repo_key: repo.into(),
                milestone_id: v1_1.milestone.id.clone(),
                task_key: "A".into(),
                task_id: rec_a.task_id.clone(),
                task_revision: 1,
                plan_id: Some("plan-a".into()),
                plan_version: Some(1),
                base_commit: "a".repeat(40),
                commit_oid: None,
                source_fingerprint: "fp-a".into(),
                source_worktree_path: None,
                content_digest: "digest-a-v1".into(),
                manifest_json: "{}".into(),
                patch_text: String::new(),
                dedup_sources: vec![],
                expected_upstream_digests: BTreeMap::new(),
            })
            .await
            .unwrap();
        // Complete A's started run so B's claim_lead gate opens.
        store
            .finish_pipeline_run_with_recovery(
                &claimed_run.id,
                claimed_run.lease_token.as_deref().unwrap(),
                PipelineOutcome::Completed,
                "{}",
                None,
                None,
            )
            .await
            .unwrap();
        let claimed_b = store
            .claim_lead(repo, &rec_b.proposal_id, "worker-1", false)
            .await
            .unwrap();
        // Tamper B's synced agent_task record to simulate malicious/drifted inbound sync!
        store
            .upsert_workspace_record(&crate::UpsertWorkspaceRecord {
                id: None,
                entity_type: "agent_task".into(),
                scope_key: repo.into(),
                record_key: rec_b.task_id.clone(),
                workspace_id: Some("personal".into()),
                owner_id: None,
                visibility: Some("personal".into()),
                status: Some("open".into()),
                payload_json: json!({"id": rec_b.task_id, "goal": "TAMPERED"}).to_string(),
                external_ref_json: None,
            })
            .await
            .unwrap();
        assert!(
            store
                .bind_lead(repo, &claimed_b, "/tmp/wt-b", "ident-b")
                .await
                .is_err()
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn authorized_graph_immutability_optional_tombstone_incremental_auth_and_candidate_experience()
     {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-lock-r4";
        let parent_topic = Uuid::new_v4().to_string();

        let mut d = draft_input(
            repo,
            "V1.1",
            vec![
                task_input("A", true),
                task_input("B", true),
                task_input("OPT", false),
            ],
            vec![dep_input("A", "B", "artifact_ready")],
        );
        d.parent_topic = parent_topic;
        let saved = store.save_milestone_draft(&d).await.unwrap();
        let ms_id = saved.milestone.id.clone();

        let team_1 = json!({
            "developer": {"engine": "claude_code", "model": "sonnet"},
            "reviewer": {"engine": "codex", "model": "gpt-5.4"}
        })
        .to_string();
        let team_2 = json!({
            "developer": {"engine": "codex", "model": "gpt-5.4"},
            "reviewer": {"engine": "claude_code", "model": "sonnet"}
        })
        .to_string();

        let base_input = |keys: Option<Vec<String>>, hash: &str| AuthorizeMilestoneAtomicInput {
            repo_key: repo.into(),
            project_root: "/tmp/demo-r4".into(),
            milestone_id: ms_id.clone(),
            expected_graph_revision: 1,
            authorized_turn_id: None,
            level: "L3".into(),
            policy_revision: 0,
            budget: 2,
            collaboration_json: Some(team_1.clone()),
            verified_base_commit: "a".repeat(40),
            verified_workspace_fingerprint: "fp-base".into(),
            commit_policy: Some("no_commit".into()),
            cross_engine_recovery: false,
            online_dependencies: false,
            task_keys: keys,
            request_hash: hash.into(),
        };

        // 1. Empty taskKeys array MUST be rejected (never silently authorizes all tasks!).
        let empty_err = store
            .authorize_milestone_atomic(&base_input(Some(vec![]), "h-empty"))
            .await
            .unwrap_err()
            .to_string();
        assert!(empty_err.contains("empty_task_keys::"));

        // 2. Authorize ONLY task A first, then authorize OPT with identical terms.
        let auth_a = store
            .authorize_milestone_atomic(&base_input(Some(vec!["A".into()]), "h-a"))
            .await
            .unwrap();
        assert_eq!(auth_a.authorized_tasks.len(), 1);
        let auth_opt = store
            .authorize_milestone_atomic(&base_input(Some(vec!["OPT".into()]), "h-opt"))
            .await
            .unwrap();
        let opt_task_id = auth_opt.authorized_tasks[0].task_id.clone();
        let opt_proposal_id = auth_opt.authorized_tasks[0].proposal_id.clone();

        // 3. Authorizing B with DIFFERENT team/budget/commit_policy/base MUST be rejected!
        let mut diff_team = base_input(Some(vec!["B".into()]), "h-b-team");
        diff_team.collaboration_json = Some(team_2);
        assert!(
            store
                .authorize_milestone_atomic(&diff_team)
                .await
                .unwrap_err()
                .to_string()
                .contains("authorization_terms_mismatch::")
        );
        let mut diff_budget = base_input(Some(vec!["B".into()]), "h-b-budget");
        diff_budget.budget = 4;
        assert!(
            store
                .authorize_milestone_atomic(&diff_budget)
                .await
                .unwrap_err()
                .to_string()
                .contains("authorization_terms_mismatch::")
        );
        let mut diff_policy = base_input(Some(vec!["B".into()]), "h-b-commit");
        diff_policy.commit_policy = Some("allow_commit".into());
        assert!(
            store
                .authorize_milestone_atomic(&diff_policy)
                .await
                .unwrap_err()
                .to_string()
                .contains("authorization_terms_mismatch::")
        );
        // Authorizing B with EXACT locked terms succeeds!
        let auth_b = store
            .authorize_milestone_atomic(&base_input(Some(vec!["B".into()]), "h-b-ok"))
            .await
            .unwrap();
        assert_eq!(auth_b.authorized_tasks.len(), 1);

        // 4. In-place save_milestone_draft after authorization (deleting A->B, switching commit_policy,
        // or downgrading required A) MUST be strictly rejected!
        let mut mutate = d;
        mutate.id = Some(ms_id.clone());
        mutate.expected_graph_revision = Some(1);
        mutate.dependencies.clear();
        mutate.commit_policy = "allow_commit".into();
        mutate.tasks[0].required = false;
        assert!(
            store
                .save_milestone_draft(&mutate)
                .await
                .unwrap_err()
                .to_string()
                .contains("milestone_already_authorized::")
        );

        // 5. Removing authorized optional task OPT with real permitted lead plan + queued run MUST
        // drain requests, permits, and runs while retaining a cancelled tombstone so OPT NEVER
        // escapes NOT EXISTS as a standalone task!
        claim_bind_and_enqueue_lead_task(
            &store,
            &PermittedLeadEnqueue {
                repo,
                project_root: "/tmp/demo-r4",
                proposal_id: &opt_proposal_id,
                task_id: &opt_task_id,
                plan_id: "plan-opt",
                worktree: "/tmp/wt-opt",
                worktree_identity: "ident-opt",
                engine: "claude_code",
            },
        )
        .await;
        let after_opt_del = store
            .delete_optional_milestone_task(repo, &ms_id, "OPT", 1)
            .await
            .unwrap();
        let opt_row = after_opt_del
            .tasks
            .iter()
            .find(|t| t.task_key == "OPT")
            .expect("bound optional task retains cancelled tombstone");
        assert_eq!(opt_row.state, "cancelled");
        let opt_permits_after: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM local_lead_permits WHERE repo = ?1 AND task_id = ?2",
        )
        .bind(repo)
        .bind(&opt_task_id)
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert_eq!(opt_permits_after, 0);
        assert!(
            store
                .claim_lead(repo, &opt_proposal_id, "worker-opt", false)
                .await
                .is_err()
        );
        assert!(
            store
                .claim_pipeline_run(
                    "claude_code",
                    PipelineClaimLimits {
                        project: 4,
                        engine: 4,
                        lease_ms: 30_000,
                    },
                )
                .await
                .unwrap()
                .is_none(),
            "removed optional task must NOT escape as a claimable standalone run"
        );

        // 6. Verify required tasks A & B, save integration Build #1 -> defaults to awaiting_experience,
        // accept Build #1 bound to exact candidate -> save Build #2 automatically revokes acceptance,
        // and stale Build #1 acceptance against Build #2 is strictly rejected!
        let tid_a = auth_a.authorized_tasks[0].task_id.clone();
        let tid_b = auth_b.authorized_tasks[0].task_id.clone();
        let art_a = store
            .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                repo_key: repo.into(),
                milestone_id: ms_id.clone(),
                task_key: "A".into(),
                task_id: tid_a,
                task_revision: 1,
                plan_id: None,
                plan_version: None,
                base_commit: "a".repeat(40),
                commit_oid: None,
                source_fingerprint: "fp-a".into(),
                source_worktree_path: None,
                content_digest: "dig-a".into(),
                manifest_json: "{}".into(),
                patch_text: String::new(),
                dedup_sources: vec![],
                expected_upstream_digests: BTreeMap::new(),
            })
            .await
            .unwrap();
        let art_b = store
            .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                repo_key: repo.into(),
                milestone_id: ms_id.clone(),
                task_key: "B".into(),
                task_id: tid_b,
                task_revision: 1,
                plan_id: None,
                plan_version: None,
                base_commit: "a".repeat(40),
                commit_oid: None,
                source_fingerprint: "fp-b".into(),
                source_worktree_path: None,
                content_digest: "dig-b".into(),
                manifest_json: "{}".into(),
                patch_text: String::new(),
                dedup_sources: vec!["A".into()],
                expected_upstream_digests: BTreeMap::from([("A".into(), "dig-a".into())]),
            })
            .await
            .unwrap();

        // Late integration for mismatched milestone revision MUST fail!
        assert!(
            store
                .save_milestone_integration(&SaveMilestoneIntegrationInput {
                    id: "msi-stale".into(),
                    repo_key: repo.into(),
                    milestone_id: ms_id.clone(),
                    milestone_revision: 99,
                    candidate_digest: "cand-stale".into(),
                    build_id: "build-stale".into(),
                    base_commit: "a".repeat(40),
                    synthetic_commit_oid: None,
                    worktree_path: None,
                    worktree_identity: None,
                    included_artifact_ids: vec![art_a.id.clone(), art_b.id.clone()],
                    dedup_order: vec!["A".into(), "B".into()],
                    conflict_paths: vec![],
                    test_status: "passed".into(),
                    test_exit_code: Some(0),
                    test_summary: Some("OK".into()),
                    status: "reviewing".into(),
                    failure_reason: None,
                })
                .await
                .unwrap_err()
                .to_string()
                .contains("integration_stale::")
        );

        let integ1 = store
            .save_milestone_integration(&SaveMilestoneIntegrationInput {
                id: "msi-1".into(),
                repo_key: repo.into(),
                milestone_id: ms_id.clone(),
                milestone_revision: 1,
                candidate_digest: "cand-1".into(),
                build_id: "build-1".into(),
                base_commit: "a".repeat(40),
                synthetic_commit_oid: None,
                worktree_path: None,
                worktree_identity: None,
                included_artifact_ids: vec![art_a.id.clone(), art_b.id.clone()],
                dedup_order: vec!["A".into(), "B".into()],
                conflict_paths: vec![],
                test_status: "passed".into(),
                test_exit_code: Some(0),
                test_summary: Some("OK".into()),
                status: "reviewing".into(),
                failure_reason: None,
            })
            .await
            .unwrap();
        store
            .record_milestone_integration_review(&RecordIntegrationReviewInput {
                repo_key: repo.into(),
                milestone_id: ms_id.clone(),
                integration_id: integ1.id.clone(),
                candidate_digest: integ1.candidate_digest.clone(),
                build_id: integ1.build_id.clone(),
                review_verdict: "APPROVE".into(),
                review_artifact_id: "rev-art-1".into(),
                review_summary: "Approved build 1".into(),
            })
            .await
            .unwrap();
        let before_exp = store
            .get_milestone_graph(repo, &ms_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(before_exp.summary.status, "awaiting_experience");

        let accepted_1 = store
            .record_milestone_human_experience(&RecordHumanExperienceInput {
                repo_key: repo.into(),
                milestone_id: ms_id.clone(),
                status: "accepted".into(),
                note: Some("Verified Build #1 locally across all checks.".into()),
                expected_integration_id: integ1.id.clone(),
                expected_build_id: integ1.build_id.clone(),
                expected_candidate_digest: integ1.candidate_digest.clone(),
                expected_milestone_revision: 1,
            })
            .await
            .unwrap();
        assert_eq!(accepted_1.summary.status, "accepted");

        // Save Build #2 -> MUST immediately revoke Build #1 acceptance!
        let integ2 = store
            .save_milestone_integration(&SaveMilestoneIntegrationInput {
                id: "msi-2".into(),
                repo_key: repo.into(),
                milestone_id: ms_id.clone(),
                milestone_revision: 1,
                candidate_digest: "cand-2".into(),
                build_id: "build-2".into(),
                base_commit: "a".repeat(40),
                synthetic_commit_oid: None,
                worktree_path: None,
                worktree_identity: None,
                included_artifact_ids: vec![art_a.id, art_b.id],
                dedup_order: vec!["A".into(), "B".into()],
                conflict_paths: vec![],
                test_status: "passed".into(),
                test_exit_code: Some(0),
                test_summary: Some("OK 2".into()),
                status: "reviewing".into(),
                failure_reason: None,
            })
            .await
            .unwrap();
        store
            .record_milestone_integration_review(&RecordIntegrationReviewInput {
                repo_key: repo.into(),
                milestone_id: ms_id.clone(),
                integration_id: integ2.id.clone(),
                candidate_digest: integ2.candidate_digest.clone(),
                build_id: integ2.build_id.clone(),
                review_verdict: "APPROVE".into(),
                review_artifact_id: "rev-art-2".into(),
                review_summary: "Approved build 2".into(),
            })
            .await
            .unwrap();
        let after_b2 = store
            .get_milestone_graph(repo, &ms_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after_b2.summary.status, "awaiting_experience");
        assert_eq!(after_b2.milestone.human_experience_status, "pending");

        // Stale UI page holding Build #1 MUST NOT be able to accept Build #2!
        assert!(
            store
                .record_milestone_human_experience(&RecordHumanExperienceInput {
                    repo_key: repo.into(),
                    milestone_id: ms_id.clone(),
                    status: "accepted".into(),
                    note: Some("Stale tab approving old build.".into()),
                    expected_integration_id: integ1.id,
                    expected_build_id: integ1.build_id,
                    expected_candidate_digest: integ1.candidate_digest,
                    expected_milestone_revision: 1,
                })
                .await
                .unwrap_err()
                .to_string()
                .contains("candidate_mismatch::")
        );

        // Frozen milestone rejects optional-task removal.
        store.freeze_milestone(repo, &ms_id).await.unwrap();
        assert!(
            store
                .delete_optional_milestone_task(repo, &ms_id, "OPT", 1)
                .await
                .unwrap_err()
                .to_string()
                .contains("milestone_immutable::")
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn replacing_upstream_artifact_cascades_invalidation_to_bound_downstream_and_preserves_independent_and_waiting()
     {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-replace-cascade";
        let mut d = draft_input(
            repo,
            "V1.1",
            vec![
                task_input("A", true),
                task_input("B", true),
                task_input("W", true),
                task_input("C", true),
            ],
            vec![
                dep_input("A", "B", "artifact_ready"),
                dep_input("A", "W", "artifact_ready"),
            ],
        );
        d.parent_topic = Uuid::new_v4().to_string();
        let saved = store.save_milestone_draft(&d).await.unwrap();
        let ms_id = saved.milestone.id.clone();

        let team = json!({
            "developer": {"engine": "claude_code", "model": "sonnet"},
            "reviewer": {"engine": "codex", "model": "gpt-5.4"}
        })
        .to_string();
        let auth = store
            .authorize_milestone_atomic(&AuthorizeMilestoneAtomicInput {
                repo_key: repo.into(),
                project_root: "/tmp/demo-cascade".into(),
                milestone_id: ms_id.clone(),
                expected_graph_revision: 1,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: Some(team),
                verified_base_commit: "a".repeat(40),
                verified_workspace_fingerprint: "fp-base".into(),
                commit_policy: Some("no_commit".into()),
                cross_engine_recovery: false,
                online_dependencies: false,
                task_keys: None,
                request_hash: "h-cascade".into(),
            })
            .await
            .unwrap();
        let find = |k: &str| {
            auth.authorized_tasks
                .iter()
                .find(|t| t.task_key == k)
                .unwrap()
                .clone()
        };
        let rec_a = find("A");
        let rec_b = find("B");
        let rec_c = find("C");

        // Verify A (v1) and independent C.
        store
            .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                repo_key: repo.into(),
                milestone_id: ms_id.clone(),
                task_key: "A".into(),
                task_id: rec_a.task_id.clone(),
                task_revision: 1,
                plan_id: None,
                plan_version: None,
                base_commit: "a".repeat(40),
                commit_oid: None,
                source_fingerprint: "fp-a1".into(),
                source_worktree_path: None,
                content_digest: "dig-a-1".into(),
                manifest_json: "{}".into(),
                patch_text: String::new(),
                dedup_sources: vec![],
                expected_upstream_digests: BTreeMap::new(),
            })
            .await
            .unwrap();
        store
            .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                repo_key: repo.into(),
                milestone_id: ms_id.clone(),
                task_key: "C".into(),
                task_id: rec_c.task_id,
                task_revision: 1,
                plan_id: None,
                plan_version: None,
                base_commit: "a".repeat(40),
                commit_oid: None,
                source_fingerprint: "fp-c1".into(),
                source_worktree_path: None,
                content_digest: "dig-c-1".into(),
                manifest_json: "{}".into(),
                patch_text: String::new(),
                dedup_sources: vec![],
                expected_upstream_digests: BTreeMap::new(),
            })
            .await
            .unwrap();

        // Bind B to real plan-b + synthetic base and verify B against dig-a-1; leave W unbound.
        claim_bind_and_enqueue_lead_task(
            &store,
            &PermittedLeadEnqueue {
                repo,
                project_root: "/tmp/demo-cascade",
                proposal_id: &rec_b.proposal_id,
                task_id: &rec_b.task_id,
                plan_id: "plan-b",
                worktree: "/tmp/wt-b",
                worktree_identity: "ident-b",
                engine: "claude_code",
            },
        )
        .await;
        store
            .bind_milestone_task_execution(
                repo,
                &ms_id,
                "B",
                &rec_b.task_id,
                1,
                None,
                Some("plan-b"),
                Some(1),
                None,
            )
            .await
            .unwrap();
        store
            .set_milestone_task_synthetic_base(repo, &ms_id, "B", &"b".repeat(40))
            .await
            .unwrap();

        // Stale plan_id MUST be rejected!
        assert!(
            store
                .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                    repo_key: repo.into(),
                    milestone_id: ms_id.clone(),
                    task_key: "B".into(),
                    task_id: rec_b.task_id.clone(),
                    task_revision: 1,
                    plan_id: Some("plan-old".into()),
                    plan_version: Some(1),
                    base_commit: "b".repeat(40),
                    commit_oid: None,
                    source_fingerprint: "fp-b1".into(),
                    source_worktree_path: None,
                    content_digest: "dig-b-1".into(),
                    manifest_json: "{}".into(),
                    patch_text: String::new(),
                    dedup_sources: vec!["A".into()],
                    expected_upstream_digests: BTreeMap::from([("A".into(), "dig-a-1".into())]),
                })
                .await
                .unwrap_err()
                .to_string()
                .contains("stale_plan_binding::")
        );

        // Matching plan-b succeeds.
        store
            .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                repo_key: repo.into(),
                milestone_id: ms_id.clone(),
                task_key: "B".into(),
                task_id: rec_b.task_id.clone(),
                task_revision: 1,
                plan_id: Some("plan-b".into()),
                plan_version: Some(1),
                base_commit: "b".repeat(40),
                commit_oid: None,
                source_fingerprint: "fp-b1".into(),
                source_worktree_path: None,
                content_digest: "dig-b-1".into(),
                manifest_json: "{}".into(),
                patch_text: String::new(),
                dedup_sources: vec!["A".into()],
                expected_upstream_digests: BTreeMap::from([("A".into(), "dig-a-1".into())]),
            })
            .await
            .unwrap();

        // Directly replace A with a NEW digest WITHOUT calling invalidate_milestone_task first!
        store
            .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                repo_key: repo.into(),
                milestone_id: ms_id.clone(),
                task_key: "A".into(),
                task_id: rec_a.task_id,
                task_revision: 1,
                plan_id: None,
                plan_version: None,
                base_commit: "a".repeat(40),
                commit_oid: None,
                source_fingerprint: "fp-a2".into(),
                source_worktree_path: None,
                content_digest: "dig-a-2".into(),
                manifest_json: "{}".into(),
                patch_text: String::new(),
                dedup_sources: vec![],
                expected_upstream_digests: BTreeMap::new(),
            })
            .await
            .unwrap();

        let graph = store
            .get_milestone_graph(repo, &ms_id)
            .await
            .unwrap()
            .unwrap();
        let b_row = graph.tasks.iter().find(|t| t.task_key == "B").unwrap();
        let c_row = graph.tasks.iter().find(|t| t.task_key == "C").unwrap();
        let w_row = graph.tasks.iter().find(|t| t.task_key == "W").unwrap();

        // Bound downstream B MUST stay invalidated (NEVER verified or auto-ready!) and its old plan is paused/unusable!
        assert_eq!(b_row.state, "invalidated");
        assert!(b_row.verified_artifact_digest.is_none());
        assert!(
            store
                .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                    repo_key: repo.into(),
                    milestone_id: ms_id,
                    task_key: "B".into(),
                    task_id: rec_b.task_id,
                    task_revision: 1,
                    plan_id: Some("plan-b".into()),
                    plan_version: Some(1),
                    base_commit: "b".repeat(40),
                    commit_oid: None,
                    source_fingerprint: "fp-b1".into(),
                    source_worktree_path: None,
                    content_digest: "dig-b-stale".into(),
                    manifest_json: "{}".into(),
                    patch_text: String::new(),
                    dedup_sources: vec!["A".into()],
                    expected_upstream_digests: BTreeMap::from([("A".into(), "dig-a-2".into())]),
                })
                .await
                .unwrap_err()
                .to_string()
                .contains("stale_plan_binding::")
        );

        // Independent C is completely untouched, and unbound waiting W unlocks to ready!
        assert_eq!(c_row.state, "verified");
        assert_eq!(c_row.verified_artifact_digest.as_deref(), Some("dig-c-1"));
        assert_eq!(w_row.state, "ready");
    }

    #[tokio::test]
    async fn mixed_artifact_ready_and_evidence_ready_separates_inheritance_from_evidence() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-mixed-edges";
        let mut d = draft_input(
            repo,
            "V1.1",
            vec![
                task_input("A", true),
                task_input("E", true),
                task_input("B", true),
            ],
            vec![
                dep_input("A", "B", "artifact_ready"),
                dep_input("E", "B", "evidence_ready"),
            ],
        );
        d.parent_topic = Uuid::new_v4().to_string();
        let saved = store.save_milestone_draft(&d).await.unwrap();
        let ms_id = saved.milestone.id.clone();

        let auth = store
            .authorize_milestone_atomic(&AuthorizeMilestoneAtomicInput {
                repo_key: repo.into(),
                project_root: "/tmp/demo-mixed".into(),
                milestone_id: ms_id.clone(),
                expected_graph_revision: 1,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                verified_base_commit: "a".repeat(40),
                verified_workspace_fingerprint: "fp-base".into(),
                commit_policy: Some("no_commit".into()),
                cross_engine_recovery: false,
                online_dependencies: false,
                task_keys: None,
                request_hash: "h-mixed".into(),
            })
            .await
            .unwrap();
        let tid = |k: &str| {
            auth.authorized_tasks
                .iter()
                .find(|t| t.task_key == k)
                .unwrap()
                .task_id
                .clone()
        };

        for (k, dig) in [("A", "dig-a"), ("E", "dig-e")] {
            store
                .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                    repo_key: repo.into(),
                    milestone_id: ms_id.clone(),
                    task_key: k.into(),
                    task_id: tid(k),
                    task_revision: 1,
                    plan_id: None,
                    plan_version: None,
                    base_commit: "a".repeat(40),
                    commit_oid: None,
                    source_fingerprint: format!("fp-{k}"),
                    source_worktree_path: None,
                    content_digest: dig.into(),
                    manifest_json: "{}".into(),
                    patch_text: String::new(),
                    dedup_sources: vec![],
                    expected_upstream_digests: BTreeMap::new(),
                })
                .await
                .unwrap();
        }

        let resolved = store
            .resolve_upstream_dependencies_for_task(repo, &ms_id, "B")
            .await
            .unwrap();
        let all_keys: Vec<&str> = resolved
            .all_dependencies
            .iter()
            .map(|a| a.task_key.as_str())
            .collect();
        let inherit_keys: Vec<&str> = resolved
            .artifact_inheritance
            .iter()
            .map(|a| a.task_key.as_str())
            .collect();
        assert_eq!(all_keys, vec!["A", "E"]);
        assert_eq!(inherit_keys, vec!["A"]);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn serial_capacity_cap1_completes_a_b_and_independent_c_serially() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-cap1";
        let draft = store
            .save_milestone_draft(&draft_input(
                repo,
                "V1.1",
                vec![
                    task_input("A", true),
                    task_input("B", true),
                    task_input("C", true),
                ],
                vec![dep_input("A", "B", "artifact_ready")],
            ))
            .await
            .unwrap();
        store
            .authorize_milestone(&AuthorizeMilestoneInput {
                repo_key: repo.into(),
                milestone_id: draft.milestone.id.clone(),
                expected_graph_revision: 1,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                base_commit: None,
                commit_policy: None,
                task_keys: None,
            })
            .await
            .unwrap();

        for (key, tid, pid, wt) in [
            ("A", "task-a", "plan-a", "/tmp/cap1-a"),
            ("B", "task-b", "plan-b", "/tmp/cap1-b"),
            ("C", "task-c", "plan-c", "/tmp/cap1-c"),
        ] {
            store
                .bind_milestone_task_execution(
                    repo,
                    &draft.milestone.id,
                    key,
                    tid,
                    1,
                    None,
                    Some(pid),
                    Some(1),
                    None,
                )
                .await
                .unwrap();
            setup_approved_task_plan(&store, repo, tid, pid, wt).await;
        }

        let limits_cap1 = PipelineClaimLimits {
            project: 1,
            engine: 1,
            lease_ms: 30_000,
        };

        // Slot 1: only A or independent C is eligible; B cannot be claimed while A has no artifact.
        let first = store
            .claim_pipeline_run("codex", limits_cap1)
            .await
            .unwrap()
            .unwrap();
        assert!(
            first.plan_id == "plan-a" || first.plan_id == "plan-c",
            "B must not be claimed before A is verified; got {}",
            first.plan_id
        );
        // Project=1, engine=1 slot is full while claimed and while running.
        assert!(
            store
                .claim_pipeline_run("codex", limits_cap1)
                .await
                .unwrap()
                .is_none()
        );
        let first_lease = first.lease_token.as_deref().unwrap();
        assert!(
            store
                .start_pipeline_run(&first.id, first_lease, "{}", 4)
                .await
                .unwrap()
        );
        assert!(
            store
                .claim_pipeline_run("codex", limits_cap1)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .finish_pipeline_run(&first.id, first_lease, PipelineOutcome::Completed, "{}")
                .await
                .unwrap()
        );

        // Slot 2: the remaining independent/root task (C or A) runs serially; B is still gated.
        let second = store
            .claim_pipeline_run("codex", limits_cap1)
            .await
            .unwrap()
            .unwrap();
        assert_ne!(second.plan_id, "plan-b");
        assert_ne!(second.plan_id, first.plan_id);
        assert!(
            store
                .claim_pipeline_run("codex", limits_cap1)
                .await
                .unwrap()
                .is_none()
        );
        let second_lease = second.lease_token.as_deref().unwrap();
        assert!(
            store
                .start_pipeline_run(&second.id, second_lease, "{}", 4)
                .await
                .unwrap()
        );
        assert!(
            store
                .claim_pipeline_run("codex", limits_cap1)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .finish_pipeline_run(&second.id, second_lease, PipelineOutcome::Completed, "{}")
                .await
                .unwrap()
        );

        // Even with capacity completely free (0/1), B STILL cannot run until A records a valid artifact.
        assert!(
            store
                .claim_pipeline_run("codex", limits_cap1)
                .await
                .unwrap()
                .is_none()
        );

        // Record valid handoff artifacts for A and C.
        for (key, tid, pid, digest) in [
            ("A", "task-a", "plan-a", "digest-cap1-a"),
            ("C", "task-c", "plan-c", "digest-cap1-c"),
        ] {
            store
                .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                    repo_key: repo.into(),
                    milestone_id: draft.milestone.id.clone(),
                    task_key: key.into(),
                    task_id: tid.into(),
                    task_revision: 1,
                    plan_id: Some(pid.into()),
                    plan_version: Some(1),
                    base_commit: "a".repeat(40),
                    commit_oid: None,
                    source_fingerprint: format!("fp-cap1-{key}"),
                    source_worktree_path: None,
                    content_digest: digest.into(),
                    manifest_json: "{}".into(),
                    patch_text: String::new(),
                    dedup_sources: vec![],
                    expected_upstream_digests: BTreeMap::new(),
                })
                .await
                .unwrap();
        }

        // Slot 3: B unlocks now that A has a valid recorded artifact and runs to completion serially.
        let third = store
            .claim_pipeline_run("codex", limits_cap1)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(third.plan_id, "plan-b");
        assert!(
            store
                .claim_pipeline_run("codex", limits_cap1)
                .await
                .unwrap()
                .is_none()
        );
        let third_lease = third.lease_token.as_deref().unwrap();
        assert!(
            store
                .start_pipeline_run(&third.id, third_lease, "{}", 4)
                .await
                .unwrap()
        );
        assert!(
            store
                .claim_pipeline_run("codex", limits_cap1)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .finish_pipeline_run(&third.id, third_lease, PipelineOutcome::Completed, "{}")
                .await
                .unwrap()
        );

        store
            .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                repo_key: repo.into(),
                milestone_id: draft.milestone.id.clone(),
                task_key: "B".into(),
                task_id: "task-b".into(),
                task_revision: 1,
                plan_id: Some("plan-b".into()),
                plan_version: Some(1),
                base_commit: "a".repeat(40),
                commit_oid: None,
                source_fingerprint: "fp-cap1-B".into(),
                source_worktree_path: None,
                content_digest: "digest-cap1-b".into(),
                manifest_json: "{}".into(),
                patch_text: String::new(),
                dedup_sources: vec!["A".into()],
                expected_upstream_digests: BTreeMap::from([("A".into(), "digest-cap1-a".into())]),
            })
            .await
            .unwrap();

        assert!(
            store
                .claim_pipeline_run("codex", limits_cap1)
                .await
                .unwrap()
                .is_none()
        );
        let all_runs = store.list_pipeline_runs(repo).await.unwrap();
        assert_eq!(all_runs.len(), 3);
        assert!(
            all_runs
                .iter()
                .all(|run| run.state == PipelineRunState::Completed)
        );
        let graph = store
            .get_milestone_graph(repo, &draft.milestone.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(graph.summary.required_completed, 3);
        assert_eq!(graph.summary.required_total, 3);
        assert!(graph.tasks.iter().all(|task| task.state == "verified"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[allow(clippy::too_many_lines)]
    async fn concurrent_two_store_handles_cas_opposite_edges_on_temp_sqlite() {
        let dir = std::env::temp_dir().join(format!("nodal-ms-cas-conc-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("store.sqlite3");

        let first_store = LocalSnapshotStore::open_path(&db).await.unwrap();
        let repo = "repo-cas-conc";
        let initial = first_store
            .save_milestone_draft(&draft_input(
                repo,
                "V1.1",
                vec![task_input("A", true), task_input("B", true)],
                vec![],
            ))
            .await
            .unwrap();
        assert_eq!(initial.milestone.graph_revision, 1);

        let second_store = LocalSnapshotStore::open_path(&db).await.unwrap();

        let mut forward_draft = draft_input(
            repo,
            "V1.1",
            vec![task_input("A", true), task_input("B", true)],
            vec![dep_input("A", "B", "artifact_ready")],
        );
        forward_draft.id = Some(initial.milestone.id.clone());
        forward_draft.expected_graph_revision = Some(1);

        let mut reverse_draft = draft_input(
            repo,
            "V1.1",
            vec![task_input("A", true), task_input("B", true)],
            vec![dep_input("B", "A", "artifact_ready")],
        );
        reverse_draft.id = Some(initial.milestone.id.clone());
        reverse_draft.expected_graph_revision = Some(1);

        let (forward_result, reverse_result) = tokio::join!(
            first_store.save_milestone_draft(&forward_draft),
            second_store.save_milestone_draft(&reverse_draft),
        );

        let (winner, loser_err, expected_edge) = match (forward_result, reverse_result) {
            (Ok(graph), Err(err)) => (graph, err.to_string(), ("A", "B")),
            (Err(err), Ok(graph)) => (graph, err.to_string(), ("B", "A")),
            (Ok(_), Ok(_)) => panic!("both concurrent opposite-edge writers succeeded"),
            (Err(first_err), Err(second_err)) => {
                panic!("both concurrent opposite-edge writers failed: {first_err} | {second_err}")
            }
        };

        assert_eq!(winner.milestone.graph_revision, 2);
        assert!(
            loser_err.contains("cas_conflict::"),
            "expected cas_conflict error, got: {loser_err}"
        );
        assert!(
            loser_err.contains("actual 2"),
            "CAS error must report actual current revision 2, got: {loser_err}"
        );

        // Reading back from both handles must show exactly one edge and an acyclic graph.
        for reader in [&first_store, &second_store] {
            let persisted = reader
                .get_milestone_graph(repo, &initial.milestone.id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(persisted.milestone.graph_revision, 2);
            assert_eq!(persisted.dependencies.len(), 1);
            assert_eq!(
                (
                    persisted.dependencies[0].from_task_key.as_str(),
                    persisted.dependencies[0].to_task_key.as_str(),
                ),
                expected_edge
            );
            let dep_inputs: Vec<MilestoneDependencyInput> = persisted
                .dependencies
                .iter()
                .map(|d| dep_input(&d.from_task_key, &d.to_task_key, &d.kind))
                .collect();
            assert!(
                validate_dag_and_toposort(repo, &["A".into(), "B".into()], &dep_inputs).is_ok()
            );
        }

        // Retrying at revision 2 with both edges combined must still be rejected as a cycle.
        let mut combined = draft_input(
            repo,
            "V1.1",
            vec![task_input("A", true), task_input("B", true)],
            vec![
                dep_input("A", "B", "artifact_ready"),
                dep_input("B", "A", "artifact_ready"),
            ],
        );
        combined.id = Some(initial.milestone.id);
        combined.expected_graph_revision = Some(2);
        let cycle_err = second_store
            .save_milestone_draft(&combined)
            .await
            .unwrap_err()
            .to_string();
        assert!(cycle_err.contains("dependency_cycle::"));

        first_store.close().await;
        second_store.close().await;
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn shuffle_slice<T>(slice: &mut [T], next_u64: &mut impl FnMut() -> u64) {
        for i in (1..slice.len()).rev() {
            let bound = u64::try_from(i + 1).unwrap();
            let j = usize::try_from(next_u64() % bound).unwrap();
            slice.swap(i, j);
        }
    }

    fn reference_dfs_has_cycle(nodes: &[String], edges: &[(String, String)]) -> bool {
        fn visit<'a>(
            node: &'a str,
            adj: &BTreeMap<&'a str, Vec<&'a str>>,
            state: &mut BTreeMap<&'a str, u8>,
        ) -> bool {
            state.insert(node, 1);
            if let Some(children) = adj.get(node) {
                for &next in children {
                    match state.get(next).copied().unwrap_or(0) {
                        1 => return true,
                        0 if visit(next, adj, state) => return true,
                        _ => {}
                    }
                }
            }
            state.insert(node, 2);
            false
        }

        let mut adj: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for node in nodes {
            adj.entry(node.as_str()).or_default();
        }
        for (from, to) in edges {
            adj.entry(from.as_str()).or_default().push(to.as_str());
        }
        let mut state: BTreeMap<&str, u8> = BTreeMap::new();
        for node in nodes {
            if state.get(node.as_str()).copied().unwrap_or(0) == 0
                && visit(node.as_str(), &adj, &mut state)
            {
                return true;
            }
        }
        false
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn shuffled_random_directed_graphs_match_independent_reference_dfs_cycle_checker() {
        let mut seed: u64 = 0xD1CE_F00D_9876_5432;
        let mut next_u64 = || {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            seed
        };

        // 1. Shuffled random DAGs with arbitrary non-lexicographic edge directions.
        for trial in 0..50_usize {
            let n = 4 + (trial % 12);
            let mut perm: Vec<String> = (0..n).map(|i| format!("V{i:02}")).collect();
            shuffle_slice(&mut perm, &mut next_u64);

            let mut raw_edges = Vec::new();
            for (i, from) in perm.iter().enumerate() {
                for to in &perm[(i + 1)..] {
                    if (next_u64() % 100) < 35 {
                        raw_edges.push((from.clone(), to.clone()));
                    }
                }
            }
            let mut nodes = perm;
            shuffle_slice(&mut nodes, &mut next_u64);
            shuffle_slice(&mut raw_edges, &mut next_u64);

            let dep_inputs: Vec<MilestoneDependencyInput> = raw_edges
                .iter()
                .map(|(u, v)| dep_input(u, v, "artifact_ready"))
                .collect();

            assert!(
                !reference_dfs_has_cycle(&nodes, &raw_edges),
                "trial {trial}: generated DAG must be acyclic by reference DFS"
            );
            let topo = validate_dag_and_toposort("repo-rand-dag", &nodes, &dep_inputs).unwrap();
            assert_eq!(topo.len(), n);
            let pos: BTreeMap<&str, usize> = topo
                .iter()
                .enumerate()
                .map(|(idx, key)| (key.as_str(), idx))
                .collect();
            for (u, v) in &raw_edges {
                assert!(
                    pos[u.as_str()] < pos[v.as_str()],
                    "trial {trial}: violated topological order for {u} -> {v}"
                );
            }
        }

        // 2. General shuffled random directed graphs (both acyclic and cyclic) cross-checked
        // against the independent 3-color DFS reference cycle detector.
        let mut acyclic_count = 0_usize;
        let mut cyclic_count = 0_usize;
        for trial in 0..80_usize {
            let n = 3 + (trial % 10);
            let mut nodes: Vec<String> = (0..n).map(|i| format!("G{i:02}")).collect();
            let density = u64::try_from(10 + (trial % 5) * 6).unwrap();
            let mut raw_edges = Vec::new();
            for (i, from) in nodes.iter().enumerate() {
                for (j, to) in nodes.iter().enumerate() {
                    if i != j && (next_u64() % 100) < density {
                        raw_edges.push((from.clone(), to.clone()));
                    }
                }
            }
            shuffle_slice(&mut nodes, &mut next_u64);
            shuffle_slice(&mut raw_edges, &mut next_u64);

            let dep_inputs: Vec<MilestoneDependencyInput> = raw_edges
                .iter()
                .map(|(u, v)| dep_input(u, v, "artifact_ready"))
                .collect();
            let ref_has_cycle = reference_dfs_has_cycle(&nodes, &raw_edges);
            match validate_dag_and_toposort("repo-rand-dir", &nodes, &dep_inputs) {
                Ok(topo) => {
                    assert!(
                        !ref_has_cycle,
                        "trial {trial}: validate_dag_and_toposort missed a cycle found by reference DFS"
                    );
                    acyclic_count += 1;
                    assert_eq!(topo.len(), n);
                    let pos: BTreeMap<&str, usize> = topo
                        .iter()
                        .enumerate()
                        .map(|(idx, key)| (key.as_str(), idx))
                        .collect();
                    for (u, v) in &raw_edges {
                        assert!(pos[u.as_str()] < pos[v.as_str()]);
                    }
                }
                Err(err) => {
                    assert!(
                        ref_has_cycle,
                        "trial {trial}: validate_dag_and_toposort falsely rejected an acyclic graph: {err}"
                    );
                    cyclic_count += 1;
                    let msg = err.to_string();
                    assert!(
                        msg.contains("dependency_cycle::"),
                        "unexpected error: {msg}"
                    );
                    let (_, path_str) = msg
                        .split_once("Cycle detected: ")
                        .expect("cycle error must include path");
                    let cycle_nodes: Vec<&str> = path_str.split(" -> ").collect();
                    assert!(cycle_nodes.len() >= 3);
                    assert_eq!(cycle_nodes.first(), cycle_nodes.last());
                    let edge_set: BTreeSet<(&str, &str)> = raw_edges
                        .iter()
                        .map(|(u, v)| (u.as_str(), v.as_str()))
                        .collect();
                    for pair in cycle_nodes.windows(2) {
                        assert!(
                            edge_set.contains(&(pair[0], pair[1])),
                            "reported cycle edge {} -> {} is not in graph",
                            pair[0],
                            pair[1]
                        );
                    }
                }
            }
        }
        assert!(acyclic_count > 0 && cyclic_count > 0);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn restart_recovery_on_temp_sqlite_blocks_old_lease_preserves_c_and_is_idempotent() {
        let dir = std::env::temp_dir().join(format!("nodal-ms-restart-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("store.sqlite3");

        let repo = "repo-restart";
        let (milestone_id, downstream_run_id, downstream_lease, independent_run_id) = {
            let store = LocalSnapshotStore::open_path(&db).await.unwrap();
            let draft = store
                .save_milestone_draft(&draft_input(
                    repo,
                    "V1.1",
                    vec![
                        task_input("A", true),
                        task_input("B", true),
                        task_input("C", true),
                    ],
                    vec![dep_input("A", "B", "artifact_ready")],
                ))
                .await
                .unwrap();
            store
                .authorize_milestone(&AuthorizeMilestoneInput {
                    repo_key: repo.into(),
                    milestone_id: draft.milestone.id.clone(),
                    expected_graph_revision: 1,
                    authorized_turn_id: None,
                    level: "L3".into(),
                    policy_revision: 0,
                    budget: 2,
                    collaboration_json: None,
                    base_commit: None,
                    commit_policy: None,
                    task_keys: None,
                })
                .await
                .unwrap();

            for (key, tid, pid) in [
                ("A", "task-a", "plan-a"),
                ("B", "task-b", "plan-b"),
                ("C", "task-c", "plan-c"),
            ] {
                store
                    .bind_milestone_task_execution(
                        repo,
                        &draft.milestone.id,
                        key,
                        tid,
                        1,
                        None,
                        Some(pid),
                        Some(1),
                        None,
                    )
                    .await
                    .unwrap();
            }

            // Verify A so B can start alongside independent C.
            store
                .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                    repo_key: repo.into(),
                    milestone_id: draft.milestone.id.clone(),
                    task_key: "A".into(),
                    task_id: "task-a".into(),
                    task_revision: 1,
                    plan_id: Some("plan-a".into()),
                    plan_version: Some(1),
                    base_commit: "a".repeat(40),
                    commit_oid: None,
                    source_fingerprint: "fp-restart-a".into(),
                    source_worktree_path: None,
                    content_digest: "digest-restart-a".into(),
                    manifest_json: "{}".into(),
                    patch_text: String::new(),
                    dedup_sources: vec![],
                    expected_upstream_digests: BTreeMap::new(),
                })
                .await
                .unwrap();

            setup_approved_task_plan(&store, repo, "task-b", "plan-b", "/tmp/restart-b").await;
            setup_approved_task_plan(&store, repo, "task-c", "plan-c", "/tmp/restart-c").await;

            let limits = PipelineClaimLimits {
                project: 4,
                engine: 4,
                lease_ms: 30_000,
            };
            let first = store
                .claim_pipeline_run("codex", limits)
                .await
                .unwrap()
                .unwrap();
            let second = store
                .claim_pipeline_run("codex", limits)
                .await
                .unwrap()
                .unwrap();
            let (downstream_run, independent_run) = if first.plan_id == "plan-b" {
                (first, second)
            } else {
                (second, first)
            };
            let downstream_lease = downstream_run.lease_token.clone().unwrap();
            let independent_lease = independent_run.lease_token.clone().unwrap();
            assert!(
                store
                    .start_pipeline_run(&downstream_run.id, &downstream_lease, "{}", 4)
                    .await
                    .unwrap()
            );
            assert!(
                store
                    .start_pipeline_run(&independent_run.id, &independent_lease, "{}", 4)
                    .await
                    .unwrap()
            );
            store
                .set_milestone_task_state(repo, &draft.milestone.id, "B", "running", None)
                .await
                .unwrap();
            store
                .set_milestone_task_state(repo, &draft.milestone.id, "C", "running", None)
                .await
                .unwrap();

            // Invalidate upstream A while B and C are both running.
            let affected = store
                .invalidate_milestone_task(repo, "task-a", "upstream_changed")
                .await
                .unwrap();
            assert_eq!(affected, vec!["B".to_owned()]);

            // Independent C completes cleanly and records its verified artifact before shutdown.
            assert!(
                store
                    .finish_pipeline_run(
                        &independent_run.id,
                        &independent_lease,
                        PipelineOutcome::Completed,
                        "{\"status\":\"completed\"}",
                    )
                    .await
                    .unwrap()
            );
            store
                .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                    repo_key: repo.into(),
                    milestone_id: draft.milestone.id.clone(),
                    task_key: "C".into(),
                    task_id: "task-c".into(),
                    task_revision: 1,
                    plan_id: Some("plan-c".into()),
                    plan_version: Some(1),
                    base_commit: "a".repeat(40),
                    commit_oid: None,
                    source_fingerprint: "fp-restart-c".into(),
                    source_worktree_path: None,
                    content_digest: "digest-restart-c".into(),
                    manifest_json: "{}".into(),
                    patch_text: String::new(),
                    dedup_sources: vec![],
                    expected_upstream_digests: BTreeMap::new(),
                })
                .await
                .unwrap();

            // Simulate crash while B is still in-flight and its lease expires before restart.
            sqlx::query("UPDATE local_pipeline_runs SET lease_until_ms = 1 WHERE id = ?1")
                .bind(&downstream_run.id)
                .execute(&store.pool)
                .await
                .unwrap();
            store.close().await;
            (
                draft.milestone.id,
                downstream_run.id,
                downstream_lease,
                independent_run.id,
            )
        };

        // Reopen the same SQLite file and execute the production startup recovery sequence.
        let reopened = LocalSnapshotStore::open_path(&db).await.unwrap();
        assert_eq!(reopened.interrupt_expired_pipeline_runs().await.unwrap(), 1);
        assert_eq!(
            reopened
                .reconcile_all_milestones_after_restart()
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            reopened
                .reconcile_milestones_after_restart(repo)
                .await
                .unwrap(),
            0
        );

        // Old lease for B must no longer be effective after restart recovery.
        assert_eq!(
            reopened
                .renew_pipeline_run(&downstream_run_id, &downstream_lease, 30_000)
                .await
                .unwrap(),
            None
        );
        assert_eq!(
            reopened
                .begin_pipeline_result(&downstream_run_id, &downstream_lease, 30_000)
                .await
                .unwrap(),
            None
        );
        assert!(
            !reopened
                .start_pipeline_run(&downstream_run_id, &downstream_lease, "{}", 4)
                .await
                .unwrap()
        );
        assert!(
            !reopened
                .finish_pipeline_run(
                    &downstream_run_id,
                    &downstream_lease,
                    PipelineOutcome::Completed,
                    "{\"status\":\"completed\"}",
                )
                .await
                .unwrap()
        );

        // B stays interrupted without accepting the late result or any stale artifact write.
        let downstream_after = reopened
            .get_pipeline_run(repo, &downstream_run_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(downstream_after.state, PipelineRunState::Interrupted);
        assert!(downstream_after.cancel_requested);
        assert!(downstream_after.result_json.is_none());
        assert!(
            reopened
                .record_milestone_task_artifact(&RecordMilestoneArtifactInput {
                    repo_key: repo.into(),
                    milestone_id: milestone_id.clone(),
                    task_key: "B".into(),
                    task_id: "task-b".into(),
                    task_revision: 1,
                    plan_id: Some("plan-b".into()),
                    plan_version: Some(1),
                    base_commit: "a".repeat(40),
                    commit_oid: None,
                    source_fingerprint: "fp-restart-b".into(),
                    source_worktree_path: None,
                    content_digest: "digest-restart-b-stale".into(),
                    manifest_json: "{}".into(),
                    patch_text: String::new(),
                    dedup_sources: vec!["A".into()],
                    expected_upstream_digests: BTreeMap::from([(
                        "A".into(),
                        "digest-restart-a".into(),
                    )]),
                })
                .await
                .unwrap_err()
                .to_string()
                .contains("stale_plan_binding::")
        );

        // Scheduler must NOT re-claim or duplicate B, and independent C must remain completed.
        let limits = PipelineClaimLimits {
            project: 4,
            engine: 4,
            lease_ms: 30_000,
        };
        assert!(
            reopened
                .claim_pipeline_run("codex", limits)
                .await
                .unwrap()
                .is_none()
        );
        let independent_after = reopened
            .get_pipeline_run(repo, &independent_run_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(independent_after.state, PipelineRunState::Completed);

        let graph_after_recovery = reopened
            .get_milestone_graph(repo, &milestone_id)
            .await
            .unwrap()
            .unwrap();
        let downstream_task = graph_after_recovery
            .tasks
            .iter()
            .find(|t| t.task_key == "B")
            .unwrap();
        let independent_task = graph_after_recovery
            .tasks
            .iter()
            .find(|t| t.task_key == "C")
            .unwrap();
        assert_eq!(downstream_task.state, "invalidated");
        assert!(downstream_task.verified_artifact_digest.is_none());
        assert!(
            !graph_after_recovery
                .artifacts
                .iter()
                .any(|a| a.task_key == "B" && a.status == "valid")
        );
        assert_eq!(independent_task.state, "verified");
        assert_eq!(
            independent_task.verified_artifact_digest.as_deref(),
            Some("digest-restart-c")
        );

        let run_summary = |runs: &[crate::pipeline_store::PipelineRun]| -> Vec<_> {
            runs.iter()
                .map(|r| {
                    (
                        r.id.clone(),
                        r.plan_id.clone(),
                        r.state,
                        r.cancel_requested,
                        r.result_json.clone(),
                    )
                })
                .collect()
        };
        let runs_after_recovery = reopened.list_pipeline_runs(repo).await.unwrap();
        assert_eq!(runs_after_recovery.len(), 2);
        let runs_snapshot = run_summary(&runs_after_recovery);

        // Repeating startup recovery & reconcile is strictly idempotent.
        assert_eq!(reopened.interrupt_expired_pipeline_runs().await.unwrap(), 0);
        assert_eq!(
            reopened
                .reconcile_all_milestones_after_restart()
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            reopened
                .reconcile_milestones_after_restart(repo)
                .await
                .unwrap(),
            0
        );
        assert!(
            reopened
                .claim_pipeline_run("codex", limits)
                .await
                .unwrap()
                .is_none()
        );
        let graph_repeat = reopened
            .get_milestone_graph(repo, &milestone_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(graph_repeat, graph_after_recovery);
        assert_eq!(
            run_summary(&reopened.list_pipeline_runs(repo).await.unwrap()),
            runs_snapshot
        );

        reopened.close().await;
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
