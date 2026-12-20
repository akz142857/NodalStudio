//! P4 Lead continuous follow-up persistence: transactional outbox, consumer leases/cursors,
//! bounded read-only assessment records, atomic verifiable topic dispatches + idempotent receipts,
//! and non-prunable root-requirement cost ledgers.
//!
//! All tables are strictly local (`local_*`) and never enter `workspace_records` or Cloud/Folder Sync.

use std::fmt::Write as _;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, Sqlite, Transaction};
use uuid::Uuid;

use crate::{LocalSnapshotStore, SnapshotStoreError};

/// Default per-root-requirement rework limit across plan versions and replacement tasks.
pub const DEFAULT_ROOT_MAX_REWORK: i64 = 6;
/// Default per-root-requirement pipeline start limit across plan versions and replacement tasks.
pub const DEFAULT_ROOT_MAX_STARTS: i64 = 24;
/// Default per-root-requirement background model assessment limit.
pub const DEFAULT_ROOT_MAX_ASSESSMENTS: i64 = 12;
/// Default consumer lease duration in milliseconds.
pub const DEFAULT_OUTBOX_LEASE_MS: i64 = 60_000;
/// Maximum reasoned recovery retry count per effective outbox event after a failed assessment.
pub const MAX_ASSESSMENT_FAILURE_RETRIES: i64 = 1;

/// Priority tier for outbox events.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutboxPriority {
    Routine,
    Important,
    Critical,
}

impl OutboxPriority {
    /// Stable SQL string representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Routine => "routine",
            Self::Important => "important",
            Self::Critical => "critical",
        }
    }
}

/// Operating mode for the Lead continuous follow-up consumer.
///
/// Defaults to `AdvisoryOnly` so zero automatic actions or unapproved model dispatches
/// can ever occur without explicit user opt-in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum LeadFollowUpMode {
    /// Programmatic aggregation & advisory suggestions only; zero automatic dispatches.
    #[default]
    AdvisoryOnly,
    /// Applies bounded automatic actions strictly within already-authorized scope and evidence.
    AuthorizedAuto,
}

impl LeadFollowUpMode {
    /// Stable SQL string representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AdvisoryOnly => "advisory_only",
            Self::AuthorizedAuto => "authorized_auto",
        }
    }

    /// Parses a stored mode string, failing closed to `AdvisoryOnly`.
    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "authorized_auto" => Self::AuthorizedAuto,
            _ => Self::AdvisoryOnly,
        }
    }
}

/// Input to atomically append a domain event into `local_lead_outbox_events` inside
/// the caller's existing `SQLite` write transaction.
#[derive(Debug, Clone)]
pub struct NewLeadOutboxEvent<'a> {
    pub repo_key: &'a str,
    pub repository_id: Option<&'a str>,
    pub object_type: &'a str,
    pub object_id: &'a str,
    pub revision: i64,
    pub trigger_kind: &'a str,
    pub priority: OutboxPriority,
    pub evidence_digest: &'a str,
    pub scope_json: &'a str,
    pub summary_json: &'a str,
    pub root_requirement_id: Option<&'a str>,
    pub milestone_id: Option<&'a str>,
    pub topic: Option<&'a str>,
    pub task_id: Option<&'a str>,
    pub plan_id: Option<&'a str>,
    pub plan_version: Option<i64>,
    pub handled_by_rework: bool,
    pub occurred_at_ms: i64,
}

/// Persisted domain outbox event consumed by the Rust-native Lead follow-up consumer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct LeadOutboxEvent {
    pub sequence: i64,
    pub event_id: String,
    pub repo_key: String,
    pub repository_id: Option<String>,
    pub object_type: String,
    pub object_id: String,
    pub revision: i64,
    pub trigger_kind: String,
    pub priority: String,
    pub dedup_key: String,
    pub evidence_digest: String,
    pub scope_json: String,
    pub summary_json: String,
    pub root_requirement_id: Option<String>,
    pub milestone_id: Option<String>,
    pub topic: Option<String>,
    pub task_id: Option<String>,
    pub plan_id: Option<String>,
    pub plan_version: Option<i64>,
    pub handled_by_rework: bool,
    pub status: String,
    pub lease_owner: Option<String>,
    pub lease_token: Option<String>,
    pub lease_until_ms: Option<i64>,
    pub next_attempt_at_ms: i64,
    pub attempts: i64,
    pub coalesced_count: i64,
    pub last_error: Option<String>,
    pub occurred_at_ms: i64,
    pub updated_at_ms: i64,
    pub acknowledged_at_ms: Option<i64>,
}

/// Persisted consumer control, explicit model-approval lock, and cursor state for a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct LeadConsumerState {
    pub repo_key: String,
    pub mode: String,
    pub paused: bool,
    pub paused_reason: Option<String>,
    pub paused_at_ms: Option<i64>,
    pub model_assessment_enabled: bool,
    pub approved_engine: Option<String>,
    pub approved_model: Option<String>,
    pub last_cursor_seq: i64,
    pub last_processed_at_ms: Option<i64>,
    pub lease_owner: Option<String>,
    pub lease_until_ms: Option<i64>,
    pub updated_at_ms: i64,
}

impl LeadConsumerState {
    /// Returns safe default state (`advisory_only`, model assessment disabled) for a repo.
    pub fn default_for(repo_key: &str) -> Self {
        Self {
            repo_key: repo_key.to_owned(),
            mode: LeadFollowUpMode::AdvisoryOnly.as_str().to_owned(),
            paused: false,
            paused_reason: None,
            paused_at_ms: None,
            model_assessment_enabled: false,
            approved_engine: None,
            approved_model: None,
            last_cursor_seq: 0,
            last_processed_at_ms: None,
            lease_owner: None,
            lease_until_ms: None,
            updated_at_ms: 0,
        }
    }
}

/// Update payload for `set_lead_consumer_control`.
#[derive(Debug, Clone, Default)]
#[allow(clippy::option_option)]
pub struct LeadConsumerControlUpdate<'a> {
    pub mode: Option<LeadFollowUpMode>,
    pub paused: Option<bool>,
    pub paused_reason: Option<&'a str>,
    pub model_assessment_enabled: Option<bool>,
    /// `Some(Some("codex"))` sets the locked engine; `Some(None)` clears it; `None` keeps existing.
    pub approved_engine: Option<Option<&'a str>>,
    /// `Some(Some("gpt-5.4"))` locks model; `Some(None)` clears it; `None` keeps existing.
    pub approved_model: Option<Option<&'a str>>,
}

/// Persisted Lead follow-up assessment / programmatic aggregation record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct LeadAssessmentRecord {
    pub id: String,
    pub repo_key: String,
    pub event_sequence: i64,
    pub event_id: String,
    pub dedup_key: String,
    pub root_requirement_id: Option<String>,
    pub milestone_id: Option<String>,
    pub topic: Option<String>,
    pub task_id: Option<String>,
    pub plan_id: Option<String>,
    pub plan_version: Option<i64>,
    pub trigger_kind: String,
    pub mode: String,
    pub used_model: bool,
    pub engine: Option<String>,
    pub model: Option<String>,
    pub status: String,
    pub severity: String,
    pub conclusion: String,
    pub completed_summary: String,
    pub pending_verification: String,
    pub blockers_json: String,
    pub decision_needed: Option<String>,
    pub next_step: String,
    pub recommended_action_json: Option<String>,
    pub permission_result: String,
    pub policy_revision_at_start: i64,
    pub lease_owner: Option<String>,
    pub lease_token: Option<String>,
    pub lease_until_ms: Option<i64>,
    pub failure_reason: Option<String>,
    pub retry_count: i64,
    pub duration_ms: i64,
    pub tokens_used: Option<i64>,
    pub token_source: String,
    pub alert_acknowledged: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Persisted, verifiable user-facing topic card / alert / bounded action dispatch row.
/// Inserted atomically inside the same `SQLite` transaction as assessment finalization
/// and outbox acknowledgement (zero crash window between action, visible effect, and ack).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct LeadTopicDispatchRecord {
    pub dispatch_key: String,
    pub repo_key: String,
    pub assessment_id: String,
    pub event_sequence: i64,
    pub milestone_id: Option<String>,
    pub topic: Option<String>,
    pub root_requirement_id: Option<String>,
    pub trigger_kind: String,
    pub dispatch_kind: String,
    pub severity: String,
    pub conclusion: String,
    pub completed_summary: String,
    pub pending_verification: String,
    pub blockers_json: String,
    pub decision_needed: Option<String>,
    pub next_step: String,
    pub evidence_digest: String,
    pub action_applied: bool,
    pub acknowledged: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Input to start/register a Lead follow-up assessment bound to the caller's live lease.
#[derive(Debug, Clone)]
pub struct BeginLeadAssessmentInput<'a> {
    pub id: &'a str,
    pub repo_key: &'a str,
    pub event_sequence: i64,
    pub event_id: &'a str,
    pub dedup_key: &'a str,
    pub root_requirement_id: Option<&'a str>,
    pub milestone_id: Option<&'a str>,
    pub topic: Option<&'a str>,
    pub task_id: Option<&'a str>,
    pub plan_id: Option<&'a str>,
    pub plan_version: Option<i64>,
    pub trigger_kind: &'a str,
    pub mode: LeadFollowUpMode,
    pub used_model: bool,
    pub engine: Option<&'a str>,
    pub model: Option<&'a str>,
    pub policy_revision_at_start: i64,
    pub lease_owner: &'a str,
    pub lease_token: &'a str,
    pub lease_until_ms: i64,
    pub now_ms: i64,
}

/// Result of attempting to begin an assessment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BeginAssessmentOutcome {
    /// Assessment row was inserted in `running` state.
    Started { retry_count: i64 },
    /// Another live background assessment is already running for this milestone.
    MilestoneBusy,
    /// An assessment already succeeded for this exact `(repo_key, dedup_key)`.
    AlreadySucceeded,
    /// Retry limit (`MAX_ASSESSMENT_FAILURE_RETRIES`) already reached for this effective event set.
    RetryLimitReached,
    /// Root requirement model assessment budget is exhausted.
    BudgetExhausted,
    /// Model assessment requested without a bound `root_requirement_id` (blocked fail-closed).
    MissingRootRequirement,
    /// Outbox lease is no longer held by caller or consumer is paused.
    LeaseLost,
}

/// Real side-effect dispatch payload committed atomically with assessment + outbox ack.
#[derive(Debug, Clone)]
pub struct NewLeadTopicDispatch<'a> {
    pub dispatch_key: &'a str,
    pub dispatch_kind: &'a str,
    pub action_kind: &'a str,
    pub target_id: &'a str,
    pub action_applied: bool,
    pub result_json: &'a str,
}

/// Input to atomically CAS-verify lease/authority, finalize assessment, bill cost ledger,
/// persist visible topic dispatch + receipt, and acknowledge outbox event in ONE transaction.
#[derive(Debug, Clone)]
#[allow(clippy::struct_excessive_bools)]
pub struct CommitLeadFollowUpInput<'a> {
    pub assessment_id: &'a str,
    pub repo_key: &'a str,
    pub event_sequence: i64,
    pub expected_lease_token: &'a str,
    pub expected_policy_revision: i64,
    pub expected_plan_id: Option<&'a str>,
    pub expected_plan_version: Option<i64>,
    pub expected_milestone_graph_revision: Option<i64>,
    pub expected_approved_engine: Option<&'a str>,
    pub expected_approved_model: Option<&'a str>,
    pub require_model_assessment_enabled: bool,
    pub require_authorized_auto_mode: bool,
    pub require_milestone_authorized: bool,
    pub require_target_exists: bool,
    pub is_revocation_notice: bool,
    pub task_id: Option<&'a str>,
    pub milestone_id: Option<&'a str>,
    pub topic: Option<&'a str>,
    pub root_requirement_id: Option<&'a str>,
    pub trigger_kind: &'a str,
    pub evidence_digest: &'a str,
    pub assessment_status: &'a str,
    pub outbox_final_status: &'a str,
    pub severity: &'a str,
    pub conclusion: &'a str,
    pub completed_summary: &'a str,
    pub pending_verification: &'a str,
    pub blockers_json: &'a str,
    pub decision_needed: Option<&'a str>,
    pub next_step: &'a str,
    pub recommended_action_json: Option<&'a str>,
    pub permission_result: &'a str,
    pub failure_reason: Option<&'a str>,
    /// True whenever a real model launch was attempted (even on failure, timeout, cancel, or empty reply).
    pub attempted_model: bool,
    pub engine: Option<&'a str>,
    pub model: Option<&'a str>,
    pub duration_ms: i64,
    pub tokens_used: Option<i64>,
    pub token_source: &'a str,
    pub dispatch: Option<NewLeadTopicDispatch<'a>>,
    pub now_ms: i64,
}

/// Outcome of the atomic CAS commit of an assessment and its verifiable side-effect dispatch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommitLeadFollowUpOutcome {
    Committed {
        assessment: Box<LeadAssessmentRecord>,
        /// True if a brand-new verifiable dispatch row was persisted; false if no dispatch or duplicate replay.
        dispatched_new: bool,
        /// True if the `dispatch_key` already existed from an earlier commit (idempotent replay).
        idempotent_replayed: bool,
    },
    /// Rejected atomically inside the `SQLite` transaction because lease expired/was stolen,
    /// consumer paused, policy revision changed, or task/milestone became inactive/unauthorized.
    LostLeaseOrAuthority { code: &'static str, reason: String },
}

/// Persisted crash-idempotent action audit receipt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct LeadActionReceipt {
    pub action_key: String,
    pub repo_key: String,
    pub assessment_id: String,
    pub action_kind: String,
    pub target_id: String,
    pub status: String,
    pub result_json: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Non-prunable root-requirement cost & budget ledger.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct RequirementCostLedger {
    pub repo_key: String,
    pub root_requirement_id: String,
    pub topic: Option<String>,
    pub milestone_id: Option<String>,
    pub assessment_count: i64,
    pub model_assessment_count: i64,
    pub rework_count: i64,
    pub start_count: i64,
    pub run_count: i64,
    pub total_duration_ms: i64,
    pub total_tokens: i64,
    pub known_token_runs: i64,
    pub unknown_token_runs: i64,
    pub token_source: String,
    pub max_rework_limit: i64,
    pub max_start_limit: i64,
    pub max_assessment_limit: i64,
    pub extra_budget_authorized: i64,
    pub budget_revision: i64,
    pub updated_at_ms: i64,
}

/// Result of claiming an idempotent action key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ActionClaimOutcome {
    /// Caller owns the action and may execute it.
    Claimed,
    /// Action key already exists (committed before a crash or by another worker).
    Duplicate(LeadActionReceipt),
}

/// Computes a deterministic SHA-256 hex digest.
pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// Computes the canonical outbox deduplication key:
/// `sha256(repo_key|object_type|object_id|revision|trigger_kind|evidence_digest)`.
pub fn compute_outbox_dedup_key(
    repo_key: &str,
    object_type: &str,
    object_id: &str,
    revision: i64,
    trigger_kind: &str,
    evidence_digest: &str,
) -> String {
    sha256_hex(&format!(
        "{repo_key}|{object_type}|{object_id}|{revision}|{trigger_kind}|{evidence_digest}"
    ))
}

/// Computes a stable crash-idempotent dispatch/action key for a Lead follow-up side effect.
pub fn compute_action_idempotency_key(
    repo_key: &str,
    dedup_key: &str,
    action_kind: &str,
    target_id: &str,
    target_revision: i64,
) -> String {
    sha256_hex(&format!(
        "action|{repo_key}|{dedup_key}|{action_kind}|{target_id}|{target_revision}"
    ))
}

async fn ensure_column_in(
    tx: &mut Transaction<'_, Sqlite>,
    table: &str,
    column: &str,
    alter_sql: &str,
) -> Result<(), SnapshotStoreError> {
    let exists: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('{table}') WHERE name = '{column}')"
    )))
    .fetch_one(&mut **tx)
    .await?;
    if !exists {
        sqlx::query(sqlx::AssertSqlSafe(alter_sql.to_owned()))
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}

/// Creates all P4 v19 local tables and indexes inside the schema initialization transaction.
///
/// # Errors
/// Returns a `SnapshotStoreError` if any DDL statement fails.
#[allow(clippy::too_many_lines)]
pub(crate) async fn ensure_tables_in(
    tx: &mut Transaction<'_, Sqlite>,
) -> Result<(), SnapshotStoreError> {
    for statement in [
        "CREATE TABLE IF NOT EXISTS local_lead_outbox_events (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id TEXT NOT NULL UNIQUE,
            repo_key TEXT NOT NULL,
            repository_id TEXT,
            object_type TEXT NOT NULL,
            object_id TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 0,
            trigger_kind TEXT NOT NULL,
            priority TEXT NOT NULL CHECK (priority IN ('routine', 'important', 'critical')),
            dedup_key TEXT NOT NULL,
            evidence_digest TEXT NOT NULL,
            scope_json TEXT NOT NULL DEFAULT '{}',
            summary_json TEXT NOT NULL DEFAULT '{}',
            root_requirement_id TEXT,
            milestone_id TEXT,
            topic TEXT,
            task_id TEXT,
            plan_id TEXT,
            plan_version INTEGER,
            handled_by_rework INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'leased', 'processed', 'skipped', 'failed', 'superseded')),
            lease_owner TEXT,
            lease_token TEXT,
            lease_until_ms INTEGER,
            next_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
            attempts INTEGER NOT NULL DEFAULT 0,
            coalesced_count INTEGER NOT NULL DEFAULT 1,
            last_error TEXT,
            occurred_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            acknowledged_at_ms INTEGER
        )",
        "CREATE UNIQUE INDEX IF NOT EXISTS local_lead_outbox_dedup_idx
         ON local_lead_outbox_events (repo_key, dedup_key)",
        "CREATE INDEX IF NOT EXISTS local_lead_outbox_claim_idx
         ON local_lead_outbox_events (status, priority, sequence)",
        "CREATE INDEX IF NOT EXISTS local_lead_outbox_coalesce_idx
         ON local_lead_outbox_events (repo_key, object_type, object_id, priority, status)",
        "CREATE INDEX IF NOT EXISTS local_lead_outbox_repo_seq_idx
         ON local_lead_outbox_events (repo_key, sequence DESC)",
        "CREATE INDEX IF NOT EXISTS local_lead_outbox_plan_idx
         ON local_lead_outbox_events (plan_id, status)",
        "CREATE TABLE IF NOT EXISTS local_lead_consumer_state (
            repo_key TEXT PRIMARY KEY NOT NULL,
            mode TEXT NOT NULL DEFAULT 'advisory_only'
                CHECK (mode IN ('advisory_only', 'authorized_auto')),
            paused INTEGER NOT NULL DEFAULT 0,
            paused_reason TEXT,
            paused_at_ms INTEGER,
            model_assessment_enabled INTEGER NOT NULL DEFAULT 0,
            approved_engine TEXT,
            approved_model TEXT,
            last_cursor_seq INTEGER NOT NULL DEFAULT 0,
            last_processed_at_ms INTEGER,
            lease_owner TEXT,
            lease_until_ms INTEGER,
            updated_at_ms INTEGER NOT NULL
        )",
        "CREATE TABLE IF NOT EXISTS local_lead_assessments (
            id TEXT PRIMARY KEY NOT NULL,
            repo_key TEXT NOT NULL,
            event_sequence INTEGER NOT NULL,
            event_id TEXT NOT NULL,
            dedup_key TEXT NOT NULL,
            root_requirement_id TEXT,
            milestone_id TEXT,
            topic TEXT,
            task_id TEXT,
            plan_id TEXT,
            plan_version INTEGER,
            trigger_kind TEXT NOT NULL,
            mode TEXT NOT NULL CHECK (mode IN ('advisory_only', 'authorized_auto')),
            used_model INTEGER NOT NULL DEFAULT 0,
            engine TEXT,
            model TEXT,
            status TEXT NOT NULL
                CHECK (status IN ('queued', 'running', 'completed', 'superseded', 'cancelled', 'failed', 'skipped')),
            severity TEXT NOT NULL DEFAULT 'routine'
                CHECK (severity IN ('routine', 'attention', 'critical')),
            conclusion TEXT NOT NULL,
            completed_summary TEXT NOT NULL DEFAULT '',
            pending_verification TEXT NOT NULL DEFAULT '',
            blockers_json TEXT NOT NULL DEFAULT '[]',
            decision_needed TEXT,
            next_step TEXT NOT NULL DEFAULT '',
            recommended_action_json TEXT,
            permission_result TEXT NOT NULL DEFAULT 'not_applicable',
            policy_revision_at_start INTEGER NOT NULL DEFAULT 0,
            lease_owner TEXT,
            lease_token TEXT,
            lease_until_ms INTEGER,
            model_budget_reserved INTEGER NOT NULL DEFAULT 0,
            failure_reason TEXT,
            retry_count INTEGER NOT NULL DEFAULT 0,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            tokens_used INTEGER,
            token_source TEXT NOT NULL DEFAULT 'none'
                CHECK (token_source IN ('none', 'reported', 'estimated', 'unknown')),
            alert_acknowledged INTEGER NOT NULL DEFAULT 0,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL
        )",
        "CREATE INDEX IF NOT EXISTS local_lead_assessments_repo_idx
         ON local_lead_assessments (repo_key, updated_at_ms DESC, event_sequence DESC)",
        "CREATE INDEX IF NOT EXISTS local_lead_assessments_milestone_status_idx
         ON local_lead_assessments (repo_key, milestone_id, status)",
        "CREATE INDEX IF NOT EXISTS local_lead_assessments_dedup_idx
         ON local_lead_assessments (repo_key, dedup_key, status)",
        "CREATE TABLE IF NOT EXISTS local_lead_topic_dispatches (
            dispatch_key TEXT PRIMARY KEY NOT NULL,
            repo_key TEXT NOT NULL,
            assessment_id TEXT NOT NULL,
            event_sequence INTEGER NOT NULL,
            milestone_id TEXT,
            topic TEXT,
            root_requirement_id TEXT,
            trigger_kind TEXT NOT NULL,
            dispatch_kind TEXT NOT NULL,
            severity TEXT NOT NULL DEFAULT 'routine'
                CHECK (severity IN ('routine', 'attention', 'critical')),
            conclusion TEXT NOT NULL,
            completed_summary TEXT NOT NULL DEFAULT '',
            pending_verification TEXT NOT NULL DEFAULT '',
            blockers_json TEXT NOT NULL DEFAULT '[]',
            decision_needed TEXT,
            next_step TEXT NOT NULL DEFAULT '',
            evidence_digest TEXT NOT NULL,
            action_applied INTEGER NOT NULL DEFAULT 0,
            acknowledged INTEGER NOT NULL DEFAULT 0,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL
        )",
        "CREATE INDEX IF NOT EXISTS local_lead_topic_dispatches_repo_idx
         ON local_lead_topic_dispatches (repo_key, updated_at_ms DESC, event_sequence DESC)",
        "CREATE TABLE IF NOT EXISTS local_lead_action_idempotency (
            action_key TEXT PRIMARY KEY NOT NULL,
            repo_key TEXT NOT NULL,
            assessment_id TEXT NOT NULL,
            action_kind TEXT NOT NULL,
            target_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('claimed', 'applied', 'blocked', 'failed')),
            result_json TEXT NOT NULL DEFAULT '{}',
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL
        )",
        "CREATE INDEX IF NOT EXISTS local_lead_action_idempotency_repo_idx
         ON local_lead_action_idempotency (repo_key, created_at_ms DESC)",
        "CREATE TABLE IF NOT EXISTS local_requirement_cost_ledger (
            repo_key TEXT NOT NULL,
            root_requirement_id TEXT NOT NULL,
            topic TEXT,
            milestone_id TEXT,
            assessment_count INTEGER NOT NULL DEFAULT 0,
            model_assessment_count INTEGER NOT NULL DEFAULT 0,
            rework_count INTEGER NOT NULL DEFAULT 0,
            start_count INTEGER NOT NULL DEFAULT 0,
            run_count INTEGER NOT NULL DEFAULT 0,
            total_duration_ms INTEGER NOT NULL DEFAULT 0,
            total_tokens INTEGER NOT NULL DEFAULT 0,
            known_token_runs INTEGER NOT NULL DEFAULT 0,
            unknown_token_runs INTEGER NOT NULL DEFAULT 0,
            token_source TEXT NOT NULL DEFAULT 'none'
                CHECK (token_source IN ('none', 'reported', 'estimated', 'mixed', 'unknown')),
            max_rework_limit INTEGER NOT NULL DEFAULT 6,
            max_start_limit INTEGER NOT NULL DEFAULT 24,
            max_assessment_limit INTEGER NOT NULL DEFAULT 12,
            extra_budget_authorized INTEGER NOT NULL DEFAULT 0,
            budget_revision INTEGER NOT NULL DEFAULT 0,
            updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY (repo_key, root_requirement_id)
        )",
        "CREATE INDEX IF NOT EXISTS local_requirement_cost_ledger_repo_idx
         ON local_requirement_cost_ledger (repo_key, updated_at_ms DESC)",
        "CREATE TABLE IF NOT EXISTS local_requirement_lineage (
            repo_key TEXT NOT NULL,
            entity_kind TEXT NOT NULL CHECK (entity_kind IN ('task', 'plan', 'topic', 'milestone')),
            entity_id TEXT NOT NULL,
            root_requirement_id TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL,
            PRIMARY KEY (repo_key, entity_kind, entity_id)
        )",
        "CREATE INDEX IF NOT EXISTS local_requirement_lineage_root_idx
         ON local_requirement_lineage (repo_key, root_requirement_id)",
    ] {
        sqlx::query(statement).execute(&mut **tx).await?;
    }

    // Idempotent column upgrades for any local dev DB already opened during P4 branch iteration.
    ensure_column_in(
        tx,
        "local_lead_outbox_events",
        "next_attempt_at_ms",
        "ALTER TABLE local_lead_outbox_events ADD COLUMN next_attempt_at_ms INTEGER NOT NULL DEFAULT 0",
    )
    .await?;
    ensure_column_in(
        tx,
        "local_lead_consumer_state",
        "model_assessment_enabled",
        "ALTER TABLE local_lead_consumer_state ADD COLUMN model_assessment_enabled INTEGER NOT NULL DEFAULT 0",
    )
    .await?;
    ensure_column_in(
        tx,
        "local_lead_consumer_state",
        "approved_engine",
        "ALTER TABLE local_lead_consumer_state ADD COLUMN approved_engine TEXT",
    )
    .await?;
    ensure_column_in(
        tx,
        "local_lead_consumer_state",
        "approved_model",
        "ALTER TABLE local_lead_consumer_state ADD COLUMN approved_model TEXT",
    )
    .await?;
    ensure_column_in(
        tx,
        "local_lead_assessments",
        "lease_owner",
        "ALTER TABLE local_lead_assessments ADD COLUMN lease_owner TEXT",
    )
    .await?;
    ensure_column_in(
        tx,
        "local_lead_assessments",
        "lease_token",
        "ALTER TABLE local_lead_assessments ADD COLUMN lease_token TEXT",
    )
    .await?;
    ensure_column_in(
        tx,
        "local_lead_assessments",
        "lease_until_ms",
        "ALTER TABLE local_lead_assessments ADD COLUMN lease_until_ms INTEGER",
    )
    .await?;
    ensure_column_in(
        tx,
        "local_lead_assessments",
        "model_budget_reserved",
        "ALTER TABLE local_lead_assessments ADD COLUMN model_budget_reserved INTEGER NOT NULL DEFAULT 0",
    )
    .await?;
    Ok(())
}

/// Resolves or creates the stable non-prunable `root_requirement_id` inside an existing
/// `SQLite` write transaction, binding `task_id`, `plan_id`, `topic`, `milestone_id`, and
/// any `predecessor_task_id` into the same lineage so plan version bumps and replacement
/// tasks always accumulate onto the original root requirement ledger.
///
/// # Errors
/// Returns a `SnapshotStoreError` when `SQLite` queries fail.
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(crate) async fn resolve_or_register_requirement_root_in(
    tx: &mut Transaction<'_, Sqlite>,
    repo_key: &str,
    task_id: Option<&str>,
    plan_id: Option<&str>,
    topic: Option<&str>,
    milestone_id: Option<&str>,
    predecessor_task_id: Option<&str>,
    now_ms: i64,
) -> Result<String, SnapshotStoreError> {
    let mut resolved: Option<String> = None;

    for (kind, id_opt) in [
        ("task", predecessor_task_id),
        ("task", task_id),
        ("plan", plan_id),
        ("topic", topic),
        ("milestone", milestone_id),
    ] {
        if resolved.is_some() {
            break;
        }
        if let Some(id) = id_opt.map(str::trim).filter(|v| !v.is_empty()) {
            resolved = sqlx::query_scalar(
                "SELECT root_requirement_id FROM local_requirement_lineage
                 WHERE repo_key = ?1 AND entity_kind = ?2 AND entity_id = ?3",
            )
            .bind(repo_key)
            .bind(kind)
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?;
        }
    }

    let mut inferred_topic = topic
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned);
    if inferred_topic.is_none()
        && let Some(tid) = task_id.map(str::trim).filter(|v| !v.is_empty())
    {
        inferred_topic = sqlx::query_scalar(
            "SELECT topic FROM local_lead_requests WHERE repo = ?1 AND task_id = ?2 LIMIT 1",
        )
        .bind(repo_key)
        .bind(tid)
        .fetch_optional(&mut **tx)
        .await?;
        if resolved.is_none()
            && let Some(ref found_topic) = inferred_topic
        {
            resolved = sqlx::query_scalar(
                "SELECT root_requirement_id FROM local_requirement_lineage
                 WHERE repo_key = ?1 AND entity_kind = 'topic' AND entity_id = ?2",
            )
            .bind(repo_key)
            .bind(found_topic)
            .fetch_optional(&mut **tx)
            .await?;
        }
    }

    let mut inferred_milestone = milestone_id
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned);
    if inferred_milestone.is_none()
        && let Some(tid) = task_id.map(str::trim).filter(|v| !v.is_empty())
    {
        inferred_milestone = sqlx::query_scalar(
            "SELECT milestone_id FROM local_milestone_tasks
             WHERE repo_key = ?1 AND task_id = ?2 LIMIT 1",
        )
        .bind(repo_key)
        .bind(tid)
        .fetch_optional(&mut **tx)
        .await?;
    }

    // If task belongs to a milestone, inherit the milestone's parent_topic root lineage too.
    if let Some(ref mid) = inferred_milestone
        && let Some(parent_topic) = sqlx::query_scalar::<_, String>(
            "SELECT parent_topic FROM local_milestones WHERE repo_key = ?1 AND id = ?2",
        )
        .bind(repo_key)
        .bind(mid)
        .fetch_optional(&mut **tx)
        .await?
    {
        if resolved.is_none() {
            resolved = sqlx::query_scalar(
                "SELECT root_requirement_id FROM local_requirement_lineage
                 WHERE repo_key = ?1 AND entity_kind = 'topic' AND entity_id = ?2",
            )
            .bind(repo_key)
            .bind(&parent_topic)
            .fetch_optional(&mut **tx)
            .await?;
        }
        if inferred_topic.is_none() {
            inferred_topic = Some(parent_topic);
        }
    }

    let root_id = resolved.unwrap_or_else(|| {
        if let Some(ref t) = inferred_topic {
            format!(
                "req-topic-{}",
                &sha256_hex(&format!("{repo_key}|{t}"))[..24]
            )
        } else if let Some(tid) = task_id.map(str::trim).filter(|v| !v.is_empty()) {
            format!("req-task-{tid}")
        } else if let Some(pid) = plan_id.map(str::trim).filter(|v| !v.is_empty()) {
            format!("req-plan-{pid}")
        } else if let Some(ref mid) = inferred_milestone {
            format!("req-ms-{mid}")
        } else {
            format!("req-{}", Uuid::new_v4().simple())
        }
    });

    sqlx::query(
        "INSERT INTO local_requirement_cost_ledger (
            repo_key, root_requirement_id, topic, milestone_id, updated_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(repo_key, root_requirement_id) DO UPDATE SET
            topic = COALESCE(local_requirement_cost_ledger.topic, excluded.topic),
            milestone_id = COALESCE(excluded.milestone_id, local_requirement_cost_ledger.milestone_id),
            updated_at_ms = CASE
                WHEN excluded.updated_at_ms > local_requirement_cost_ledger.updated_at_ms
                THEN excluded.updated_at_ms
                ELSE local_requirement_cost_ledger.updated_at_ms
            END",
    )
    .bind(repo_key)
    .bind(&root_id)
    .bind(&inferred_topic)
    .bind(&inferred_milestone)
    .bind(now_ms)
    .execute(&mut **tx)
    .await?;

    for (kind, id_opt) in [
        ("task", predecessor_task_id),
        ("task", task_id),
        ("plan", plan_id),
        ("topic", inferred_topic.as_deref()),
        ("milestone", inferred_milestone.as_deref()),
    ] {
        if let Some(id) = id_opt.map(str::trim).filter(|v| !v.is_empty()) {
            sqlx::query(
                "INSERT OR IGNORE INTO local_requirement_lineage (
                    repo_key, entity_kind, entity_id, root_requirement_id, created_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5)",
            )
            .bind(repo_key)
            .bind(kind)
            .bind(id)
            .bind(&root_id)
            .bind(now_ms)
            .execute(&mut **tx)
            .await?;
        }
    }

    Ok(root_id)
}

/// Checks whether the root requirement ledger still allows another rework cycle.
///
/// # Errors
/// Returns a `SnapshotStoreError` when `SQLite` queries fail.
pub(crate) async fn check_requirement_rework_budget_in(
    tx: &mut Transaction<'_, Sqlite>,
    repo_key: &str,
    root_requirement_id: &str,
) -> Result<bool, SnapshotStoreError> {
    let row: Option<(i64, i64, i64)> = sqlx::query_as(
        "SELECT rework_count, max_rework_limit, extra_budget_authorized
         FROM local_requirement_cost_ledger
         WHERE repo_key = ?1 AND root_requirement_id = ?2",
    )
    .bind(repo_key)
    .bind(root_requirement_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.is_none_or(|(used, limit, extra)| used < limit.saturating_add(extra)))
}

/// Checks whether the root requirement ledger still allows another pipeline start.
///
/// # Errors
/// Returns a `SnapshotStoreError` when `SQLite` queries fail.
pub(crate) async fn check_requirement_start_budget_in(
    tx: &mut Transaction<'_, Sqlite>,
    repo_key: &str,
    root_requirement_id: &str,
) -> Result<bool, SnapshotStoreError> {
    let row: Option<(i64, i64, i64)> = sqlx::query_as(
        "SELECT start_count, max_start_limit, extra_budget_authorized
         FROM local_requirement_cost_ledger
         WHERE repo_key = ?1 AND root_requirement_id = ?2",
    )
    .bind(repo_key)
    .bind(root_requirement_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.is_none_or(|(used, limit, extra)| used < limit.saturating_add(extra.saturating_mul(2))))
}

/// Atomically increments start count on the root requirement ledger.
///
/// # Errors
/// Returns a `SnapshotStoreError` when `SQLite` updates fail.
pub(crate) async fn record_requirement_start_in(
    tx: &mut Transaction<'_, Sqlite>,
    repo_key: &str,
    root_requirement_id: &str,
    now_ms: i64,
) -> Result<(), SnapshotStoreError> {
    sqlx::query(
        "UPDATE local_requirement_cost_ledger
         SET start_count = start_count + 1,
             updated_at_ms = ?1
         WHERE repo_key = ?2 AND root_requirement_id = ?3",
    )
    .bind(now_ms)
    .bind(repo_key)
    .bind(root_requirement_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Atomically increments rework count on the root requirement ledger.
///
/// # Errors
/// Returns a `SnapshotStoreError` when `SQLite` updates fail.
pub(crate) async fn record_requirement_rework_in(
    tx: &mut Transaction<'_, Sqlite>,
    repo_key: &str,
    root_requirement_id: &str,
    now_ms: i64,
) -> Result<(), SnapshotStoreError> {
    sqlx::query(
        "UPDATE local_requirement_cost_ledger
         SET rework_count = rework_count + 1,
             updated_at_ms = ?1
         WHERE repo_key = ?2 AND root_requirement_id = ?3",
    )
    .bind(now_ms)
    .bind(repo_key)
    .bind(root_requirement_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn merge_token_source(current: &str, incoming: &str) -> &'static str {
    let incoming_norm = match incoming {
        "reported" => "reported",
        "estimated" => "estimated",
        "unknown" => "unknown",
        _ => "none",
    };
    if incoming_norm == "none" {
        return match current {
            "reported" => "reported",
            "estimated" => "estimated",
            "mixed" => "mixed",
            "unknown" => "unknown",
            _ => "none",
        };
    }
    match (current, incoming_norm) {
        ("none", s) => s,
        ("reported", "reported") => "reported",
        ("estimated", "estimated") => "estimated",
        ("unknown", "unknown") => "unknown",
        _ => "mixed",
    }
}

/// Atomically records run duration and token usage (or marks unknown tokens explicitly)
/// on the non-prunable root requirement ledger.
///
/// # Errors
/// Returns a `SnapshotStoreError` when `SQLite` queries fail.
pub(crate) async fn record_requirement_run_usage_in(
    tx: &mut Transaction<'_, Sqlite>,
    repo_key: &str,
    root_requirement_id: &str,
    duration_ms: i64,
    tokens_used: Option<i64>,
    token_source: &str,
    now_ms: i64,
) -> Result<(), SnapshotStoreError> {
    let current_source: Option<String> = sqlx::query_scalar(
        "SELECT token_source FROM local_requirement_cost_ledger
         WHERE repo_key = ?1 AND root_requirement_id = ?2",
    )
    .bind(repo_key)
    .bind(root_requirement_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(current_source) = current_source else {
        return Ok(());
    };
    let effective_source = if tokens_used.is_some() {
        if token_source == "estimated" {
            "estimated"
        } else {
            "reported"
        }
    } else {
        "unknown"
    };
    let next_source = merge_token_source(&current_source, effective_source);
    let safe_duration = duration_ms.max(0);
    let (delta_tokens, known_inc, unknown_inc) = match tokens_used {
        Some(tokens) if tokens >= 0 => (tokens, 1_i64, 0_i64),
        _ => (0_i64, 0_i64, 1_i64),
    };
    sqlx::query(
        "UPDATE local_requirement_cost_ledger
         SET run_count = run_count + 1,
             total_duration_ms = total_duration_ms + ?1,
             total_tokens = total_tokens + ?2,
             known_token_runs = known_token_runs + ?3,
             unknown_token_runs = unknown_token_runs + ?4,
             token_source = ?5,
             updated_at_ms = ?6
         WHERE repo_key = ?7 AND root_requirement_id = ?8",
    )
    .bind(safe_duration)
    .bind(delta_tokens)
    .bind(known_inc)
    .bind(unknown_inc)
    .bind(next_source)
    .bind(now_ms)
    .bind(repo_key)
    .bind(root_requirement_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn ensure_requirement_cost_ledger_in(
    tx: &mut Transaction<'_, Sqlite>,
    repo_key: &str,
    root_requirement_id: &str,
    topic: Option<&str>,
    milestone_id: Option<&str>,
    now_ms: i64,
) -> Result<(), SnapshotStoreError> {
    sqlx::query(
        "INSERT INTO local_requirement_cost_ledger (
            repo_key, root_requirement_id, topic, milestone_id, updated_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(repo_key, root_requirement_id) DO UPDATE SET
            topic = COALESCE(local_requirement_cost_ledger.topic, excluded.topic),
            milestone_id = COALESCE(excluded.milestone_id, local_requirement_cost_ledger.milestone_id),
            updated_at_ms = CASE
                WHEN excluded.updated_at_ms > local_requirement_cost_ledger.updated_at_ms
                THEN excluded.updated_at_ms
                ELSE local_requirement_cost_ledger.updated_at_ms
            END",
    )
    .bind(repo_key)
    .bind(root_requirement_id)
    .bind(topic.map(str::trim).filter(|s| !s.is_empty()))
    .bind(milestone_id.map(str::trim).filter(|s| !s.is_empty()))
    .bind(now_ms)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn bill_assessment_ledger_in(
    tx: &mut Transaction<'_, Sqlite>,
    repo_key: &str,
    root_requirement_id: Option<&str>,
    topic: Option<&str>,
    milestone_id: Option<&str>,
    already_reserved: bool,
    attempted_model: bool,
    duration_ms: i64,
    tokens_used: Option<i64>,
    token_source: &str,
    now_ms: i64,
) -> Result<(), SnapshotStoreError> {
    let Some(root_id) = root_requirement_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    ensure_requirement_cost_ledger_in(tx, repo_key, root_id, topic, milestone_id, now_ms).await?;
    let current_source: String = sqlx::query_scalar(
        "SELECT token_source FROM local_requirement_cost_ledger
         WHERE repo_key = ?1 AND root_requirement_id = ?2",
    )
    .bind(repo_key)
    .bind(root_id)
    .fetch_one(&mut **tx)
    .await?;

    // If `begin_lead_assessment` already pre-reserved 1 model slot:
    // - attempted_model == true  => delta 0 (no double-charge!)
    // - attempted_model == false => delta -1 (release unused pre-reservation safely)
    // If not pre-reserved:
    // - attempted_model == true  => delta +1
    // - attempted_model == false => delta 0
    let model_delta: i64 = match (already_reserved, attempted_model) {
        (true, true) | (false, false) => 0,
        (true, false) => -1,
        (false, true) => 1,
    };
    let next_source = if attempted_model {
        let incoming = if tokens_used.is_some() {
            token_source
        } else {
            "unknown"
        };
        merge_token_source(&current_source, incoming)
    } else {
        merge_token_source(&current_source, "none")
    };
    let (delta_tokens, known_inc, unknown_inc) = if attempted_model {
        match tokens_used {
            Some(t) if t >= 0 => (t, 1_i64, 0_i64),
            _ => (0_i64, 0_i64, 1_i64),
        }
    } else {
        (0_i64, 0_i64, 0_i64)
    };
    sqlx::query(
        "UPDATE local_requirement_cost_ledger
         SET assessment_count = assessment_count + 1,
             model_assessment_count = MAX(0, model_assessment_count + ?1),
             total_duration_ms = total_duration_ms + ?2,
             total_tokens = total_tokens + ?3,
             known_token_runs = known_token_runs + ?4,
             unknown_token_runs = unknown_token_runs + ?5,
             token_source = ?6,
             updated_at_ms = ?7
         WHERE repo_key = ?8 AND root_requirement_id = ?9",
    )
    .bind(model_delta)
    .bind(duration_ms.max(0))
    .bind(delta_tokens)
    .bind(known_inc)
    .bind(unknown_inc)
    .bind(next_source)
    .bind(now_ms)
    .bind(repo_key)
    .bind(root_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Atomically emits an outbox event inside the caller's `SQLite` transaction.
///
/// Guarantees:
/// - Exact duplicate `(repo_key, dedup_key)` is deduplicated without creating extra rows.
/// - `handled_by_rework = true` events are isolated from `handled_by_rework = false` events.
/// - Consecutive `routine` events for the same `(repo_key, object_type, object_id)` coalesce
///   monotonically into the single pending routine row without letting older out-of-order
///   revisions overwrite newer summaries or regress already-acknowledged progress, and without
///   touching or overwriting any `important` or `critical` event.
/// - Independent of `local_pipeline_plans` so plan-less events and evicted plans persist.
///
/// # Errors
/// Returns a `SnapshotStoreError` when `SQLite` queries fail.
#[allow(clippy::too_many_lines)]
pub(crate) async fn emit_outbox_event_in(
    tx: &mut Transaction<'_, Sqlite>,
    event: &NewLeadOutboxEvent<'_>,
) -> Result<Option<i64>, SnapshotStoreError> {
    let base_dedup = compute_outbox_dedup_key(
        event.repo_key,
        event.object_type,
        event.object_id,
        event.revision,
        event.trigger_kind,
        event.evidence_digest,
    );
    let dedup_key = if event.handled_by_rework {
        sha256_hex(&format!("rw1|{base_dedup}"))
    } else {
        base_dedup
    };

    let exists: Option<i64> = sqlx::query_scalar(
        "SELECT sequence FROM local_lead_outbox_events WHERE repo_key = ?1 AND dedup_key = ?2",
    )
    .bind(event.repo_key)
    .bind(&dedup_key)
    .fetch_optional(&mut **tx)
    .await?;
    if exists.is_some() {
        return Ok(None);
    }

    if event.priority == OutboxPriority::Routine && !event.handled_by_rework {
        let existing_routine: Option<(i64, i64, i64)> = sqlx::query_as(
            "SELECT sequence, revision, updated_at_ms FROM local_lead_outbox_events
             WHERE repo_key = ?1 AND object_type = ?2 AND object_id = ?3
               AND priority = 'routine' AND handled_by_rework = 0 AND status = 'pending'
             ORDER BY sequence DESC LIMIT 1",
        )
        .bind(event.repo_key)
        .bind(event.object_type)
        .bind(event.object_id)
        .fetch_optional(&mut **tx)
        .await?;

        if let Some((seq, cur_rev, cur_updated_ms)) = existing_routine {
            let is_newer = event.revision > cur_rev
                || (event.revision == cur_rev && event.occurred_at_ms >= cur_updated_ms);
            if is_newer {
                sqlx::query(
                    "UPDATE local_lead_outbox_events
                     SET revision = ?1,
                         trigger_kind = ?2,
                         dedup_key = ?3,
                         evidence_digest = ?4,
                         scope_json = ?5,
                         summary_json = ?6,
                         root_requirement_id = COALESCE(?7, root_requirement_id),
                         milestone_id = COALESCE(?8, milestone_id),
                         topic = COALESCE(?9, topic),
                         task_id = COALESCE(?10, task_id),
                         plan_id = COALESCE(?11, plan_id),
                         plan_version = COALESCE(?12, plan_version),
                         coalesced_count = coalesced_count + 1,
                         updated_at_ms = ?13
                     WHERE sequence = ?14 AND status = 'pending' AND priority = 'routine' AND handled_by_rework = 0",
                )
                .bind(event.revision)
                .bind(event.trigger_kind)
                .bind(&dedup_key)
                .bind(event.evidence_digest)
                .bind(event.scope_json)
                .bind(event.summary_json)
                .bind(event.root_requirement_id)
                .bind(event.milestone_id)
                .bind(event.topic)
                .bind(event.task_id)
                .bind(event.plan_id)
                .bind(event.plan_version)
                .bind(event.occurred_at_ms)
                .bind(seq)
                .execute(&mut **tx)
                .await?;
            } else {
                // Out-of-order older routine event: count coalescing without overwriting newer revision/summary!
                sqlx::query(
                    "UPDATE local_lead_outbox_events
                     SET coalesced_count = coalesced_count + 1
                     WHERE sequence = ?1 AND status = 'pending' AND priority = 'routine' AND handled_by_rework = 0",
                )
                .bind(seq)
                .execute(&mut **tx)
                .await?;
            }
            return Ok(Some(seq));
        }

        // Prevent already-leased or already-acknowledged routine progress from regressing on stale replay!
        let max_seen_rev: Option<i64> = sqlx::query_scalar(
            "SELECT MAX(revision) FROM local_lead_outbox_events
             WHERE repo_key = ?1 AND object_type = ?2 AND object_id = ?3
               AND priority = 'routine' AND handled_by_rework = 0
               AND status IN ('leased', 'processed', 'skipped')",
        )
        .bind(event.repo_key)
        .bind(event.object_type)
        .bind(event.object_id)
        .fetch_one(&mut **tx)
        .await?;
        if max_seen_rev.is_some_and(|max_rev| event.revision <= max_rev) {
            return Ok(None);
        }
    }

    let event_id = format!("evt-{}", Uuid::new_v4().simple());
    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO local_lead_outbox_events (
            event_id, repo_key, repository_id, object_type, object_id, revision,
            trigger_kind, priority, dedup_key, evidence_digest, scope_json, summary_json,
            root_requirement_id, milestone_id, topic, task_id, plan_id, plan_version,
            handled_by_rework, status, next_attempt_at_ms, occurred_at_ms, updated_at_ms
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6,
            ?7, ?8, ?9, ?10, ?11, ?12,
            ?13, ?14, ?15, ?16, ?17, ?18,
            ?19, 'pending', 0, ?20, ?20
         )
         RETURNING sequence",
    )
    .bind(&event_id)
    .bind(event.repo_key)
    .bind(event.repository_id)
    .bind(event.object_type)
    .bind(event.object_id)
    .bind(event.revision)
    .bind(event.trigger_kind)
    .bind(event.priority.as_str())
    .bind(&dedup_key)
    .bind(event.evidence_digest)
    .bind(event.scope_json)
    .bind(event.summary_json)
    .bind(event.root_requirement_id)
    .bind(event.milestone_id)
    .bind(event.topic)
    .bind(event.task_id)
    .bind(event.plan_id)
    .bind(event.plan_version)
    .bind(event.handled_by_rework)
    .bind(event.occurred_at_ms)
    .fetch_one(&mut **tx)
    .await?;

    Ok(Some(seq))
}

impl LocalSnapshotStore {
    /// Emits a standalone outbox event inside its own `BEGIN IMMEDIATE` transaction.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` persistence fails.
    pub async fn emit_lead_outbox_event(
        &self,
        event: &NewLeadOutboxEvent<'_>,
    ) -> Result<Option<i64>, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let seq = emit_outbox_event_in(&mut tx, event).await?;
        tx.commit().await?;
        Ok(seq)
    }

    /// Reclaims ONLY genuinely expired outbox leases left behind by a crashed or disconnected owner.
    /// Live leases belonging to healthy processes/windows are never disturbed.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` updates fail.
    pub async fn reclaim_expired_lead_outbox_leases(
        &self,
        now_ms: i64,
    ) -> Result<u64, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let reclaimed = sqlx::query(
            "UPDATE local_lead_outbox_events
             SET status = 'pending',
                 lease_owner = NULL,
                 lease_token = NULL,
                 lease_until_ms = NULL,
                 updated_at_ms = ?1
             WHERE status = 'leased'
               AND (lease_until_ms IS NULL OR lease_until_ms <= ?1)",
        )
        .bind(now_ms)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        tx.commit().await?;
        Ok(reclaimed)
    }

    /// Claims the next eligible unacknowledged outbox event using an atomic `BEGIN IMMEDIATE` lease.
    /// Respects `next_attempt_at_ms` backoff so busy seats never trigger retry storms.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` operations fail.
    pub async fn claim_next_lead_outbox_event(
        &self,
        lease_owner: &str,
        lease_ms: i64,
        now_ms: i64,
        repo_filter: Option<&str>,
    ) -> Result<Option<LeadOutboxEvent>, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;

        sqlx::query(
            "UPDATE local_lead_outbox_events
             SET status = 'pending',
                 lease_owner = NULL,
                 lease_token = NULL,
                 lease_until_ms = NULL,
                 updated_at_ms = ?1
             WHERE status = 'leased'
               AND (lease_until_ms IS NULL OR lease_until_ms <= ?1)",
        )
        .bind(now_ms)
        .execute(&mut *tx)
        .await?;

        let candidate_seq: Option<i64> = sqlx::query_scalar(
            "SELECT e.sequence
             FROM local_lead_outbox_events e
             LEFT JOIN local_lead_consumer_state c ON c.repo_key = e.repo_key
             WHERE e.status = 'pending'
               AND e.next_attempt_at_ms <= ?2
               AND COALESCE(c.paused, 0) = 0
               AND (?1 IS NULL OR e.repo_key = ?1)
             ORDER BY
               CASE e.priority
                 WHEN 'critical' THEN 0
                 WHEN 'important' THEN 1
                 ELSE 2
               END ASC,
               e.sequence ASC
             LIMIT 1",
        )
        .bind(repo_filter)
        .bind(now_ms)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(sequence) = candidate_seq else {
            tx.commit().await?;
            return Ok(None);
        };

        let lease_token = format!("lease-{}", Uuid::new_v4().simple());
        let lease_until_ms = now_ms.saturating_add(lease_ms.max(1_000));
        let affected = sqlx::query(
            "UPDATE local_lead_outbox_events
             SET status = 'leased',
                 lease_owner = ?1,
                 lease_token = ?2,
                 lease_until_ms = ?3,
                 attempts = attempts + 1,
                 updated_at_ms = ?4
             WHERE sequence = ?5 AND status = 'pending'",
        )
        .bind(lease_owner)
        .bind(&lease_token)
        .bind(lease_until_ms)
        .bind(now_ms)
        .bind(sequence)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if affected != 1 {
            tx.commit().await?;
            return Ok(None);
        }

        let claimed: LeadOutboxEvent =
            sqlx::query_as("SELECT * FROM local_lead_outbox_events WHERE sequence = ?1")
                .bind(sequence)
                .fetch_one(&mut *tx)
                .await?;
        tx.commit().await?;
        Ok(Some(claimed))
    }

    /// Atomically renews both an active outbox lease and its companion running assessment lease.
    /// Fails (`Ok(false)`) immediately if the repository was paused or another worker took over.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` updates fail.
    pub async fn renew_lead_assessment_lease(
        &self,
        repo_key: &str,
        sequence: i64,
        assessment_id: &str,
        lease_token: &str,
        lease_ms: i64,
        now_ms: i64,
    ) -> Result<bool, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let paused: bool = sqlx::query_scalar(
            "SELECT COALESCE((SELECT paused FROM local_lead_consumer_state WHERE repo_key = ?1), 0)",
        )
        .bind(repo_key)
        .fetch_one(&mut *tx)
        .await?;
        if paused {
            tx.commit().await?;
            return Ok(false);
        }
        let lease_until_ms = now_ms.saturating_add(lease_ms.max(1_000));
        let outbox_ok = sqlx::query(
            "UPDATE local_lead_outbox_events
             SET lease_until_ms = ?1,
                 updated_at_ms = ?2
             WHERE sequence = ?3 AND status = 'leased'
               AND lease_token = ?4 AND lease_until_ms > ?2",
        )
        .bind(lease_until_ms)
        .bind(now_ms)
        .bind(sequence)
        .bind(lease_token)
        .execute(&mut *tx)
        .await?
        .rows_affected()
            == 1;
        if !outbox_ok {
            tx.commit().await?;
            return Ok(false);
        }
        sqlx::query(
            "UPDATE local_lead_assessments
             SET lease_until_ms = ?1,
                 updated_at_ms = ?2
             WHERE id = ?3 AND repo_key = ?4
               AND status IN ('queued', 'running') AND lease_token = ?5",
        )
        .bind(lease_until_ms)
        .bind(now_ms)
        .bind(assessment_id)
        .bind(repo_key)
        .bind(lease_token)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(true)
    }

    /// Acknowledges a leased outbox event (`processed`, `skipped`, `superseded`, or `failed`)
    /// and advances the repository's durable consumer cursor inside the same transaction.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` operations fail.
    pub async fn acknowledge_lead_outbox_event(
        &self,
        sequence: i64,
        lease_token: &str,
        final_status: &str,
        last_error: Option<&str>,
        now_ms: i64,
    ) -> Result<bool, SnapshotStoreError> {
        let status = match final_status {
            "processed" | "skipped" | "superseded" | "failed" => final_status,
            _ => "processed",
        };
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let repo_key: Option<String> = sqlx::query_scalar(
            "UPDATE local_lead_outbox_events
             SET status = ?1,
                 lease_owner = NULL,
                 lease_token = NULL,
                 lease_until_ms = NULL,
                 last_error = ?2,
                 updated_at_ms = ?3,
                 acknowledged_at_ms = ?3
             WHERE sequence = ?4 AND status = 'leased'
               AND lease_token = ?5 AND lease_until_ms > ?3
             RETURNING repo_key",
        )
        .bind(status)
        .bind(last_error)
        .bind(now_ms)
        .bind(sequence)
        .bind(lease_token)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(repo_key) = repo_key else {
            tx.commit().await?;
            return Ok(false);
        };

        sqlx::query(
            "INSERT INTO local_lead_consumer_state (
                repo_key, mode, paused, last_cursor_seq, last_processed_at_ms, updated_at_ms
             ) VALUES (?1, 'advisory_only', 0, ?2, ?3, ?3)
             ON CONFLICT(repo_key) DO UPDATE SET
                last_cursor_seq = CASE
                    WHEN excluded.last_cursor_seq > local_lead_consumer_state.last_cursor_seq
                    THEN excluded.last_cursor_seq
                    ELSE local_lead_consumer_state.last_cursor_seq
                END,
                last_processed_at_ms = excluded.last_processed_at_ms,
                updated_at_ms = excluded.updated_at_ms",
        )
        .bind(&repo_key)
        .bind(sequence)
        .bind(now_ms)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(true)
    }

    /// Releases a leased event back to `pending` with an explicit backoff window so busy
    /// seats, foreground preemption, or single retries never cause spin loops or retry storms.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` operations fail.
    pub async fn release_lead_outbox_event_with_backoff(
        &self,
        sequence: i64,
        lease_token: &str,
        reason: Option<&str>,
        backoff_ms: i64,
        now_ms: i64,
    ) -> Result<bool, SnapshotStoreError> {
        let next_at = now_ms.saturating_add(backoff_ms.max(0));
        let affected = sqlx::query(
            "UPDATE local_lead_outbox_events
             SET status = 'pending',
                 lease_owner = NULL,
                 lease_token = NULL,
                 lease_until_ms = NULL,
                 next_attempt_at_ms = ?1,
                 last_error = COALESCE(?2, last_error),
                 updated_at_ms = ?3
             WHERE sequence = ?4 AND status = 'leased' AND lease_token = ?5",
        )
        .bind(next_at)
        .bind(reason)
        .bind(now_ms)
        .bind(sequence)
        .bind(lease_token)
        .execute(&self.pool)
        .await?
        .rows_affected();
        Ok(affected == 1)
    }

    /// Loads consumer state (mode, pause status, explicit model approval, cursor) for a repository.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` queries fail.
    pub async fn get_lead_consumer_state(
        &self,
        repo_key: &str,
    ) -> Result<LeadConsumerState, SnapshotStoreError> {
        let row: Option<LeadConsumerState> =
            sqlx::query_as("SELECT * FROM local_lead_consumer_state WHERE repo_key = ?1")
                .bind(repo_key)
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.unwrap_or_else(|| LeadConsumerState::default_for(repo_key)))
    }

    /// Updates consumer operating mode, pause state, and explicit approved engine/model lock.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` operations fail.
    #[allow(clippy::too_many_lines)]
    pub async fn set_lead_consumer_control(
        &self,
        repo_key: &str,
        update: &LeadConsumerControlUpdate<'_>,
    ) -> Result<LeadConsumerState, SnapshotStoreError> {
        let now_ms = Utc::now().timestamp_millis();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let current = sqlx::query_as::<_, LeadConsumerState>(
            "SELECT * FROM local_lead_consumer_state WHERE repo_key = ?1",
        )
        .bind(repo_key)
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or_else(|| LeadConsumerState::default_for(repo_key));

        let next_mode = update
            .mode
            .map_or_else(|| current.mode.clone(), |m| m.as_str().to_owned());
        let next_paused = update.paused.unwrap_or(current.paused);
        let next_reason = if next_paused {
            update
                .paused_reason
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or(current.paused_reason)
        } else {
            None
        };
        let next_paused_at = if next_paused {
            current.paused_at_ms.or(Some(now_ms))
        } else {
            None
        };
        let next_engine = match update.approved_engine {
            Some(opt) => opt
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            None => current.approved_engine,
        };
        let next_model = match update.approved_model {
            Some(opt) => opt
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            None => current.approved_model,
        };
        let has_locked_pair = next_engine.is_some() && next_model.is_some();
        if update.model_assessment_enabled == Some(true) && !has_locked_pair {
            return Err(SnapshotStoreError::OrchestratorConflict(
                "explicit_model_lock_required::Both an approved read-only engine and an explicit non-empty model must be locked before enabling background model assessments."
                    .into(),
            ));
        }
        let next_model_enabled = if has_locked_pair {
            update
                .model_assessment_enabled
                .unwrap_or(current.model_assessment_enabled)
        } else {
            false
        };

        sqlx::query(
            "INSERT INTO local_lead_consumer_state (
                repo_key, mode, paused, paused_reason, paused_at_ms,
                model_assessment_enabled, approved_engine, approved_model,
                last_cursor_seq, last_processed_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(repo_key) DO UPDATE SET
                mode = excluded.mode,
                paused = excluded.paused,
                paused_reason = excluded.paused_reason,
                paused_at_ms = excluded.paused_at_ms,
                model_assessment_enabled = excluded.model_assessment_enabled,
                approved_engine = excluded.approved_engine,
                approved_model = excluded.approved_model,
                updated_at_ms = excluded.updated_at_ms",
        )
        .bind(repo_key)
        .bind(&next_mode)
        .bind(next_paused)
        .bind(&next_reason)
        .bind(next_paused_at)
        .bind(next_model_enabled)
        .bind(&next_engine)
        .bind(&next_model)
        .bind(current.last_cursor_seq)
        .bind(current.last_processed_at_ms)
        .bind(now_ms)
        .execute(&mut *tx)
        .await?;

        // Pausing immediately revokes active outbox leases and marks in-flight assessments
        // cancelled so no stale worker can finish or apply after pause.
        if next_paused {
            sqlx::query(
                "UPDATE local_lead_outbox_events
                 SET status = 'pending',
                     lease_owner = NULL,
                     lease_token = NULL,
                     lease_until_ms = NULL,
                     updated_at_ms = ?1
                 WHERE repo_key = ?2 AND status = 'leased'",
            )
            .bind(now_ms)
            .bind(repo_key)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "UPDATE local_lead_assessments
                 SET status = 'cancelled',
                     failure_reason = COALESCE(failure_reason, 'paused_by_user'),
                     lease_until_ms = NULL,
                     updated_at_ms = ?1
                 WHERE repo_key = ?2 AND status IN ('queued', 'running')",
            )
            .bind(now_ms)
            .bind(repo_key)
            .execute(&mut *tx)
            .await?;
        } else {
            // Safe resume resets any backoff timers for this repo so eligible pending items re-evaluate promptly.
            sqlx::query(
                "UPDATE local_lead_outbox_events
                 SET next_attempt_at_ms = 0,
                     updated_at_ms = ?1
                 WHERE repo_key = ?2 AND status = 'pending' AND next_attempt_at_ms > ?1",
            )
            .bind(now_ms)
            .bind(repo_key)
            .execute(&mut *tx)
            .await?;
        }

        let updated: LeadConsumerState =
            sqlx::query_as("SELECT * FROM local_lead_consumer_state WHERE repo_key = ?1")
                .bind(repo_key)
                .fetch_one(&mut *tx)
                .await?;
        tx.commit().await?;
        Ok(updated)
    }

    /// Atomically begins a Lead assessment bound to the caller's active outbox lease, enforcing:
    /// - Caller STILL owns the active outbox lease and repo is not paused
    /// - At most 1 live (`lease_until_ms > now_ms`) active assessment per milestone
    /// - At most 1 successful (`completed`) assessment per `(repo_key, dedup_key)`
    /// - At most `MAX_ASSESSMENT_FAILURE_RETRIES` (1) reasoned retry after failure
    /// - Root requirement model assessment budget when `used_model == true`.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` operations fail.
    #[allow(clippy::too_many_lines)]
    pub async fn begin_lead_assessment(
        &self,
        input: &BeginLeadAssessmentInput<'_>,
    ) -> Result<BeginAssessmentOutcome, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;

        // Reclaim ONLY genuinely expired assessments so live other-process assessments stay intact.
        sqlx::query(
            "UPDATE local_lead_assessments
             SET status = 'cancelled',
                 failure_reason = COALESCE(failure_reason, 'lease_expired'),
                 lease_until_ms = NULL,
                 updated_at_ms = ?1
             WHERE status IN ('queued', 'running')
               AND (lease_until_ms IS NULL OR lease_until_ms <= ?1)",
        )
        .bind(input.now_ms)
        .execute(&mut *tx)
        .await?;

        // Verify caller still holds a valid, unpaused outbox lease.
        let lease_valid: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM local_lead_outbox_events e
                LEFT JOIN local_lead_consumer_state c ON c.repo_key = e.repo_key
                WHERE e.sequence = ?1 AND e.repo_key = ?2
                  AND e.status = 'leased'
                  AND e.lease_token = ?3
                  AND e.lease_until_ms > ?4
                  AND COALESCE(c.paused, 0) = 0
             )",
        )
        .bind(input.event_sequence)
        .bind(input.repo_key)
        .bind(input.lease_token)
        .bind(input.now_ms)
        .fetch_one(&mut *tx)
        .await?;
        if !lease_valid {
            tx.commit().await?;
            return Ok(BeginAssessmentOutcome::LeaseLost);
        }

        let already_completed: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM local_lead_assessments
                WHERE repo_key = ?1 AND dedup_key = ?2 AND status = 'completed'
             )",
        )
        .bind(input.repo_key)
        .bind(input.dedup_key)
        .fetch_one(&mut *tx)
        .await?;
        if already_completed {
            tx.commit().await?;
            return Ok(BeginAssessmentOutcome::AlreadySucceeded);
        }

        let failed_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM local_lead_assessments
             WHERE repo_key = ?1 AND dedup_key = ?2 AND status = 'failed'",
        )
        .bind(input.repo_key)
        .bind(input.dedup_key)
        .fetch_one(&mut *tx)
        .await?;
        if failed_count > MAX_ASSESSMENT_FAILURE_RETRIES {
            tx.commit().await?;
            return Ok(BeginAssessmentOutcome::RetryLimitReached);
        }

        if let Some(mid) = input.milestone_id.map(str::trim).filter(|v| !v.is_empty()) {
            let milestone_running: bool = sqlx::query_scalar(
                "SELECT EXISTS(
                    SELECT 1 FROM local_lead_assessments
                    WHERE repo_key = ?1 AND milestone_id = ?2
                      AND status IN ('queued', 'running')
                      AND lease_until_ms > ?3
                 )",
            )
            .bind(input.repo_key)
            .bind(mid)
            .bind(input.now_ms)
            .fetch_one(&mut *tx)
            .await?;
            if milestone_running {
                tx.commit().await?;
                return Ok(BeginAssessmentOutcome::MilestoneBusy);
            }
        }

        let mut model_budget_reserved = false;
        if input.used_model {
            let Some(root_id) = input
                .root_requirement_id
                .map(str::trim)
                .filter(|v| !v.is_empty())
            else {
                tx.commit().await?;
                return Ok(BeginAssessmentOutcome::MissingRootRequirement);
            };
            // Atomically ensure root ledger exists and pre-reserve 1 model assessment slot inside
            // BEGIN IMMEDIATE so concurrent different milestones on the same root can never overspend
            // and crashes/cancellations remain billed.
            ensure_requirement_cost_ledger_in(
                &mut tx,
                input.repo_key,
                root_id,
                input.topic,
                input.milestone_id,
                input.now_ms,
            )
            .await?;
            let reserved = sqlx::query(
                "UPDATE local_requirement_cost_ledger
                 SET model_assessment_count = model_assessment_count + 1,
                     updated_at_ms = ?1
                 WHERE repo_key = ?2 AND root_requirement_id = ?3
                   AND model_assessment_count < (max_assessment_limit + extra_budget_authorized)",
            )
            .bind(input.now_ms)
            .bind(input.repo_key)
            .bind(root_id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
            if reserved != 1 {
                tx.commit().await?;
                return Ok(BeginAssessmentOutcome::BudgetExhausted);
            }
            model_budget_reserved = true;
        }

        sqlx::query(
            "INSERT INTO local_lead_assessments (
                id, repo_key, event_sequence, event_id, dedup_key,
                root_requirement_id, milestone_id, topic, task_id, plan_id, plan_version,
                trigger_kind, mode, used_model, engine, model, status, severity,
                conclusion, policy_revision_at_start, lease_owner, lease_token, lease_until_ms,
                model_budget_reserved, retry_count, created_at_ms, updated_at_ms
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5,
                ?6, ?7, ?8, ?9, ?10, ?11,
                ?12, ?13, ?14, ?15, ?16, 'running', 'routine',
                '', ?17, ?18, ?19, ?20,
                ?21, ?22, ?23, ?23
             )",
        )
        .bind(input.id)
        .bind(input.repo_key)
        .bind(input.event_sequence)
        .bind(input.event_id)
        .bind(input.dedup_key)
        .bind(input.root_requirement_id)
        .bind(input.milestone_id)
        .bind(input.topic)
        .bind(input.task_id)
        .bind(input.plan_id)
        .bind(input.plan_version)
        .bind(input.trigger_kind)
        .bind(input.mode.as_str())
        .bind(input.used_model)
        .bind(input.engine)
        .bind(input.model)
        .bind(input.policy_revision_at_start)
        .bind(input.lease_owner)
        .bind(input.lease_token)
        .bind(input.lease_until_ms)
        .bind(model_budget_reserved)
        .bind(failed_count)
        .bind(input.now_ms)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(BeginAssessmentOutcome::Started {
            retry_count: failed_count,
        })
    }

    /// Atomically CAS-verifies lease ownership, consumer pause/mode, policy revision,
    /// and task/milestone authoritative state; finalizes the assessment; bills model attempt
    /// costs (including failed/empty attempts); persists the verifiable user-facing dispatch
    /// in `local_lead_topic_dispatches` (plus `local_lead_action_idempotency`); and acknowledges
    /// the outbox event + advances cursor in ONE `BEGIN IMMEDIATE` `SQLite` transaction.
    ///
    /// Zero crash window between action, visible effect, and acknowledgement.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` operations fail.
    #[allow(clippy::too_many_lines)]
    pub async fn commit_lead_follow_up_outcome(
        &self,
        input: &CommitLeadFollowUpInput<'_>,
    ) -> Result<CommitLeadFollowUpOutcome, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;

        // 1. Atomic CAS check on outbox lease ownership and expiry.
        let lease_held: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM local_lead_outbox_events
                WHERE sequence = ?1 AND repo_key = ?2
                  AND status = 'leased'
                  AND lease_token = ?3
                  AND lease_until_ms > ?4
             )",
        )
        .bind(input.event_sequence)
        .bind(input.repo_key)
        .bind(input.expected_lease_token)
        .bind(input.now_ms)
        .fetch_one(&mut *tx)
        .await?;

        let mut cas_failure: Option<(&'static str, String)> = if lease_held {
            None
        } else {
            Some((
                "lease_lost_or_expired",
                "Worker lost outbox lease before committing outcome.".into(),
            ))
        };

        // 2. Atomic CAS check on consumer pause, mode, and explicit model lock.
        if cas_failure.is_none() {
            let consumer = sqlx::query_as::<_, LeadConsumerState>(
                "SELECT * FROM local_lead_consumer_state WHERE repo_key = ?1",
            )
            .bind(input.repo_key)
            .fetch_optional(&mut *tx)
            .await?
            .unwrap_or_else(|| LeadConsumerState::default_for(input.repo_key));
            if consumer.paused {
                cas_failure = Some((
                    "consumer_paused",
                    "Follow-up consumer was paused before commit.".into(),
                ));
            } else if input.require_authorized_auto_mode
                && LeadFollowUpMode::parse(&consumer.mode) != LeadFollowUpMode::AuthorizedAuto
            {
                cas_failure = Some((
                    "advisory_only_mode",
                    "Consumer mode is advisory_only; automatic action commit denied.".into(),
                ));
            } else if input.require_model_assessment_enabled
                && (!consumer.model_assessment_enabled
                    || consumer.approved_engine.as_deref() != input.expected_approved_engine
                    || consumer.approved_model.as_deref() != input.expected_approved_model)
            {
                cas_failure = Some((
                    "model_authority_changed",
                    "Model assessment opt-in or locked engine/model changed before commit.".into(),
                ));
            }
        }

        // 3. Atomic CAS check on project policy revision & subsequent decision revocation.
        if cas_failure.is_none() {
            let current_policy_rev: i64 = sqlx::query_scalar(
                "SELECT COALESCE((SELECT revision FROM local_pipeline_policy WHERE repo_key = ?1), 0)",
            )
            .bind(input.repo_key)
            .fetch_one(&mut *tx)
            .await?;
            if current_policy_rev != input.expected_policy_revision {
                cas_failure = Some((
                    "policy_revision_changed",
                    format!(
                        "Policy revision changed ({} -> {current_policy_rev}) before commit.",
                        input.expected_policy_revision
                    ),
                ));
            }
        }
        if cas_failure.is_none() && !input.is_revocation_notice {
            let revoked_after: bool = sqlx::query_scalar(
                "SELECT EXISTS(
                    SELECT 1 FROM local_lead_outbox_events
                    WHERE repo_key = ?1 AND sequence > ?2 AND trigger_kind = 'decision_revoked'
                 )",
            )
            .bind(input.repo_key)
            .bind(input.event_sequence)
            .fetch_one(&mut *tx)
            .await?;
            if revoked_after {
                cas_failure = Some((
                    "decision_revoked",
                    "A project decision was revoked after this event was emitted.".into(),
                ));
            }
        }

        // 4. Atomic CAS check on task, latest plan version, and milestone graph revision.
        if cas_failure.is_none() && !input.is_revocation_notice {
            if let Some(tid) = input.task_id {
                let req_inactive: bool = sqlx::query_scalar(
                    "SELECT EXISTS(
                        SELECT 1 FROM local_lead_requests
                        WHERE repo = ?1 AND task_id = ?2 AND state IN ('frozen', 'replaced')
                     )",
                )
                .bind(input.repo_key)
                .bind(tid)
                .fetch_one(&mut *tx)
                .await?;
                if req_inactive {
                    cas_failure = Some((
                        "task_frozen_or_cancelled",
                        format!("Task '{tid}' became frozen or replaced before commit."),
                    ));
                } else {
                    // Inspect ONLY the latest plan for this task so an old paused plan never poisons a newer plan.
                    let latest_plan: Option<(String, i64, bool)> = sqlx::query_as(
                        "SELECT plan_id, plan_version, paused FROM local_pipeline_plans
                         WHERE repo_key = ?1 AND task_id = ?2
                         ORDER BY submitted_at_ms DESC, plan_id, plan_version DESC LIMIT 1",
                    )
                    .bind(input.repo_key)
                    .bind(tid)
                    .fetch_optional(&mut *tx)
                    .await?;
                    if let Some((latest_pid, latest_ver, latest_paused)) = latest_plan {
                        let cancelled: bool = sqlx::query_scalar(
                            "SELECT EXISTS(
                                SELECT 1 FROM local_pipeline_events
                                WHERE plan_id = ?1 AND plan_version = ?2 AND kind = 'task_cancelled'
                             )",
                        )
                        .bind(&latest_pid)
                        .bind(latest_ver)
                        .fetch_one(&mut *tx)
                        .await?;
                        if latest_paused || cancelled {
                            cas_failure = Some((
                                "task_frozen_or_cancelled",
                                format!("Latest plan for task '{tid}' is paused or cancelled."),
                            ));
                        } else if let Some(exp_pid) = input.expected_plan_id
                            && (latest_pid != exp_pid
                                || input
                                    .expected_plan_version
                                    .is_some_and(|exp_ver| latest_ver != exp_ver))
                        {
                            cas_failure = Some((
                                "plan_superseded",
                                format!(
                                    "Task '{tid}' moved to a newer plan ({latest_pid} v{latest_ver})."
                                ),
                            ));
                        }
                    } else if input.expected_plan_id.is_some() && input.require_target_exists {
                        cas_failure = Some((
                            "missing_plan",
                            format!("Expected pipeline plan for task '{tid}' no longer exists."),
                        ));
                    }
                }
            } else if let Some(exp_pid) = input.expected_plan_id {
                let plan_row: Option<(i64, bool)> = sqlx::query_as(
                    "SELECT plan_version, paused FROM local_pipeline_plans
                     WHERE repo_key = ?1 AND plan_id = ?2
                     ORDER BY plan_version DESC LIMIT 1",
                )
                .bind(input.repo_key)
                .bind(exp_pid)
                .fetch_optional(&mut *tx)
                .await?;
                match plan_row {
                    Some((latest_ver, paused))
                        if paused
                            || input
                                .expected_plan_version
                                .is_some_and(|exp_ver| latest_ver != exp_ver) =>
                    {
                        cas_failure = Some((
                            "plan_superseded",
                            format!("Plan '{exp_pid}' was paused or superseded."),
                        ));
                    }
                    None if input.require_target_exists => {
                        cas_failure = Some((
                            "missing_plan",
                            format!("Plan '{exp_pid}' no longer exists."),
                        ));
                    }
                    _ => {}
                }
            }
            if cas_failure.is_none()
                && let Some(mid) = input.milestone_id
            {
                let ms_row: Option<(bool, bool, bool, i64, Option<i64>)> = sqlx::query_as(
                    "SELECT paused, cancelled, frozen, graph_revision, authorized_revision
                     FROM local_milestones WHERE repo_key = ?1 AND id = ?2",
                )
                .bind(input.repo_key)
                .bind(mid)
                .fetch_optional(&mut *tx)
                .await?;
                match ms_row {
                    Some((paused, cancelled, frozen, graph_rev, auth_rev)) => {
                        if paused || cancelled || frozen {
                            cas_failure = Some((
                                "milestone_inactive",
                                format!("Milestone '{mid}' became paused, cancelled, or frozen."),
                            ));
                        } else if input
                            .expected_milestone_graph_revision
                            .is_some_and(|exp_rev| graph_rev != exp_rev)
                        {
                            cas_failure = Some((
                                "milestone_revision_changed",
                                format!(
                                    "Milestone '{mid}' graph_revision changed to {graph_rev} before commit."
                                ),
                            ));
                        } else if input.require_milestone_authorized && auth_rev != Some(graph_rev)
                        {
                            cas_failure = Some((
                                "unauthorized_milestone",
                                format!("Milestone '{mid}' is not authorized at current revision."),
                            ));
                        }
                    }
                    None if input.require_target_exists => {
                        cas_failure = Some((
                            "missing_milestone",
                            format!("Milestone '{mid}' no longer exists."),
                        ));
                    }
                    None => {}
                }
            }
        }

        let already_reserved: bool = sqlx::query_scalar(
            "SELECT COALESCE((SELECT model_budget_reserved FROM local_lead_assessments WHERE id = ?1 AND repo_key = ?2), 0)",
        )
        .bind(input.assessment_id)
        .bind(input.repo_key)
        .fetch_one(&mut *tx)
        .await?;

        let token_source = match input.token_source {
            "reported" | "estimated" | "unknown" => input.token_source,
            _ => "none",
        };

        // If any atomic CAS check failed: supersede assessment, still bill any real model attempt
        // (without double-counting a pre-reserved slot), NEVER emit visible dispatches, and NEVER
        // touch an outbox event whose lease we lost.
        if let Some((code, reason)) = cas_failure {
            sqlx::query(
                "UPDATE local_lead_assessments
                 SET status = 'superseded',
                     used_model = ?1,
                     engine = COALESCE(?2, engine),
                     model = COALESCE(?3, model),
                     permission_result = ?4,
                     failure_reason = ?5,
                     duration_ms = ?6,
                     tokens_used = ?7,
                     token_source = ?8,
                     lease_until_ms = NULL,
                     model_budget_reserved = 0,
                     updated_at_ms = ?9
                 WHERE id = ?10 AND repo_key = ?11",
            )
            .bind(input.attempted_model)
            .bind(input.engine)
            .bind(input.model)
            .bind(code)
            .bind(&reason)
            .bind(input.duration_ms.max(0))
            .bind(input.tokens_used)
            .bind(token_source)
            .bind(input.now_ms)
            .bind(input.assessment_id)
            .bind(input.repo_key)
            .execute(&mut *tx)
            .await?;

            bill_assessment_ledger_in(
                &mut tx,
                input.repo_key,
                input.root_requirement_id,
                input.topic,
                input.milestone_id,
                already_reserved,
                input.attempted_model,
                input.duration_ms,
                input.tokens_used,
                token_source,
                input.now_ms,
            )
            .await?;

            // Only acknowledge the outbox event as superseded if we STILL held its lease
            // (never clobber another worker's lease or a newly paused pending row!).
            if lease_held && code != "consumer_paused" {
                sqlx::query(
                    "UPDATE local_lead_outbox_events
                     SET status = 'superseded',
                         lease_owner = NULL,
                         lease_token = NULL,
                         lease_until_ms = NULL,
                         last_error = ?1,
                         updated_at_ms = ?2,
                         acknowledged_at_ms = ?2
                     WHERE sequence = ?3 AND status = 'leased' AND lease_token = ?4",
                )
                .bind(format!("{code}::{reason}"))
                .bind(input.now_ms)
                .bind(input.event_sequence)
                .bind(input.expected_lease_token)
                .execute(&mut *tx)
                .await?;
            }

            tx.commit().await?;
            return Ok(CommitLeadFollowUpOutcome::LostLeaseOrAuthority { code, reason });
        }

        // All CAS checks passed: finalize assessment, bill cost ledger, persist real dispatch,
        // and acknowledge outbox + cursor in ONE atomic commit!
        let status = match input.assessment_status {
            "completed" | "superseded" | "cancelled" | "failed" | "skipped" => {
                input.assessment_status
            }
            _ => "completed",
        };
        let severity = match input.severity {
            "attention" | "critical" => input.severity,
            _ => "routine",
        };

        sqlx::query(
            "UPDATE local_lead_assessments
             SET status = ?1,
                 severity = ?2,
                 used_model = ?3,
                 engine = COALESCE(?4, engine),
                 model = COALESCE(?5, model),
                 conclusion = ?6,
                 completed_summary = ?7,
                 pending_verification = ?8,
                 blockers_json = ?9,
                 decision_needed = ?10,
                 next_step = ?11,
                 recommended_action_json = ?12,
                 permission_result = ?13,
                 failure_reason = ?14,
                 duration_ms = ?15,
                 tokens_used = ?16,
                 token_source = ?17,
                 lease_until_ms = NULL,
                 model_budget_reserved = 0,
                 updated_at_ms = ?18
             WHERE id = ?19 AND repo_key = ?20",
        )
        .bind(status)
        .bind(severity)
        .bind(input.attempted_model)
        .bind(input.engine)
        .bind(input.model)
        .bind(input.conclusion)
        .bind(input.completed_summary)
        .bind(input.pending_verification)
        .bind(input.blockers_json)
        .bind(input.decision_needed)
        .bind(input.next_step)
        .bind(input.recommended_action_json)
        .bind(input.permission_result)
        .bind(input.failure_reason)
        .bind(input.duration_ms.max(0))
        .bind(input.tokens_used)
        .bind(token_source)
        .bind(input.now_ms)
        .bind(input.assessment_id)
        .bind(input.repo_key)
        .execute(&mut *tx)
        .await?;

        bill_assessment_ledger_in(
            &mut tx,
            input.repo_key,
            input.root_requirement_id,
            input.topic,
            input.milestone_id,
            already_reserved,
            input.attempted_model,
            input.duration_ms,
            input.tokens_used,
            token_source,
            input.now_ms,
        )
        .await?;

        let mut dispatched_new = false;
        let mut idempotent_replayed = false;
        if let Some(ref d) = input.dispatch {
            let inserted = sqlx::query(
                "INSERT OR IGNORE INTO local_lead_topic_dispatches (
                    dispatch_key, repo_key, assessment_id, event_sequence,
                    milestone_id, topic, root_requirement_id, trigger_kind,
                    dispatch_kind, severity, conclusion, completed_summary,
                    pending_verification, blockers_json, decision_needed, next_step,
                    evidence_digest, action_applied, acknowledged, created_at_ms, updated_at_ms
                 ) VALUES (
                    ?1, ?2, ?3, ?4,
                    ?5, ?6, ?7, ?8,
                    ?9, ?10, ?11, ?12,
                    ?13, ?14, ?15, ?16,
                    ?17, ?18, 0, ?19, ?19
                 )",
            )
            .bind(d.dispatch_key)
            .bind(input.repo_key)
            .bind(input.assessment_id)
            .bind(input.event_sequence)
            .bind(input.milestone_id)
            .bind(input.topic)
            .bind(input.root_requirement_id)
            .bind(input.trigger_kind)
            .bind(d.dispatch_kind)
            .bind(severity)
            .bind(input.conclusion)
            .bind(input.completed_summary)
            .bind(input.pending_verification)
            .bind(input.blockers_json)
            .bind(input.decision_needed)
            .bind(input.next_step)
            .bind(input.evidence_digest)
            .bind(d.action_applied)
            .bind(input.now_ms)
            .execute(&mut *tx)
            .await?
            .rows_affected();

            dispatched_new = inserted == 1;
            idempotent_replayed = inserted == 0;

            let receipt_status = if d.action_applied {
                "applied"
            } else {
                "blocked"
            };
            sqlx::query(
                "INSERT OR IGNORE INTO local_lead_action_idempotency (
                    action_key, repo_key, assessment_id, action_kind, target_id,
                    status, result_json, created_at_ms, updated_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
            )
            .bind(d.dispatch_key)
            .bind(input.repo_key)
            .bind(input.assessment_id)
            .bind(d.action_kind)
            .bind(d.target_id)
            .bind(receipt_status)
            .bind(d.result_json)
            .bind(input.now_ms)
            .execute(&mut *tx)
            .await?;
        }

        let outbox_status = match input.outbox_final_status {
            "processed" | "skipped" | "superseded" | "failed" => input.outbox_final_status,
            _ => "processed",
        };
        sqlx::query(
            "UPDATE local_lead_outbox_events
             SET status = ?1,
                 lease_owner = NULL,
                 lease_token = NULL,
                 lease_until_ms = NULL,
                 last_error = ?2,
                 updated_at_ms = ?3,
                 acknowledged_at_ms = ?3
             WHERE sequence = ?4 AND status = 'leased' AND lease_token = ?5",
        )
        .bind(outbox_status)
        .bind(input.failure_reason)
        .bind(input.now_ms)
        .bind(input.event_sequence)
        .bind(input.expected_lease_token)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "INSERT INTO local_lead_consumer_state (
                repo_key, mode, paused, last_cursor_seq, last_processed_at_ms, updated_at_ms
             ) VALUES (?1, 'advisory_only', 0, ?2, ?3, ?3)
             ON CONFLICT(repo_key) DO UPDATE SET
                last_cursor_seq = CASE
                    WHEN excluded.last_cursor_seq > local_lead_consumer_state.last_cursor_seq
                    THEN excluded.last_cursor_seq
                    ELSE local_lead_consumer_state.last_cursor_seq
                END,
                last_processed_at_ms = excluded.last_processed_at_ms,
                updated_at_ms = excluded.updated_at_ms",
        )
        .bind(input.repo_key)
        .bind(input.event_sequence)
        .bind(input.now_ms)
        .execute(&mut *tx)
        .await?;

        let assessment: LeadAssessmentRecord =
            sqlx::query_as("SELECT * FROM local_lead_assessments WHERE id = ?1 AND repo_key = ?2")
                .bind(input.assessment_id)
                .bind(input.repo_key)
                .fetch_one(&mut *tx)
                .await?;

        tx.commit().await?;
        Ok(CommitLeadFollowUpOutcome::Committed {
            assessment: Box::new(assessment),
            dispatched_new,
            idempotent_replayed,
        })
    }

    /// Reports whether any `decision_revoked` outbox event occurred after `after_sequence` for `repo_key`.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` queries fail.
    pub async fn has_decision_revoked_after(
        &self,
        repo_key: &str,
        after_sequence: i64,
    ) -> Result<bool, SnapshotStoreError> {
        sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM local_lead_outbox_events
                WHERE repo_key = ?1 AND sequence > ?2 AND trigger_kind = 'decision_revoked'
             )",
        )
        .bind(repo_key)
        .bind(after_sequence)
        .fetch_one(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Records a failed or cancelled assessment attempt (always billing `attempted_model`
    /// cost/duration/unknown-token metrics without double-counting pre-reserved slots) and
    /// optionally releases the outbox lease with backoff for the single allowed reasoned retry.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` operations fail.
    #[allow(clippy::too_many_arguments, clippy::too_many_lines)]
    pub async fn record_failed_or_cancelled_assessment_attempt(
        &self,
        assessment_id: &str,
        repo_key: &str,
        event_sequence: i64,
        expected_lease_token: &str,
        root_requirement_id: Option<&str>,
        status: &str,
        failure_reason: &str,
        attempted_model: bool,
        engine: Option<&str>,
        model: Option<&str>,
        duration_ms: i64,
        release_with_backoff_ms: Option<i64>,
        now_ms: i64,
    ) -> Result<(), SnapshotStoreError> {
        let norm_status = match status {
            "cancelled" | "superseded" | "failed" => status,
            _ => "failed",
        };
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let reserved_row: Option<(bool, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT model_budget_reserved, topic, milestone_id
             FROM local_lead_assessments WHERE id = ?1 AND repo_key = ?2",
        )
        .bind(assessment_id)
        .bind(repo_key)
        .fetch_optional(&mut *tx)
        .await?;
        let (already_reserved, topic, milestone_id) = reserved_row.unwrap_or((false, None, None));

        sqlx::query(
            "UPDATE local_lead_assessments
             SET status = ?1,
                 used_model = ?2,
                 engine = COALESCE(?3, engine),
                 model = COALESCE(?4, model),
                 failure_reason = ?5,
                 duration_ms = ?6,
                 token_source = CASE WHEN ?2 = 1 THEN 'unknown' ELSE 'none' END,
                 lease_until_ms = NULL,
                 model_budget_reserved = 0,
                 updated_at_ms = ?7
             WHERE id = ?8 AND repo_key = ?9",
        )
        .bind(norm_status)
        .bind(attempted_model)
        .bind(engine)
        .bind(model)
        .bind(failure_reason)
        .bind(duration_ms.max(0))
        .bind(now_ms)
        .bind(assessment_id)
        .bind(repo_key)
        .execute(&mut *tx)
        .await?;

        bill_assessment_ledger_in(
            &mut tx,
            repo_key,
            root_requirement_id,
            topic.as_deref(),
            milestone_id.as_deref(),
            already_reserved,
            attempted_model,
            duration_ms,
            None,
            if attempted_model { "unknown" } else { "none" },
            now_ms,
        )
        .await?;

        if let Some(backoff_ms) = release_with_backoff_ms {
            let next_at = now_ms.saturating_add(backoff_ms.max(0));
            sqlx::query(
                "UPDATE local_lead_outbox_events
                 SET status = 'pending',
                     lease_owner = NULL,
                     lease_token = NULL,
                     lease_until_ms = NULL,
                     next_attempt_at_ms = ?1,
                     last_error = ?2,
                     updated_at_ms = ?3
                 WHERE sequence = ?4 AND status = 'leased' AND lease_token = ?5",
            )
            .bind(next_at)
            .bind(failure_reason)
            .bind(now_ms)
            .bind(event_sequence)
            .bind(expected_lease_token)
            .execute(&mut *tx)
            .await?;
        } else {
            let outbox_status = if norm_status == "failed" {
                "failed"
            } else {
                "superseded"
            };
            sqlx::query(
                "UPDATE local_lead_outbox_events
                 SET status = ?1,
                     lease_owner = NULL,
                     lease_token = NULL,
                     lease_until_ms = NULL,
                     last_error = ?2,
                     updated_at_ms = ?3,
                     acknowledged_at_ms = ?3
                 WHERE sequence = ?4 AND status = 'leased' AND lease_token = ?5",
            )
            .bind(outbox_status)
            .bind(failure_reason)
            .bind(now_ms)
            .bind(event_sequence)
            .bind(expected_lease_token)
            .execute(&mut *tx)
            .await?;
        }

        tx.commit().await?;
        Ok(())
    }

    /// Reconciles ONLY genuinely orphaned/expired running assessments (or rows left behind
    /// by `own_lease_owner`). Live assessments owned by other active processes/windows whose
    /// `lease_until_ms > now_ms` are NEVER cancelled.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` updates fail.
    pub async fn reconcile_interrupted_lead_assessments(
        &self,
        now_ms: i64,
        own_lease_owner: &str,
    ) -> Result<u64, SnapshotStoreError> {
        let affected = sqlx::query(
            "UPDATE local_lead_assessments
             SET status = 'cancelled',
                 failure_reason = COALESCE(failure_reason, 'interrupted_or_expired_lease'),
                 lease_until_ms = NULL,
                 updated_at_ms = ?1
             WHERE status IN ('queued', 'running')
               AND (lease_owner = ?2 OR lease_until_ms IS NULL OR lease_until_ms <= ?1)",
        )
        .bind(now_ms)
        .bind(own_lease_owner)
        .execute(&self.pool)
        .await?
        .rows_affected();
        Ok(affected)
    }

    /// Atomically claims a stable action idempotency key via `PRIMARY KEY (action_key)`.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` operations fail.
    pub async fn try_claim_lead_action(
        &self,
        action_key: &str,
        repo_key: &str,
        assessment_id: &str,
        action_kind: &str,
        target_id: &str,
        now_ms: i64,
    ) -> Result<ActionClaimOutcome, SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let inserted = sqlx::query(
            "INSERT OR IGNORE INTO local_lead_action_idempotency (
                action_key, repo_key, assessment_id, action_kind, target_id,
                status, result_json, created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, 'claimed', '{}', ?6, ?6)",
        )
        .bind(action_key)
        .bind(repo_key)
        .bind(assessment_id)
        .bind(action_kind)
        .bind(target_id)
        .bind(now_ms)
        .execute(&mut *tx)
        .await?
        .rows_affected();

        if inserted == 1 {
            tx.commit().await?;
            return Ok(ActionClaimOutcome::Claimed);
        }

        let existing: LeadActionReceipt =
            sqlx::query_as("SELECT * FROM local_lead_action_idempotency WHERE action_key = ?1")
                .bind(action_key)
                .fetch_one(&mut *tx)
                .await?;
        tx.commit().await?;
        Ok(ActionClaimOutcome::Duplicate(existing))
    }

    /// Finalizes a claimed action receipt (`applied`, `blocked`, or `failed`).
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` updates fail.
    pub async fn finalize_lead_action(
        &self,
        action_key: &str,
        status: &str,
        result_json: &str,
        now_ms: i64,
    ) -> Result<(), SnapshotStoreError> {
        let norm = match status {
            "applied" | "blocked" | "failed" => status,
            _ => "applied",
        };
        sqlx::query(
            "UPDATE local_lead_action_idempotency
             SET status = ?1,
                 result_json = ?2,
                 updated_at_ms = ?3
             WHERE action_key = ?4",
        )
        .bind(norm)
        .bind(result_json)
        .bind(now_ms)
        .bind(action_key)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Explicitly authorizes additional budget for a root requirement (never self-authorized by models).
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when the root requirement does not exist or `SQLite` fails.
    pub async fn authorize_requirement_extra_budget(
        &self,
        repo_key: &str,
        root_requirement_id: &str,
        extra_units: i64,
    ) -> Result<RequirementCostLedger, SnapshotStoreError> {
        if extra_units <= 0 || extra_units > 100 {
            return Err(SnapshotStoreError::OrchestratorConflict(
                "invalid_budget::Additional budget must be between 1 and 100 units.".into(),
            ));
        }
        let now_ms = Utc::now().timestamp_millis();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let affected = sqlx::query(
            "UPDATE local_requirement_cost_ledger
             SET extra_budget_authorized = extra_budget_authorized + ?1,
                 budget_revision = budget_revision + 1,
                 updated_at_ms = ?2
             WHERE repo_key = ?3 AND root_requirement_id = ?4",
        )
        .bind(extra_units)
        .bind(now_ms)
        .bind(repo_key)
        .bind(root_requirement_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if affected != 1 {
            return Err(SnapshotStoreError::OrchestratorConflict(
                "requirement_not_found::Root requirement cost ledger was not found.".into(),
            ));
        }
        let ledger: RequirementCostLedger = sqlx::query_as(
            "SELECT * FROM local_requirement_cost_ledger
             WHERE repo_key = ?1 AND root_requirement_id = ?2",
        )
        .bind(repo_key)
        .bind(root_requirement_id)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(ledger)
    }

    /// Acknowledges a critical/attention alert on both `local_lead_topic_dispatches` and
    /// `local_lead_assessments` atomically without deleting audit history.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` updates fail.
    pub async fn acknowledge_lead_assessment_alert(
        &self,
        repo_key: &str,
        assessment_id: &str,
    ) -> Result<bool, SnapshotStoreError> {
        let now_ms = Utc::now().timestamp_millis();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let a = sqlx::query(
            "UPDATE local_lead_assessments
             SET alert_acknowledged = 1,
                 updated_at_ms = ?1
             WHERE repo_key = ?2 AND id = ?3",
        )
        .bind(now_ms)
        .bind(repo_key)
        .bind(assessment_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        let d = sqlx::query(
            "UPDATE local_lead_topic_dispatches
             SET acknowledged = 1,
                 updated_at_ms = ?1
             WHERE repo_key = ?2 AND (assessment_id = ?3 OR dispatch_key = ?3)",
        )
        .bind(now_ms)
        .bind(repo_key)
        .bind(assessment_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        tx.commit().await?;
        Ok(a > 0 || d > 0)
    }

    /// Lists persisted verifiable topic dispatches for a repository, newest first.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` queries fail.
    pub async fn list_lead_topic_dispatches(
        &self,
        repo_key: &str,
        limit: i64,
    ) -> Result<Vec<LeadTopicDispatchRecord>, SnapshotStoreError> {
        sqlx::query_as(
            "SELECT * FROM local_lead_topic_dispatches
             WHERE repo_key = ?1
             ORDER BY updated_at_ms DESC, event_sequence DESC
             LIMIT ?2",
        )
        .bind(repo_key)
        .bind(limit.clamp(1, 200))
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Lists recent Lead assessments for a repository, newest first.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` queries fail.
    pub async fn list_lead_assessments(
        &self,
        repo_key: &str,
        limit: i64,
    ) -> Result<Vec<LeadAssessmentRecord>, SnapshotStoreError> {
        sqlx::query_as(
            "SELECT * FROM local_lead_assessments
             WHERE repo_key = ?1
             ORDER BY updated_at_ms DESC, event_sequence DESC
             LIMIT ?2",
        )
        .bind(repo_key)
        .bind(limit.clamp(1, 200))
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Lists recent outbox events for a repository, newest first.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` queries fail.
    pub async fn list_lead_outbox_events(
        &self,
        repo_key: &str,
        limit: i64,
    ) -> Result<Vec<LeadOutboxEvent>, SnapshotStoreError> {
        sqlx::query_as(
            "SELECT * FROM local_lead_outbox_events
             WHERE repo_key = ?1
             ORDER BY sequence DESC
             LIMIT ?2",
        )
        .bind(repo_key)
        .bind(limit.clamp(1, 500))
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Counts pending or leased outbox events for a repository.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` queries fail.
    pub async fn count_pending_lead_outbox_events(
        &self,
        repo_key: &str,
    ) -> Result<i64, SnapshotStoreError> {
        sqlx::query_scalar(
            "SELECT COUNT(*) FROM local_lead_outbox_events
             WHERE repo_key = ?1 AND status IN ('pending', 'leased')",
        )
        .bind(repo_key)
        .fetch_one(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Lists all non-prunable root requirement cost ledgers for a repository.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` queries fail.
    pub async fn list_requirement_cost_ledgers(
        &self,
        repo_key: &str,
    ) -> Result<Vec<RequirementCostLedger>, SnapshotStoreError> {
        sqlx::query_as(
            "SELECT * FROM local_requirement_cost_ledger
             WHERE repo_key = ?1
             ORDER BY updated_at_ms DESC",
        )
        .bind(repo_key)
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Loads one root requirement cost ledger by ID.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` queries fail.
    pub async fn get_requirement_cost_ledger(
        &self,
        repo_key: &str,
        root_requirement_id: &str,
    ) -> Result<Option<RequirementCostLedger>, SnapshotStoreError> {
        sqlx::query_as(
            "SELECT * FROM local_requirement_cost_ledger
             WHERE repo_key = ?1 AND root_requirement_id = ?2",
        )
        .bind(repo_key)
        .bind(root_requirement_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Resolves a task or plan to its root requirement ID if registered.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` queries fail.
    pub async fn lookup_requirement_root(
        &self,
        repo_key: &str,
        entity_kind: &str,
        entity_id: &str,
    ) -> Result<Option<String>, SnapshotStoreError> {
        sqlx::query_scalar(
            "SELECT root_requirement_id FROM local_requirement_lineage
             WHERE repo_key = ?1 AND entity_kind = ?2 AND entity_id = ?3",
        )
        .bind(repo_key)
        .bind(entity_kind)
        .bind(entity_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Registers or resolves a root requirement lineage outside an existing transaction.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` operations fail.
    #[allow(clippy::too_many_arguments)]
    pub async fn resolve_or_register_requirement_root(
        &self,
        repo_key: &str,
        task_id: Option<&str>,
        plan_id: Option<&str>,
        topic: Option<&str>,
        milestone_id: Option<&str>,
        predecessor_task_id: Option<&str>,
    ) -> Result<String, SnapshotStoreError> {
        let now_ms = Utc::now().timestamp_millis();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let root_id = resolve_or_register_requirement_root_in(
            &mut tx,
            repo_key,
            task_id,
            plan_id,
            topic,
            milestone_id,
            predecessor_task_id,
            now_ms,
        )
        .await?;
        tx.commit().await?;
        Ok(root_id)
    }

    /// Lists recent action receipts for a repository.
    ///
    /// # Errors
    /// Returns a `SnapshotStoreError` when `SQLite` queries fail.
    pub async fn list_lead_action_receipts(
        &self,
        repo_key: &str,
        limit: i64,
    ) -> Result<Vec<LeadActionReceipt>, SnapshotStoreError> {
        sqlx::query_as(
            "SELECT * FROM local_lead_action_idempotency
             WHERE repo_key = ?1
             ORDER BY created_at_ms DESC
             LIMIT ?2",
        )
        .bind(repo_key)
        .bind(limit.clamp(1, 200))
        .fetch_all(&self.pool)
        .await
        .map_err(Into::into)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::LOCAL_SCHEMA_VERSION;
    use std::collections::HashSet;

    fn routine_event<'a>(
        repo: &'a str,
        object_id: &'a str,
        revision: i64,
        digest: &'a str,
        now_ms: i64,
    ) -> NewLeadOutboxEvent<'a> {
        NewLeadOutboxEvent {
            repo_key: repo,
            repository_id: None,
            object_type: "task",
            object_id,
            revision,
            trigger_kind: "routine_progress",
            priority: OutboxPriority::Routine,
            evidence_digest: digest,
            scope_json: "{}",
            summary_json: r#"{"step":"progress"}"#,
            root_requirement_id: Some("req-1"),
            milestone_id: Some("ms-1"),
            topic: Some("topic-1"),
            task_id: Some(object_id),
            plan_id: Some("plan-1"),
            plan_version: Some(1),
            handled_by_rework: false,
            occurred_at_ms: now_ms,
        }
    }

    #[tokio::test]
    async fn migrates_v18_database_to_v19_with_advisory_only_default_and_local_isolation() {
        let root = std::env::temp_dir().join(format!("nodalstudio-v18-to-v19-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");

        let initial = LocalSnapshotStore::open_path(&database).await.unwrap();
        for tbl in [
            "local_lead_outbox_events",
            "local_lead_consumer_state",
            "local_lead_assessments",
            "local_lead_topic_dispatches",
            "local_lead_action_idempotency",
            "local_requirement_cost_ledger",
            "local_requirement_lineage",
        ] {
            sqlx::query(sqlx::AssertSqlSafe(format!("DROP TABLE IF EXISTS {tbl}")))
                .execute(&initial.pool)
                .await
                .unwrap();
        }
        sqlx::query("DELETE FROM local_schema_migrations WHERE version >= 19")
            .execute(&initial.pool)
            .await
            .unwrap();
        sqlx::query("PRAGMA user_version = 18")
            .execute(&initial.pool)
            .await
            .unwrap();
        initial.close().await;

        let migrated = LocalSnapshotStore::open_path(&database).await.unwrap();
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&migrated.pool)
            .await
            .unwrap();
        assert_eq!(version, LOCAL_SCHEMA_VERSION);
        assert!(database.with_extension("pre-v18.bak").exists());

        // Safe default MUST be advisory_only with model assessment disabled!
        let consumer = migrated.get_lead_consumer_state("repo-a").await.unwrap();
        assert_eq!(consumer.mode, "advisory_only");
        assert!(!consumer.model_assessment_enabled);
        assert!(consumer.approved_engine.is_none());

        let seq = migrated
            .emit_lead_outbox_event(&routine_event("repo-a", "task-1", 1, "d1", 1_000))
            .await
            .unwrap();
        assert!(seq.is_some());
        let workspace_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM workspace_records")
            .fetch_one(&migrated.pool)
            .await
            .unwrap();
        assert_eq!(workspace_count, 0);

        migrated.factory_reset().await.unwrap();
        assert!(
            migrated
                .list_lead_outbox_events("repo-a", 50)
                .await
                .unwrap()
                .is_empty()
        );
        migrated.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn coalesces_1000_routine_progress_events_without_overwriting_critical_failure() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-coalesce";

        for i in 0_i64..500 {
            let digest = format!("dig-a-{i}");
            store
                .emit_lead_outbox_event(&routine_event(repo, "task-1", i, &digest, 1_000 + i))
                .await
                .unwrap();
        }
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-1",
                revision: 500,
                trigger_kind: "step_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "fail-digest-1",
                scope_json: "{}",
                summary_json: r#"{"error":"regression"}"#,
                root_requirement_id: Some("req-1"),
                milestone_id: Some("ms-1"),
                topic: Some("topic-1"),
                task_id: Some("task-1"),
                plan_id: Some("plan-1"),
                plan_version: Some(1),
                handled_by_rework: false,
                occurred_at_ms: 2_000,
            })
            .await
            .unwrap();
        for i in 500_i64..1_000 {
            let digest = format!("dig-b-{i}");
            store
                .emit_lead_outbox_event(&routine_event(repo, "task-1", i, &digest, 2_001 + i))
                .await
                .unwrap();
        }

        let events = store.list_lead_outbox_events(repo, 50).await.unwrap();
        assert_eq!(events.len(), 2);
        let routine_row = events.iter().find(|e| e.priority == "routine").unwrap();
        assert_eq!(routine_row.coalesced_count, 1_000);
        assert_eq!(routine_row.revision, 999);

        let first = store
            .claim_next_lead_outbox_event("worker-1", 30_000, 5_000, Some(repo))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first.priority, "critical");
        assert_eq!(first.trigger_kind, "step_failed");
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn live_other_process_assessment_survives_reconcile_and_stale_worker_cannot_commit_after_pause()
     {
        let root = std::env::temp_dir().join(format!("nodalstudio-p4-cas-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");

        let conn_a = LocalSnapshotStore::open_path(&database).await.unwrap();
        let conn_b = LocalSnapshotStore::open_path(&database).await.unwrap();
        let repo = "repo-cas";

        conn_a
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-cas",
                revision: 1,
                trigger_kind: "step_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "dig-cas-1",
                scope_json: "{}",
                summary_json: "{}",
                root_requirement_id: None,
                milestone_id: Some("ms-cas"),
                topic: Some("topic-cas"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 10_000,
            })
            .await
            .unwrap();

        let claimed = conn_a
            .claim_next_lead_outbox_event("proc-a", 60_000, 10_100, Some(repo))
            .await
            .unwrap()
            .unwrap();
        let lease_tok = claimed.lease_token.clone().unwrap();

        let begin = conn_a
            .begin_lead_assessment(&BeginLeadAssessmentInput {
                id: "asm-live-a",
                repo_key: repo,
                event_sequence: claimed.sequence,
                event_id: &claimed.event_id,
                dedup_key: &claimed.dedup_key,
                root_requirement_id: None,
                milestone_id: Some("ms-cas"),
                topic: Some("topic-cas"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                trigger_kind: "step_failed",
                mode: LeadFollowUpMode::AdvisoryOnly,
                used_model: false,
                engine: None,
                model: None,
                policy_revision_at_start: 0,
                lease_owner: "proc-a",
                lease_token: &lease_tok,
                lease_until_ms: 70_100,
                now_ms: 10_100,
            })
            .await
            .unwrap();
        assert!(matches!(begin, BeginAssessmentOutcome::Started { .. }));

        // Process B starts up at 20_000 while proc-a's lease (70_100) is still live!
        // reconcile_interrupted_lead_assessments MUST NOT cancel proc-a's live assessment!
        let reconciled = conn_b
            .reconcile_interrupted_lead_assessments(20_000, "proc-b")
            .await
            .unwrap();
        assert_eq!(reconciled, 0);
        let live_row = conn_b
            .list_lead_assessments(repo, 10)
            .await
            .unwrap()
            .into_iter()
            .find(|r| r.id == "asm-live-a")
            .unwrap();
        assert_eq!(live_row.status, "running");

        // User pauses consumer via conn_b while proc-a is still running:
        conn_b
            .set_lead_consumer_control(
                repo,
                &LeadConsumerControlUpdate {
                    paused: Some(true),
                    paused_reason: Some("user_pause"),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        // Stale proc-a tries to commit its outcome + dispatch -> MUST be rejected atomically by CAS!
        let dispatch_key = compute_action_idempotency_key(
            repo,
            &claimed.dedup_key,
            "critical_alert",
            "task-cas",
            1,
        );
        let outcome = conn_a
            .commit_lead_follow_up_outcome(&CommitLeadFollowUpInput {
                assessment_id: "asm-live-a",
                repo_key: repo,
                event_sequence: claimed.sequence,
                expected_lease_token: &lease_tok,
                expected_policy_revision: 0,
                expected_plan_id: None,
                expected_plan_version: None,
                expected_milestone_graph_revision: None,
                expected_approved_engine: None,
                expected_approved_model: None,
                require_model_assessment_enabled: false,
                require_authorized_auto_mode: false,
                require_milestone_authorized: false,
                require_target_exists: false,
                is_revocation_notice: false,
                task_id: None,
                milestone_id: None,
                topic: Some("topic-cas"),
                root_requirement_id: None,
                trigger_kind: "step_failed",
                evidence_digest: "dig-cas-1",
                assessment_status: "completed",
                outbox_final_status: "processed",
                severity: "critical",
                conclusion: "Stale conclusion",
                completed_summary: "",
                pending_verification: "",
                blockers_json: "[]",
                decision_needed: None,
                next_step: "",
                recommended_action_json: None,
                permission_result: "not_applicable",
                failure_reason: None,
                attempted_model: false,
                engine: None,
                model: None,
                duration_ms: 10,
                tokens_used: None,
                token_source: "none",
                dispatch: Some(NewLeadTopicDispatch {
                    dispatch_key: &dispatch_key,
                    dispatch_kind: "critical_alert",
                    action_kind: "critical_alert",
                    target_id: "task-cas",
                    action_applied: false,
                    result_json: "{}",
                }),
                now_ms: 21_000,
            })
            .await
            .unwrap();
        assert!(matches!(
            outcome,
            CommitLeadFollowUpOutcome::LostLeaseOrAuthority { .. }
        ));
        // Zero visible dispatches written by stale worker!
        assert!(
            conn_b
                .list_lead_topic_dispatches(repo, 20)
                .await
                .unwrap()
                .is_empty()
        );

        // Resume consumer: event is cleanly claimed and committed ONCE by proc-b, creating 1 verifiable dispatch!
        conn_b
            .set_lead_consumer_control(
                repo,
                &LeadConsumerControlUpdate {
                    paused: Some(false),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let reclaimed = conn_b
            .claim_next_lead_outbox_event("proc-b", 60_000, 30_000, Some(repo))
            .await
            .unwrap()
            .unwrap();
        let tok_b = reclaimed.lease_token.clone().unwrap();
        conn_b
            .begin_lead_assessment(&BeginLeadAssessmentInput {
                id: "asm-live-b",
                repo_key: repo,
                event_sequence: reclaimed.sequence,
                event_id: &reclaimed.event_id,
                dedup_key: &reclaimed.dedup_key,
                root_requirement_id: None,
                milestone_id: Some("ms-cas"),
                topic: Some("topic-cas"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                trigger_kind: "step_failed",
                mode: LeadFollowUpMode::AdvisoryOnly,
                used_model: false,
                engine: None,
                model: None,
                policy_revision_at_start: 0,
                lease_owner: "proc-b",
                lease_token: &tok_b,
                lease_until_ms: 90_000,
                now_ms: 30_000,
            })
            .await
            .unwrap();
        let commit_b = conn_b
            .commit_lead_follow_up_outcome(&CommitLeadFollowUpInput {
                assessment_id: "asm-live-b",
                repo_key: repo,
                event_sequence: reclaimed.sequence,
                expected_lease_token: &tok_b,
                expected_policy_revision: 0,
                expected_plan_id: None,
                expected_plan_version: None,
                expected_milestone_graph_revision: None,
                expected_approved_engine: None,
                expected_approved_model: None,
                require_model_assessment_enabled: false,
                require_authorized_auto_mode: false,
                require_milestone_authorized: false,
                require_target_exists: false,
                is_revocation_notice: false,
                task_id: None,
                milestone_id: None,
                topic: Some("topic-cas"),
                root_requirement_id: None,
                trigger_kind: "step_failed",
                evidence_digest: "dig-cas-1",
                assessment_status: "completed",
                outbox_final_status: "processed",
                severity: "critical",
                conclusion: "Fresh conclusion after resume",
                completed_summary: "",
                pending_verification: "",
                blockers_json: "[]",
                decision_needed: Some("Confirm fix"),
                next_step: "Inspect failure",
                recommended_action_json: None,
                permission_result: "advisory_only_recorded",
                failure_reason: None,
                attempted_model: false,
                engine: None,
                model: None,
                duration_ms: 5,
                tokens_used: None,
                token_source: "none",
                dispatch: Some(NewLeadTopicDispatch {
                    dispatch_key: &dispatch_key,
                    dispatch_kind: "critical_alert",
                    action_kind: "critical_alert",
                    target_id: "task-cas",
                    action_applied: false,
                    result_json: r#"{"ok":true}"#,
                }),
                now_ms: 30_100,
            })
            .await
            .unwrap();
        match commit_b {
            CommitLeadFollowUpOutcome::Committed {
                dispatched_new,
                idempotent_replayed,
                ..
            } => {
                assert!(dispatched_new);
                assert!(!idempotent_replayed);
            }
            CommitLeadFollowUpOutcome::LostLeaseOrAuthority { code, reason } => {
                panic!("unexpected CAS failure: {code}: {reason}")
            }
        }
        let dispatches = conn_b.list_lead_topic_dispatches(repo, 20).await.unwrap();
        assert_eq!(dispatches.len(), 1);
        assert_eq!(dispatches[0].conclusion, "Fresh conclusion after resume");

        conn_b.close().await;
        conn_a.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn two_sqlite_connections_never_double_claim_outbox_or_action() {
        let root = std::env::temp_dir().join(format!("nodalstudio-p4-2conn-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");

        let conn_a = LocalSnapshotStore::open_path(&database).await.unwrap();
        let conn_b = LocalSnapshotStore::open_path(&database).await.unwrap();
        let repo = "repo-2conn";

        for i in 0_i64..20 {
            conn_a
                .emit_lead_outbox_event(&NewLeadOutboxEvent {
                    repo_key: repo,
                    repository_id: None,
                    object_type: "feedback",
                    object_id: &format!("fb-{i}"),
                    revision: i,
                    trigger_kind: "product_feedback",
                    priority: OutboxPriority::Important,
                    evidence_digest: &format!("fb-dig-{i}"),
                    scope_json: "{}",
                    summary_json: "{}",
                    root_requirement_id: Some("req-fb"),
                    milestone_id: None,
                    topic: Some("topic-fb"),
                    task_id: None,
                    plan_id: None,
                    plan_version: None,
                    handled_by_rework: false,
                    occurred_at_ms: 1_000 + i,
                })
                .await
                .unwrap();
        }

        let mut claimed_sequences = HashSet::new();
        for round in 0..10 {
            let now = 5_000 + round * 10;
            let (a, b) = tokio::join!(
                conn_a.claim_next_lead_outbox_event("win-a", 60_000, now, Some(repo)),
                conn_b.claim_next_lead_outbox_event("win-b", 60_000, now, Some(repo)),
            );
            for item in [a.unwrap(), b.unwrap()].into_iter().flatten() {
                assert!(claimed_sequences.insert(item.sequence));
            }
        }
        assert_eq!(claimed_sequences.len(), 20);

        let shared_key = compute_action_idempotency_key(repo, "d1", "dispatch", "t-1", 1);
        let (act_a, act_b) = tokio::join!(
            conn_a.try_claim_lead_action(&shared_key, repo, "asm-a", "dispatch", "t-1", 9_000),
            conn_b.try_claim_lead_action(&shared_key, repo, "asm-b", "dispatch", "t-1", 9_000),
        );
        let winners = [act_a.unwrap(), act_b.unwrap()]
            .into_iter()
            .filter(|res| matches!(res, ActionClaimOutcome::Claimed))
            .count();
        assert_eq!(winners, 1);

        conn_b.close().await;
        conn_a.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn root_requirement_cost_ledger_accumulates_across_plan_versions_and_replacement_tasks() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-cost";

        let root_1 = store
            .resolve_or_register_requirement_root(
                repo,
                Some("task-v1"),
                Some("plan-1"),
                Some("topic-auth"),
                Some("ms-1"),
                None,
            )
            .await
            .unwrap();
        let root_2 = store
            .resolve_or_register_requirement_root(
                repo,
                Some("task-v2"),
                Some("plan-2"),
                Some("topic-auth"),
                Some("ms-1"),
                Some("task-v1"),
            )
            .await
            .unwrap();
        assert_eq!(root_1, root_2);

        let mut tx = store.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        for i in 0_i64..DEFAULT_ROOT_MAX_REWORK {
            assert!(
                check_requirement_rework_budget_in(&mut tx, repo, &root_1)
                    .await
                    .unwrap()
            );
            record_requirement_rework_in(&mut tx, repo, &root_1, 1_000 + i)
                .await
                .unwrap();
        }
        assert!(
            !check_requirement_rework_budget_in(&mut tx, repo, &root_2)
                .await
                .unwrap()
        );
        record_requirement_run_usage_in(
            &mut tx,
            repo,
            &root_1,
            1_500,
            Some(420),
            "reported",
            2_000,
        )
        .await
        .unwrap();
        record_requirement_run_usage_in(&mut tx, repo, &root_2, 800, None, "unknown", 2_500)
            .await
            .unwrap();
        tx.commit().await.unwrap();

        let ledger = store
            .get_requirement_cost_ledger(repo, &root_1)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ledger.rework_count, DEFAULT_ROOT_MAX_REWORK);
        assert_eq!(ledger.run_count, 2);
        assert_eq!(ledger.total_duration_ms, 2_300);
        assert_eq!(ledger.total_tokens, 420);
        assert_eq!(ledger.known_token_runs, 1);
        assert_eq!(ledger.unknown_token_runs, 1);
        assert_eq!(ledger.token_source, "mixed");

        let boosted = store
            .authorize_requirement_extra_budget(repo, &root_1, 2)
            .await
            .unwrap();
        assert_eq!(boosted.extra_budget_authorized, 2);
        assert_eq!(boosted.budget_revision, 1);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn routine_outbox_never_regresses_on_out_of_order_or_after_ack_and_isolates_rework() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-mono";

        // Newer routine revision 10 arrives first with newer summary.
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "run",
                object_id: "plan-m1",
                revision: 10,
                trigger_kind: "step_completed",
                priority: OutboxPriority::Routine,
                evidence_digest: "dig-10",
                scope_json: "{}",
                summary_json: r#"{"step":"step-10"}"#,
                root_requirement_id: Some("req-m1"),
                milestone_id: None,
                topic: Some("topic-m1"),
                task_id: Some("task-m1"),
                plan_id: Some("plan-m1"),
                plan_version: Some(1),
                handled_by_rework: false,
                occurred_at_ms: 5_000,
            })
            .await
            .unwrap();

        // Out-of-order older revision 7 arrives while rev 10 is still pending:
        // MUST NOT overwrite rev 10's summary/trigger/revision!
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "run",
                object_id: "plan-m1",
                revision: 7,
                trigger_kind: "step_started",
                priority: OutboxPriority::Routine,
                evidence_digest: "dig-7",
                scope_json: "{}",
                summary_json: r#"{"step":"stale-7"}"#,
                root_requirement_id: Some("req-m1"),
                milestone_id: None,
                topic: Some("topic-m1"),
                task_id: Some("task-m1"),
                plan_id: Some("plan-m1"),
                plan_version: Some(1),
                handled_by_rework: false,
                occurred_at_ms: 4_000,
            })
            .await
            .unwrap();

        let pending = store.list_lead_outbox_events(repo, 20).await.unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].revision, 10);
        assert_eq!(pending[0].trigger_kind, "step_completed");
        assert_eq!(pending[0].summary_json, r#"{"step":"step-10"}"#);
        assert_eq!(pending[0].coalesced_count, 2);

        // Claim and acknowledge rev 10.
        let claimed = store
            .claim_next_lead_outbox_event("w1", 30_000, 6_000, Some(repo))
            .await
            .unwrap()
            .unwrap();
        assert!(
            store
                .acknowledge_lead_outbox_event(
                    claimed.sequence,
                    claimed.lease_token.as_deref().unwrap(),
                    "processed",
                    None,
                    6_100,
                )
                .await
                .unwrap()
        );

        // Out-of-order older rev 9 arrives AFTER rev 10 was already acknowledged -> MUST BE IGNORED!
        let regressed = store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "run",
                object_id: "plan-m1",
                revision: 9,
                trigger_kind: "step_started",
                priority: OutboxPriority::Routine,
                evidence_digest: "dig-9",
                scope_json: "{}",
                summary_json: r#"{"step":"stale-9"}"#,
                root_requirement_id: Some("req-m1"),
                milestone_id: None,
                topic: Some("topic-m1"),
                task_id: Some("task-m1"),
                plan_id: Some("plan-m1"),
                plan_version: Some(1),
                handled_by_rework: false,
                occurred_at_ms: 4_500,
            })
            .await
            .unwrap();
        assert!(regressed.is_none());
        assert_eq!(
            store.count_pending_lead_outbox_events(repo).await.unwrap(),
            0
        );

        // handled_by_rework = true MUST be isolated from handled_by_rework = false even on identical keys!
        let rw_true = store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-m1",
                revision: 1,
                trigger_kind: "step_failed",
                priority: OutboxPriority::Important,
                evidence_digest: "same-dig",
                scope_json: "{}",
                summary_json: "{}",
                root_requirement_id: Some("req-m1"),
                milestone_id: None,
                topic: Some("topic-m1"),
                task_id: Some("task-m1"),
                plan_id: Some("plan-m1"),
                plan_version: Some(1),
                handled_by_rework: true,
                occurred_at_ms: 7_000,
            })
            .await
            .unwrap();
        let rw_false = store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-m1",
                revision: 1,
                trigger_kind: "step_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "same-dig",
                scope_json: "{}",
                summary_json: "{}",
                root_requirement_id: Some("req-m1"),
                milestone_id: None,
                topic: Some("topic-m1"),
                task_id: Some("task-m1"),
                plan_id: Some("plan-m1"),
                plan_version: Some(1),
                handled_by_rework: false,
                occurred_at_ms: 7_001,
            })
            .await
            .unwrap();
        assert!(rw_true.is_some());
        assert!(rw_false.is_some());
        assert_ne!(rw_true, rw_false);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn concurrent_different_milestones_sharing_root_never_overspend_and_missing_root_blocked()
    {
        let root = std::env::temp_dir().join(format!("nodalstudio-p4-budget-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");

        let conn_a = LocalSnapshotStore::open_path(&database).await.unwrap();
        let conn_b = LocalSnapshotStore::open_path(&database).await.unwrap();
        let repo = "repo-root-race";

        // 1. Model assessment WITHOUT a root_requirement_id MUST be rejected fail-closed!
        conn_a
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-noroot",
                revision: 1,
                trigger_kind: "step_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "noroot-dig",
                scope_json: "{}",
                summary_json: "{}",
                root_requirement_id: None,
                milestone_id: None,
                topic: Some("topic-nr"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 1_000,
            })
            .await
            .unwrap();
        let nr = conn_a
            .claim_next_lead_outbox_event("w-nr", 60_000, 1_100, Some(repo))
            .await
            .unwrap()
            .unwrap();
        let nr_res = conn_a
            .begin_lead_assessment(&BeginLeadAssessmentInput {
                id: "asm-nr",
                repo_key: repo,
                event_sequence: nr.sequence,
                event_id: &nr.event_id,
                dedup_key: &nr.dedup_key,
                root_requirement_id: None,
                milestone_id: None,
                topic: Some("topic-nr"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                trigger_kind: "step_failed",
                mode: LeadFollowUpMode::AuthorizedAuto,
                used_model: true,
                engine: Some("codex"),
                model: None,
                policy_revision_at_start: 0,
                lease_owner: "w-nr",
                lease_token: nr.lease_token.as_deref().unwrap(),
                lease_until_ms: 61_100,
                now_ms: 1_100,
            })
            .await
            .unwrap();
        assert_eq!(nr_res, BeginAssessmentOutcome::MissingRootRequirement);

        // 2. Seed shared root ledger with 1 remaining model assessment slot (`max_assessment_limit = 1`).
        sqlx::query(
            "INSERT INTO local_requirement_cost_ledger (
                repo_key, root_requirement_id, max_assessment_limit, updated_at_ms
             ) VALUES (?1, 'req-shared', 1, 1000)",
        )
        .bind(repo)
        .execute(&conn_a.pool)
        .await
        .unwrap();

        for (ms, obj) in [("ms-alpha", "task-alpha"), ("ms-beta", "task-beta")] {
            conn_a
                .emit_lead_outbox_event(&NewLeadOutboxEvent {
                    repo_key: repo,
                    repository_id: None,
                    object_type: "task",
                    object_id: obj,
                    revision: 1,
                    trigger_kind: "step_failed",
                    priority: OutboxPriority::Critical,
                    evidence_digest: obj,
                    scope_json: "{}",
                    summary_json: "{}",
                    root_requirement_id: Some("req-shared"),
                    milestone_id: Some(ms),
                    topic: Some("topic-shared"),
                    task_id: None,
                    plan_id: None,
                    plan_version: None,
                    handled_by_rework: false,
                    occurred_at_ms: 2_000,
                })
                .await
                .unwrap();
        }
        let ev_a = conn_a
            .claim_next_lead_outbox_event("proc-a", 60_000, 2_100, Some(repo))
            .await
            .unwrap()
            .unwrap();
        let ev_b = conn_b
            .claim_next_lead_outbox_event("proc-b", 60_000, 2_100, Some(repo))
            .await
            .unwrap()
            .unwrap();
        assert_ne!(ev_a.sequence, ev_b.sequence);

        // Two different milestones race concurrently for the last slot on `req-shared`!
        let input_a = BeginLeadAssessmentInput {
            id: "asm-race-a",
            repo_key: repo,
            event_sequence: ev_a.sequence,
            event_id: &ev_a.event_id,
            dedup_key: &ev_a.dedup_key,
            root_requirement_id: Some("req-shared"),
            milestone_id: ev_a.milestone_id.as_deref(),
            topic: Some("topic-shared"),
            task_id: None,
            plan_id: None,
            plan_version: None,
            trigger_kind: "step_failed",
            mode: LeadFollowUpMode::AuthorizedAuto,
            used_model: true,
            engine: Some("codex"),
            model: Some("gpt-5.4"),
            policy_revision_at_start: 0,
            lease_owner: "proc-a",
            lease_token: ev_a.lease_token.as_deref().unwrap(),
            lease_until_ms: 62_100,
            now_ms: 2_100,
        };
        let input_b = BeginLeadAssessmentInput {
            id: "asm-race-b",
            repo_key: repo,
            event_sequence: ev_b.sequence,
            event_id: &ev_b.event_id,
            dedup_key: &ev_b.dedup_key,
            root_requirement_id: Some("req-shared"),
            milestone_id: ev_b.milestone_id.as_deref(),
            topic: Some("topic-shared"),
            task_id: None,
            plan_id: None,
            plan_version: None,
            trigger_kind: "step_failed",
            mode: LeadFollowUpMode::AuthorizedAuto,
            used_model: true,
            engine: Some("codex"),
            model: Some("gpt-5.4"),
            policy_revision_at_start: 0,
            lease_owner: "proc-b",
            lease_token: ev_b.lease_token.as_deref().unwrap(),
            lease_until_ms: 62_100,
            now_ms: 2_100,
        };
        let (res_a, res_b) = tokio::join!(
            conn_a.begin_lead_assessment(&input_a),
            conn_b.begin_lead_assessment(&input_b),
        );
        let outcomes = [res_a.unwrap(), res_b.unwrap()];
        assert_eq!(
            outcomes
                .iter()
                .filter(|o| matches!(o, BeginAssessmentOutcome::Started { .. }))
                .count(),
            1
        );
        assert_eq!(
            outcomes
                .iter()
                .filter(|o| matches!(o, BeginAssessmentOutcome::BudgetExhausted))
                .count(),
            1
        );
        // Pre-reserved count is exactly 1 (never overspent even if the winner crashes before finalizing!).
        let ledger = conn_a
            .get_requirement_cost_ledger(repo, "req-shared")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ledger.model_assessment_count, 1);

        conn_b.close().await;
        conn_a.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn real_sqlite_reopen_crash_and_100_dup_out_of_order_replay_produces_single_dispatch() {
        let root = std::env::temp_dir().join(format!("nodalstudio-p4-reopen-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");
        let repo = "repo-reopen";

        // Session 1: create milestone, claim event, begin assessment, then simulate crash (close without commit!).
        let store1 = LocalSnapshotStore::open_path(&database).await.unwrap();
        let ms = store1
            .save_milestone_draft(&crate::milestones::SaveMilestoneDraftInput {
                id: Some("ms-reopen".into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-reopen".into(),
                version_label: "V1.0".into(),
                title: "Reopen Test".into(),
                user_outcome: "Recover cleanly".into(),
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
                    task_key: "t1".into(),
                    title: "Task 1".into(),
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
        store1
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "milestone",
                object_id: &ms.milestone.id,
                revision: ms.milestone.graph_revision,
                trigger_kind: "milestone_integration_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "reopen-fail-1",
                scope_json: "{}",
                summary_json: "{}",
                root_requirement_id: Some("req-reopen"),
                milestone_id: Some(&ms.milestone.id),
                topic: Some("topic-reopen"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 10_000,
            })
            .await
            .unwrap();
        let crashed_claim = store1
            .claim_next_lead_outbox_event("crashed-proc", 1_000, 10_100, Some(repo))
            .await
            .unwrap()
            .unwrap();
        store1
            .begin_lead_assessment(&BeginLeadAssessmentInput {
                id: "asm-crashed",
                repo_key: repo,
                event_sequence: crashed_claim.sequence,
                event_id: &crashed_claim.event_id,
                dedup_key: &crashed_claim.dedup_key,
                root_requirement_id: Some("req-reopen"),
                milestone_id: Some(&ms.milestone.id),
                topic: Some("topic-reopen"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                trigger_kind: "milestone_integration_failed",
                mode: LeadFollowUpMode::AdvisoryOnly,
                used_model: false,
                engine: None,
                model: None,
                policy_revision_at_start: 0,
                lease_owner: "crashed-proc",
                lease_token: crashed_claim.lease_token.as_deref().unwrap(),
                lease_until_ms: 11_100,
                now_ms: 10_100,
            })
            .await
            .unwrap();
        store1.close().await;

        // Session 2: reopen SQLite after lease expiry, reconcile expired row, replay 100 dup/out-of-order events.
        let store2 = LocalSnapshotStore::open_path(&database).await.unwrap();
        assert_eq!(
            store2
                .reconcile_interrupted_lead_assessments(20_000, "recovered-proc")
                .await
                .unwrap(),
            1
        );
        assert_eq!(
            store2
                .reclaim_expired_lead_outbox_leases(20_000)
                .await
                .unwrap(),
            1
        );

        for i in 0_i64..100 {
            let _ = store2
                .emit_lead_outbox_event(&NewLeadOutboxEvent {
                    repo_key: repo,
                    repository_id: None,
                    object_type: "milestone",
                    object_id: &ms.milestone.id,
                    revision: ms.milestone.graph_revision,
                    trigger_kind: "milestone_integration_failed",
                    priority: OutboxPriority::Critical,
                    evidence_digest: "reopen-fail-1",
                    scope_json: "{}",
                    summary_json: "{}",
                    root_requirement_id: Some("req-reopen"),
                    milestone_id: Some(&ms.milestone.id),
                    topic: Some("topic-reopen"),
                    task_id: None,
                    plan_id: None,
                    plan_version: None,
                    handled_by_rework: false,
                    occurred_at_ms: 20_000 - (i % 7),
                })
                .await
                .unwrap();
        }

        let reclaimed = store2
            .claim_next_lead_outbox_event("recovered-proc", 60_000, 20_100, Some(repo))
            .await
            .unwrap()
            .unwrap();
        let tok = reclaimed.lease_token.clone().unwrap();
        let begin2 = store2
            .begin_lead_assessment(&BeginLeadAssessmentInput {
                id: "asm-recovered",
                repo_key: repo,
                event_sequence: reclaimed.sequence,
                event_id: &reclaimed.event_id,
                dedup_key: &reclaimed.dedup_key,
                root_requirement_id: Some("req-reopen"),
                milestone_id: Some(&ms.milestone.id),
                topic: Some("topic-reopen"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                trigger_kind: "milestone_integration_failed",
                mode: LeadFollowUpMode::AdvisoryOnly,
                used_model: false,
                engine: None,
                model: None,
                policy_revision_at_start: 0,
                lease_owner: "recovered-proc",
                lease_token: &tok,
                lease_until_ms: 80_100,
                now_ms: 20_100,
            })
            .await
            .unwrap();
        assert!(matches!(begin2, BeginAssessmentOutcome::Started { .. }));

        // Attempt with wrong expected_milestone_graph_revision MUST be rejected by CAS!
        let dispatch_key = compute_action_idempotency_key(
            repo,
            &reclaimed.dedup_key,
            "advisory_suggestion",
            &ms.milestone.id,
            ms.milestone.graph_revision,
        );
        let stale_rev = store2
            .commit_lead_follow_up_outcome(&CommitLeadFollowUpInput {
                assessment_id: "asm-recovered",
                repo_key: repo,
                event_sequence: reclaimed.sequence,
                expected_lease_token: &tok,
                expected_policy_revision: 0,
                expected_plan_id: None,
                expected_plan_version: None,
                expected_milestone_graph_revision: Some(ms.milestone.graph_revision + 99),
                expected_approved_engine: None,
                expected_approved_model: None,
                require_model_assessment_enabled: false,
                require_authorized_auto_mode: false,
                require_milestone_authorized: false,
                require_target_exists: true,
                is_revocation_notice: false,
                task_id: None,
                milestone_id: Some(&ms.milestone.id),
                topic: Some("topic-reopen"),
                root_requirement_id: Some("req-reopen"),
                trigger_kind: "milestone_integration_failed",
                evidence_digest: "reopen-fail-1",
                assessment_status: "completed",
                outbox_final_status: "processed",
                severity: "critical",
                conclusion: "Stale revision",
                completed_summary: "",
                pending_verification: "",
                blockers_json: "[]",
                decision_needed: None,
                next_step: "",
                recommended_action_json: None,
                permission_result: "advisory_only_recorded",
                failure_reason: None,
                attempted_model: false,
                engine: None,
                model: None,
                duration_ms: 5,
                tokens_used: None,
                token_source: "none",
                dispatch: Some(NewLeadTopicDispatch {
                    dispatch_key: &dispatch_key,
                    dispatch_kind: "advisory_suggestion",
                    action_kind: "advisory_suggestion",
                    target_id: &ms.milestone.id,
                    action_applied: false,
                    result_json: "{}",
                }),
                now_ms: 20_200,
            })
            .await
            .unwrap();
        assert!(matches!(
            stale_rev,
            CommitLeadFollowUpOutcome::LostLeaseOrAuthority {
                code: "milestone_revision_changed",
                ..
            }
        ));
        assert!(
            store2
                .list_lead_topic_dispatches(repo, 20)
                .await
                .unwrap()
                .is_empty()
        );

        // Emit a fresh valid event, commit cleanly, verify EXACTLY 1 verifiable topic dispatch!
        store2
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "milestone",
                object_id: &ms.milestone.id,
                revision: ms.milestone.graph_revision,
                trigger_kind: "milestone_integration_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "reopen-fail-2",
                scope_json: "{}",
                summary_json: "{}",
                root_requirement_id: Some("req-reopen"),
                milestone_id: Some(&ms.milestone.id),
                topic: Some("topic-reopen"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 20_300,
            })
            .await
            .unwrap();
        let valid = store2
            .claim_next_lead_outbox_event("recovered-proc", 60_000, 20_400, Some(repo))
            .await
            .unwrap()
            .unwrap();
        let valid_tok = valid.lease_token.clone().unwrap();
        store2
            .begin_lead_assessment(&BeginLeadAssessmentInput {
                id: "asm-valid-2",
                repo_key: repo,
                event_sequence: valid.sequence,
                event_id: &valid.event_id,
                dedup_key: &valid.dedup_key,
                root_requirement_id: Some("req-reopen"),
                milestone_id: Some(&ms.milestone.id),
                topic: Some("topic-reopen"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                trigger_kind: "milestone_integration_failed",
                mode: LeadFollowUpMode::AdvisoryOnly,
                used_model: false,
                engine: None,
                model: None,
                policy_revision_at_start: 0,
                lease_owner: "recovered-proc",
                lease_token: &valid_tok,
                lease_until_ms: 80_400,
                now_ms: 20_400,
            })
            .await
            .unwrap();
        let dispatch_key2 = compute_action_idempotency_key(
            repo,
            &valid.dedup_key,
            "advisory_suggestion",
            &ms.milestone.id,
            ms.milestone.graph_revision,
        );
        let ok = store2
            .commit_lead_follow_up_outcome(&CommitLeadFollowUpInput {
                assessment_id: "asm-valid-2",
                repo_key: repo,
                event_sequence: valid.sequence,
                expected_lease_token: &valid_tok,
                expected_policy_revision: 0,
                expected_plan_id: None,
                expected_plan_version: None,
                expected_milestone_graph_revision: Some(ms.milestone.graph_revision),
                expected_approved_engine: None,
                expected_approved_model: None,
                require_model_assessment_enabled: false,
                require_authorized_auto_mode: false,
                require_milestone_authorized: false,
                require_target_exists: true,
                is_revocation_notice: false,
                task_id: None,
                milestone_id: Some(&ms.milestone.id),
                topic: Some("topic-reopen"),
                root_requirement_id: Some("req-reopen"),
                trigger_kind: "milestone_integration_failed",
                evidence_digest: "reopen-fail-2",
                assessment_status: "completed",
                outbox_final_status: "processed",
                severity: "critical",
                conclusion: "Recovered valid dispatch",
                completed_summary: "",
                pending_verification: "",
                blockers_json: "[]",
                decision_needed: None,
                next_step: "",
                recommended_action_json: None,
                permission_result: "advisory_only_recorded",
                failure_reason: None,
                attempted_model: false,
                engine: None,
                model: None,
                duration_ms: 5,
                tokens_used: None,
                token_source: "none",
                dispatch: Some(NewLeadTopicDispatch {
                    dispatch_key: &dispatch_key2,
                    dispatch_kind: "advisory_suggestion",
                    action_kind: "advisory_suggestion",
                    target_id: &ms.milestone.id,
                    action_applied: false,
                    result_json: "{}",
                }),
                now_ms: 20_500,
            })
            .await
            .unwrap();
        assert!(matches!(
            ok,
            CommitLeadFollowUpOutcome::Committed {
                dispatched_new: true,
                ..
            }
        ));
        assert_eq!(
            store2
                .list_lead_topic_dispatches(repo, 20)
                .await
                .unwrap()
                .len(),
            1
        );

        store2.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn claim_then_crash_before_begin_assessment_recovers_with_out_of_order_replay() {
        let root =
            std::env::temp_dir().join(format!("nodalstudio-p4-claim-crash-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");
        let repo = "repo-claim-crash";

        // Session 1: emit routine rev 5 + critical failure, claim critical event, then crash BEFORE begin_lead_assessment!
        let store1 = LocalSnapshotStore::open_path(&database).await.unwrap();
        store1
            .emit_lead_outbox_event(&routine_event(repo, "task-cc", 5, "dig-cc-5", 10_000))
            .await
            .unwrap();
        store1
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-cc",
                revision: 5,
                trigger_kind: "step_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "cc-fail-5",
                scope_json: "{}",
                summary_json: r#"{"error":"crash before begin"}"#,
                root_requirement_id: Some("req-cc"),
                milestone_id: None,
                topic: Some("topic-cc"),
                task_id: Some("task-cc"),
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 10_050,
            })
            .await
            .unwrap();
        let claimed_only = store1
            .claim_next_lead_outbox_event("crashed-before-begin", 1_000, 10_100, Some(repo))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(claimed_only.priority, "critical");
        assert!(
            store1
                .list_lead_assessments(repo, 10)
                .await
                .unwrap()
                .is_empty()
        );
        // Crash immediately without starting any assessment row!
        store1.close().await;

        // Session 2: reopen SQLite after lease expires, inject older out-of-order routine rev 2 + dup critical!
        let store2 = LocalSnapshotStore::open_path(&database).await.unwrap();
        assert_eq!(
            store2
                .reclaim_expired_lead_outbox_leases(20_000)
                .await
                .unwrap(),
            1
        );
        for old_rev in [2_i64, 3, 1, 4] {
            let dig = format!("dig-cc-old-{old_rev}");
            store2
                .emit_lead_outbox_event(&routine_event(repo, "task-cc", old_rev, &dig, 9_000))
                .await
                .unwrap();
        }
        // Duplicate of the critical failure must also dedup cleanly:
        let dup_seq = store2
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-cc",
                revision: 5,
                trigger_kind: "step_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "cc-fail-5",
                scope_json: "{}",
                summary_json: r#"{"error":"crash before begin"}"#,
                root_requirement_id: Some("req-cc"),
                milestone_id: None,
                topic: Some("topic-cc"),
                task_id: Some("task-cc"),
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 10_050,
            })
            .await
            .unwrap();
        assert!(dup_seq.is_none());

        // Routine row kept highest rev 5 (never regressed to rev 1..4)!
        let all_events = store2.list_lead_outbox_events(repo, 20).await.unwrap();
        let routine_row = all_events.iter().find(|e| e.priority == "routine").unwrap();
        assert_eq!(routine_row.revision, 5);
        assert_eq!(routine_row.coalesced_count, 5);

        // Critical event is reclaimed and committed ONCE cleanly with exactly 1 topic dispatch!
        let recovered = store2
            .claim_next_lead_outbox_event("recovered-worker", 60_000, 20_100, Some(repo))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(recovered.sequence, claimed_only.sequence);
        let tok = recovered.lease_token.clone().unwrap();
        assert!(matches!(
            store2
                .begin_lead_assessment(&BeginLeadAssessmentInput {
                    id: "asm-cc-recovered",
                    repo_key: repo,
                    event_sequence: recovered.sequence,
                    event_id: &recovered.event_id,
                    dedup_key: &recovered.dedup_key,
                    root_requirement_id: Some("req-cc"),
                    milestone_id: None,
                    topic: Some("topic-cc"),
                    task_id: Some("task-cc"),
                    plan_id: None,
                    plan_version: None,
                    trigger_kind: "step_failed",
                    mode: LeadFollowUpMode::AdvisoryOnly,
                    used_model: false,
                    engine: None,
                    model: None,
                    policy_revision_at_start: 0,
                    lease_owner: "recovered-worker",
                    lease_token: &tok,
                    lease_until_ms: 80_100,
                    now_ms: 20_100,
                })
                .await
                .unwrap(),
            BeginAssessmentOutcome::Started { .. }
        ));
        let dkey = compute_action_idempotency_key(
            repo,
            &recovered.dedup_key,
            "critical_alert",
            "task-cc",
            5,
        );
        let committed = store2
            .commit_lead_follow_up_outcome(&CommitLeadFollowUpInput {
                assessment_id: "asm-cc-recovered",
                repo_key: repo,
                event_sequence: recovered.sequence,
                expected_lease_token: &tok,
                expected_policy_revision: 0,
                expected_plan_id: None,
                expected_plan_version: None,
                expected_milestone_graph_revision: None,
                expected_approved_engine: None,
                expected_approved_model: None,
                require_model_assessment_enabled: false,
                require_authorized_auto_mode: false,
                require_milestone_authorized: false,
                require_target_exists: false,
                is_revocation_notice: false,
                task_id: None,
                milestone_id: None,
                topic: Some("topic-cc"),
                root_requirement_id: Some("req-cc"),
                trigger_kind: "step_failed",
                evidence_digest: "cc-fail-5",
                assessment_status: "completed",
                outbox_final_status: "processed",
                severity: "critical",
                conclusion: "Recovered after claim-only crash",
                completed_summary: "",
                pending_verification: "",
                blockers_json: "[]",
                decision_needed: None,
                next_step: "",
                recommended_action_json: None,
                permission_result: "advisory_only_recorded",
                failure_reason: None,
                attempted_model: false,
                engine: None,
                model: None,
                duration_ms: 4,
                tokens_used: None,
                token_source: "none",
                dispatch: Some(NewLeadTopicDispatch {
                    dispatch_key: &dkey,
                    dispatch_kind: "critical_alert",
                    action_kind: "critical_alert",
                    target_id: "task-cc",
                    action_applied: false,
                    result_json: "{}",
                }),
                now_ms: 20_200,
            })
            .await
            .unwrap();
        assert!(matches!(
            committed,
            CommitLeadFollowUpOutcome::Committed {
                dispatched_new: true,
                ..
            }
        ));
        assert_eq!(
            store2
                .list_lead_topic_dispatches(repo, 20)
                .await
                .unwrap()
                .len(),
            1
        );

        store2.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }
}
