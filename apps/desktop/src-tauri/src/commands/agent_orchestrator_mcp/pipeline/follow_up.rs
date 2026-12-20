//! P4 Lead continuous follow-up & iteration consumer.
//!
//! Runs inside the Rust native desktop lifecycle independently of UI window liveness:
//! - Consumes `local_lead_outbox_events` with durable `SQLite` leases, backoff, and cursors
//! - Defaults strictly to `advisory_only` with `model_assessment_enabled = false` (zero
//!   unauthorized outbound model calls and zero automatic actions without explicit opt-in)
//! - Handles routine progress updates purely programmatically (0 model calls; idle = 0 model calls)
//! - Skips `handled_by_rework = true` events (single rework ownership with `pipeline_store`)
//! - Runs bounded read-only background `assessment` turns ONLY when explicitly enabled with a
//!   user-locked read-only engine/model, re-checking project sharing policy, remote AI policy,
//!   mode, and policy revision right before launch (including after seat reservation), running a
//!   lease+seat heartbeat and foreground preemption monitor, and billing every real launch attempt
//!   (including failures, timeouts, cancellations, and empty replies)
//! - Atomically CAS-verifies live lease token, unpaused consumer, policy revision, and authority
//!   inside one `SQLite` transaction when committing real verifiable `local_lead_topic_dispatches`,
//!   cost ledger updates, receipts, and outbox acknowledgement (zero crash window)
//! - Assessment recommendations can NEVER self-authorize milestones or mint permissions.

use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{
        LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use snapshot_store::{
    LocalSnapshotStore,
    lead_follow_up::{
        BeginAssessmentOutcome, BeginLeadAssessmentInput, CommitLeadFollowUpInput,
        CommitLeadFollowUpOutcome, DEFAULT_OUTBOX_LEASE_MS, LeadAssessmentRecord,
        LeadConsumerControlUpdate, LeadConsumerState, LeadFollowUpMode, LeadOutboxEvent,
        LeadTopicDispatchRecord, MAX_ASSESSMENT_FAILURE_RETRIES, NewLeadTopicDispatch,
        RequirementCostLedger, compute_action_idempotency_key,
    },
    lead_requests::LeadRequest,
    milestones::{MilestoneGraph, MilestoneIntegrationRecord},
    pipeline_store::{PipelineBoardPlan, PipelineRun, PipelineRunState},
};
use tauri::{AppHandle, Manager, State};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::{
    AgentOrchestratorState, AppState, emit_change, ensure_remote_ai_allowed, safe_store_error,
    verify_project,
};
use crate::{
    code_view::review::ReviewState,
    commands::{
        agent_cli_driver::{
            AgentHandoffLaunch, CliRuntimeLaunchOptions, cancel_cli_turn_by_id, engine_name,
            execute_cli_turn_internal, supports_enforced_read_only,
        },
        agent_tools::AgentNativeToolKind,
        local_agent_sessions::project_scope,
    },
};

const IDLE_POLL_INTERVAL: Duration = Duration::from_secs(5);
const ASSESSMENT_TIMEOUT_SECS: u64 = 120;
const ASSESSMENT_MAX_RECENT: i64 = 60;
const SEAT_BUSY_BACKOFF_MS: i64 = 2_000;
const MILESTONE_BUSY_BACKOFF_MS: i64 = 2_000;
#[cfg(not(test))]
const FAILURE_RETRY_BACKOFF_MS: i64 = 1_000;
#[cfg(test)]
const FAILURE_RETRY_BACKOFF_MS: i64 = 40;
const HEARTBEAT_POLL_MS: u64 = 250;
const LEASE_RENEW_TICKS: u32 = 20; // ~5s at 250ms tick

/// Process-unique consumer lease owner identifier.
static CONSUMER_OWNER: LazyLock<String> =
    LazyLock::new(|| format!("lead-consumer-{}", Uuid::new_v4().simple()));

/// Active per-repo in-flight assessment cancellation registry so freeze/cancel/revoke/policy
/// changes, pause, and foreground chat immediately preempt background assessments.
static ACTIVE_ASSESSMENTS: LazyLock<Mutex<HashMap<String, Vec<ActiveAssessmentHandle>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Real production counters updated by the native P4 consumer loop.
static METRICS: FollowUpMetrics = FollowUpMetrics::new();

struct ActiveAssessmentHandle {
    id: String,
    milestone_id: Option<String>,
    cancel: CancellationToken,
    cli_request_id: Option<String>,
}

struct ActiveAssessmentGuard {
    repo_key: String,
    id: String,
}

impl Drop for ActiveAssessmentGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = ACTIVE_ASSESSMENTS.lock()
            && let Some(entries) = map.get_mut(&self.repo_key)
        {
            entries.retain(|entry| entry.id != self.id);
            if entries.is_empty() {
                map.remove(&self.repo_key);
            }
        }
    }
}

/// Real atomic counters for the native P4 follow-up consumer.
pub(crate) struct FollowUpMetrics {
    events_consumed: AtomicU64,
    routine_programmatic: AtomicU64,
    important_processed: AtomicU64,
    rework_skipped: AtomicU64,
    model_attempts: AtomicU64,
    would_send_model_attempts: AtomicU64,
    model_calls: AtomicU64,
    real_dispatches: AtomicU64,
    actions_applied: AtomicU64,
    actions_blocked: AtomicU64,
    stale_discarded: AtomicU64,
    preempted_by_foreground: AtomicU64,
}

impl FollowUpMetrics {
    const fn new() -> Self {
        Self {
            events_consumed: AtomicU64::new(0),
            routine_programmatic: AtomicU64::new(0),
            important_processed: AtomicU64::new(0),
            rework_skipped: AtomicU64::new(0),
            model_attempts: AtomicU64::new(0),
            would_send_model_attempts: AtomicU64::new(0),
            model_calls: AtomicU64::new(0),
            real_dispatches: AtomicU64::new(0),
            actions_applied: AtomicU64::new(0),
            actions_blocked: AtomicU64::new(0),
            stale_discarded: AtomicU64::new(0),
            preempted_by_foreground: AtomicU64::new(0),
        }
    }

    pub(crate) fn snapshot(&self) -> FollowUpMetricsSnapshot {
        FollowUpMetricsSnapshot {
            events_consumed: self.events_consumed.load(Ordering::Relaxed),
            routine_programmatic: self.routine_programmatic.load(Ordering::Relaxed),
            important_processed: self.important_processed.load(Ordering::Relaxed),
            rework_skipped: self.rework_skipped.load(Ordering::Relaxed),
            model_attempts: self.model_attempts.load(Ordering::Relaxed),
            would_send_model_attempts: self.would_send_model_attempts.load(Ordering::Relaxed),
            model_calls: self.model_calls.load(Ordering::Relaxed),
            real_dispatches: self.real_dispatches.load(Ordering::Relaxed),
            actions_applied: self.actions_applied.load(Ordering::Relaxed),
            actions_blocked: self.actions_blocked.load(Ordering::Relaxed),
            stale_discarded: self.stale_discarded.load(Ordering::Relaxed),
            preempted_by_foreground: self.preempted_by_foreground.load(Ordering::Relaxed),
        }
    }
}

/// Snapshot of real production consumer counters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FollowUpMetricsSnapshot {
    pub events_consumed: u64,
    pub routine_programmatic: u64,
    pub important_processed: u64,
    pub rework_skipped: u64,
    pub model_attempts: u64,
    pub would_send_model_attempts: u64,
    pub model_calls: u64,
    pub real_dispatches: u64,
    pub actions_applied: u64,
    pub actions_blocked: u64,
    pub stale_discarded: u64,
    pub preempted_by_foreground: u64,
}

/// Returns the current global native follow-up consumer counter snapshot.
pub(crate) fn metrics_snapshot() -> FollowUpMetricsSnapshot {
    METRICS.snapshot()
}

/// Resolves an explicitly user-approved engine ID to a read-only-enforced `AgentNativeToolKind`.
/// Never falls back to an unapproved or default engine.
pub(crate) fn parse_approved_read_only_tool(engine: &str) -> Option<AgentNativeToolKind> {
    let tool = match engine.trim() {
        "codex" => AgentNativeToolKind::Codex,
        "claude_code" => AgentNativeToolKind::ClaudeCode,
        "antigravity" => AgentNativeToolKind::Antigravity,
        "opencode" => AgentNativeToolKind::Opencode,
        _ => return None,
    };
    (tool.supports_pipeline() && supports_enforced_read_only(tool)).then_some(tool)
}

#[cfg(all(
    debug_assertions,
    feature = "lead-desktop-qa",
    not(feature = "mac-app-store")
))]
fn is_qa_cli_isolated(app: &AppHandle) -> bool {
    app.config().identifier == "com.claycosmos.nodalstudio.leadstress1214"
        && matches!(
            std::env::var("NODAL_LEAD_STRESS").as_deref(),
            Ok("p4_demo" | "p4_idle_30m")
        )
}

#[cfg(not(all(
    debug_assertions,
    feature = "lead-desktop-qa",
    not(feature = "mac-app-store")
)))]
const fn is_qa_cli_isolated(_app: &AppHandle) -> bool {
    false
}

/// Cancels any active background assessments for a repository (called on freeze, cancel,
/// policy change, decision revoke, pause, or foreground interactive chat demand).
pub(crate) fn cancel_active_assessments_for_repo(
    app: Option<&AppHandle>,
    repo_key: &str,
    milestone_id: Option<&str>,
) -> usize {
    let mut cancelled = Vec::new();
    if let Ok(map) = ACTIVE_ASSESSMENTS.lock()
        && let Some(entries) = map.get(repo_key)
    {
        for entry in entries {
            let matches_ms =
                milestone_id.is_none() || entry.milestone_id.as_deref() == milestone_id;
            if matches_ms {
                entry.cancel.cancel();
                cancelled.push(entry.cli_request_id.clone());
            }
        }
    }
    if let Some(app_handle) = app {
        for req_id in cancelled.iter().flatten() {
            let _ = cancel_cli_turn_by_id(app_handle, req_id);
        }
    }
    cancelled.len()
}

/// Cancels every active background assessment across all repositories (called on shutdown / factory reset).
pub(crate) fn cancel_all_active_assessments(app: Option<&AppHandle>) {
    let mut cli_ids = Vec::new();
    if let Ok(mut map) = ACTIVE_ASSESSMENTS.lock() {
        for (_, entries) in map.drain() {
            for entry in entries {
                entry.cancel.cancel();
                if let Some(id) = entry.cli_request_id {
                    cli_ids.push(id);
                }
            }
        }
    }
    if let Some(app_handle) = app {
        for req_id in cli_ids {
            let _ = cancel_cli_turn_by_id(app_handle, &req_id);
        }
    }
}

/// Four mandatory authorization and authoritative-state re-verification checkpoints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AuthorityCheckpoint {
    BeforeSchedule,
    BeforeModelSend,
    AfterModelResult,
    BeforeActionApply,
}

impl AuthorityCheckpoint {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::BeforeSchedule => "before_schedule",
            Self::BeforeModelSend => "before_model_send",
            Self::AfterModelResult => "after_model_result",
            Self::BeforeActionApply => "before_action_apply",
        }
    }
}

/// Structured result of an authority checkpoint verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AuthorityVerdict {
    Allowed {
        mode: LeadFollowUpMode,
        policy_revision: i64,
    },
    PreemptedByForeground,
    StaleOrRevoked {
        code: &'static str,
        reason: String,
    },
    AdvisoryOnly,
}

/// Bounded action kind that the P4 consumer may recommend (and optionally apply when authorized).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum FollowUpActionKind {
    /// No automatic execution; report only.
    ReportOnly,
    /// Requires explicit human decision / authorization (NEVER auto-applied!).
    RequireHumanAuthorization,
    /// Surface verifiable milestone integration readiness notice for already-authorized scope.
    NotifyMilestoneReadyForIntegration,
    /// Record feedback triage into the original topic without modifying original task or authorizing next milestone.
    RecordFeedbackTriage,
    /// Escalate exhausted or stalled rework to the user with concrete options.
    EscalateReworkLimit,
}

/// Recommended action produced by programmatic logic or bounded read-only assessment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecommendedAction {
    pub kind: FollowUpActionKind,
    pub target_id: String,
    pub target_revision: i64,
    pub requires_authorization: bool,
    pub summary: String,
}

/// Output returned by either the deterministic programmatic evaluator or a read-only model assessment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssessmentOutput {
    pub severity: String,
    pub conclusion: String,
    pub completed_summary: String,
    pub pending_verification: String,
    pub blockers: Vec<String>,
    pub decision_needed: Option<String>,
    pub next_step: String,
    pub recommended_action: Option<RecommendedAction>,
    pub used_model: bool,
    pub engine: Option<String>,
    pub model: Option<String>,
    pub duration_ms: i64,
    pub tokens_used: Option<i64>,
    pub token_source: String,
}

/// Trigger classification result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TriggerDisposition {
    /// Already atomically taken over by `finish_pipeline_run_with_recovery` (`handled_by_rework = 1`).
    SkipHandledByRework,
    /// Purely programmatic routine progress update — 0 model calls.
    ProgrammaticOnly,
    /// Revocation / freeze / pause / cancellation / policy change — cancels active work and updates state with 0 model calls.
    CancelAndProgrammatic,
    /// Important / critical state transition — deterministic summary first, optional explicitly-approved read-only model synthesis.
    Assess { needs_model_synthesis: bool },
}

/// Classifies an outbox event according to P4-02 trigger rules.
pub(crate) fn classify_trigger(event: &LeadOutboxEvent) -> TriggerDisposition {
    if event.handled_by_rework {
        return TriggerDisposition::SkipHandledByRework;
    }
    if matches!(
        event.trigger_kind.as_str(),
        "policy_changed"
            | "sharing_policy_changed"
            | "decision_revoked"
            | "task_frozen"
            | "task_cancelled"
            | "milestone_frozen"
            | "milestone_cancelled"
            | "milestone_paused"
            | "task_paused"
            | "lead_cancelled"
    ) {
        return TriggerDisposition::CancelAndProgrammatic;
    }
    if event.priority == "routine"
        || matches!(
            event.trigger_kind.as_str(),
            "routine_progress"
                | "step_submitted"
                | "step_claimed"
                | "step_started"
                | "step_completed"
                | "milestone_draft_saved"
                | "milestone_artifact_verified"
                | "lead_authorized"
                | "milestone_experience_updated"
                | "milestone_resumed"
                | "task_resumed"
                | "decision_saved"
                | "decision_confirmed"
                | "decision_approved"
        )
    {
        return TriggerDisposition::ProgrammaticOnly;
    }
    let needs_model_synthesis = matches!(
        event.trigger_kind.as_str(),
        "rework_exhausted"
            | "rework_stalled"
            | "review_rejected"
            | "test_regression"
            | "step_failed"
            | "milestone_integration_failed"
            | "milestone_review_changes_requested"
            | "product_feedback"
    );
    TriggerDisposition::Assess {
        needs_model_synthesis,
    }
}

fn is_milestone_graph_revision_event(event: &LeadOutboxEvent) -> bool {
    if is_revocation_notice_trigger(&event.trigger_kind) {
        return false;
    }
    matches!(
        event.object_type.as_str(),
        "milestone" | "milestone_integration" | "integration"
    ) || matches!(
        event.trigger_kind.as_str(),
        "milestone_ready_for_integration"
            | "milestone_integration_failed"
            | "milestone_review_changes_requested"
            | "milestone_integration_passed"
            | "milestone_accepted"
            | "milestone_experience_changes_requested"
            | "milestone_experience_updated"
            | "milestone_artifact_verified"
            | "milestone_authorized"
    )
}

fn is_active_failure_or_governance_alert(trigger_kind: &str) -> bool {
    matches!(
        trigger_kind,
        "root_start_budget_exhausted"
            | "rework_exhausted"
            | "rework_stalled"
            | "review_rejected"
            | "test_regression"
            | "step_failed"
            | "step_blocked"
            | "step_interrupted"
            | "milestone_integration_failed"
            | "milestone_review_changes_requested"
            | "policy_changed"
            | "sharing_policy_changed"
            | "decision_revoked"
    )
}

/// Returns true when an invalidated integration failed because controlled disk evidence
/// or artifacts went missing (requiring explicit re-verification instead of a plain integration prompt).
fn is_evidence_lost_invalidation(integ: &MilestoneIntegrationRecord) -> bool {
    integ.status == "invalidated"
        && integ.failure_reason.as_deref().is_some_and(|reason| {
            reason.contains("integration_evidence_lost")
                || reason.contains("artifact_missing")
                || reason.contains("missing_controlled_artifact")
                || reason.contains("evidence_lost")
        })
}

/// Classifies an evidence-lost integration failure into a stable machine-readable reason code
/// so the UI can render concise localized guidance instead of concatenating raw error strings.
fn evidence_lost_reason_code(integ: &MilestoneIntegrationRecord) -> &'static str {
    let reason = integ.failure_reason.as_deref().unwrap_or_default();
    if reason.contains("artifact_missing_on_disk") {
        "artifact_missing_on_disk"
    } else if reason.contains("missing_controlled_artifact") || reason.contains("artifact_missing")
    {
        "missing_controlled_artifact"
    } else {
        "integration_evidence_lost"
    }
}

/// Returns the current-revision invalidated integration when controlled evidence was lost on disk.
fn milestone_evidence_lost_integration(
    graph: &MilestoneGraph,
) -> Option<&MilestoneIntegrationRecord> {
    let m = &graph.milestone;
    if m.cancelled || m.frozen || m.authorized_revision != Some(m.graph_revision) {
        return None;
    }
    graph
        .latest_integration
        .as_ref()
        .filter(|i| i.milestone_revision == m.graph_revision && is_evidence_lost_invalidation(i))
}

/// Returns true iff `graph` is genuinely ready for isolated milestone integration under P2's
/// authoritative state:
/// - explicitly authorized at its current `graph_revision`
/// - not paused, cancelled, or frozen
/// - `required_total > 0` and all required subtasks are verified
/// - no active or passed integration for the current `graph_revision`
///   (`preparing` | `testing` | `reviewing` | `passed`); stale prior-revision integrations do not
///   suppress readiness for the current revision.
fn is_milestone_ready_for_integration(graph: &MilestoneGraph) -> bool {
    let m = &graph.milestone;
    if m.paused
        || m.cancelled
        || m.frozen
        || m.authorized_revision != Some(m.graph_revision)
        || graph.summary.required_total == 0
        || graph.summary.required_completed < graph.summary.required_total
    {
        return false;
    }
    !graph
        .latest_integration
        .as_ref()
        .filter(|i| i.milestone_revision == m.graph_revision)
        .is_some_and(|i| {
            matches!(
                i.status.as_str(),
                "preparing" | "testing" | "reviewing" | "passed"
            ) || is_evidence_lost_invalidation(i)
        })
}

fn is_version_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')
}

/// Token-boundary version label matcher so `"V1.1"` never falsely matches `"V1.10"` or `"V1.1.2"`.
/// Used strictly for legacy NULL-ID display lookup, never to grant or infer authorization.
fn contains_exact_version_token(text: &str, version_label: &str) -> bool {
    let needle = version_label.trim();
    if needle.is_empty() {
        return false;
    }
    for (idx, _) in text.match_indices(needle) {
        let before_ok = text[..idx]
            .chars()
            .next_back()
            .is_none_or(|c| !is_version_token_char(c));
        let mut after_chars = text[idx + needle.len()..].chars();
        let after_ok = match after_chars.next() {
            None => true,
            Some('.') => after_chars
                .next()
                .is_none_or(|c| !c.is_ascii_alphanumeric()),
            Some(c) => !is_version_token_char(c),
        };
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

/// Bounded in-memory authoritative state index built once per snapshot (zero N+1 queries).
struct RepoAuthorityContext<'a> {
    milestones: &'a [MilestoneGraph],
    milestones_by_id: BTreeMap<&'a str, &'a MilestoneGraph>,
    milestones_by_topic: BTreeMap<&'a str, Vec<&'a MilestoneGraph>>,
    ledgers_by_root: BTreeMap<&'a str, &'a RequirementCostLedger>,
    latest_plan_by_task: BTreeMap<&'a str, &'a PipelineBoardPlan>,
    runs_by_plan: BTreeMap<(&'a str, i64), Vec<&'a PipelineRun>>,
    lead_request_by_task: BTreeMap<&'a str, &'a LeadRequest>,
    assessment_by_id: BTreeMap<&'a str, &'a LeadAssessmentRecord>,
}

impl<'a> RepoAuthorityContext<'a> {
    fn build(
        milestones: &'a [MilestoneGraph],
        cost_ledgers: &'a [RequirementCostLedger],
        plans: &'a [PipelineBoardPlan],
        runs: &'a [PipelineRun],
        lead_requests: &'a [LeadRequest],
        assessments: &'a [LeadAssessmentRecord],
    ) -> Self {
        let mut milestones_by_id = BTreeMap::new();
        let mut milestones_by_topic: BTreeMap<&'a str, Vec<&'a MilestoneGraph>> = BTreeMap::new();
        for graph in milestones {
            milestones_by_id.insert(graph.milestone.id.as_str(), graph);
            if !graph.milestone.parent_topic.trim().is_empty() {
                milestones_by_topic
                    .entry(graph.milestone.parent_topic.as_str())
                    .or_default()
                    .push(graph);
            }
        }
        let ledgers_by_root = cost_ledgers
            .iter()
            .map(|l| (l.root_requirement_id.as_str(), l))
            .collect();
        // `pipeline_snapshot` returns latest plans newest-first per task_id.
        let mut latest_plan_by_task: BTreeMap<&'a str, &'a PipelineBoardPlan> = BTreeMap::new();
        for plan in plans {
            latest_plan_by_task
                .entry(plan.task_id.as_str())
                .or_insert(plan);
        }
        let mut runs_by_plan: BTreeMap<(&'a str, i64), Vec<&'a PipelineRun>> = BTreeMap::new();
        for run in runs {
            runs_by_plan
                .entry((run.plan_id.as_str(), run.plan_version))
                .or_default()
                .push(run);
        }
        let mut lead_request_by_task: BTreeMap<&'a str, &'a LeadRequest> = BTreeMap::new();
        for req in lead_requests {
            lead_request_by_task
                .entry(req.task_id.as_str())
                .and_modify(|existing| {
                    if req.revision > existing.revision {
                        *existing = req;
                    }
                })
                .or_insert(req);
        }
        let assessment_by_id = assessments.iter().map(|a| (a.id.as_str(), a)).collect();
        Self {
            milestones,
            milestones_by_id,
            milestones_by_topic,
            ledgers_by_root,
            latest_plan_by_task,
            runs_by_plan,
            lead_request_by_task,
            assessment_by_id,
        }
    }
}

enum MilestoneLookup<'a> {
    Found(&'a MilestoneGraph),
    MissingOldId,
    MissingOrNull,
}

fn lookup_milestone_for_item<'a>(
    ctx: &RepoAuthorityContext<'a>,
    milestone_id: Option<&str>,
    topic: Option<&str>,
    text_hint: &str,
) -> MilestoneLookup<'a> {
    if let Some(mid) = milestone_id.map(str::trim).filter(|s| !s.is_empty()) {
        return ctx
            .milestones_by_id
            .get(mid)
            .copied()
            .map_or(MilestoneLookup::MissingOldId, MilestoneLookup::Found);
    }
    // Legacy P4 rows may have `milestone_id = NULL`: resolve strictly within this repo's topic
    // using exact token-boundary version matching; ambiguous matches downgrade cleanly to MissingOrNull.
    let candidates: &[&MilestoneGraph] = topic
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|t| ctx.milestones_by_topic.get(t))
        .map_or(&[], Vec::as_slice);
    if !candidates.is_empty() {
        let mut exact_matches = candidates
            .iter()
            .copied()
            .filter(|g| contains_exact_version_token(text_hint, &g.milestone.version_label));
        if let Some(first) = exact_matches.next()
            && exact_matches.next().is_none()
        {
            return MilestoneLookup::Found(first);
        }
        if candidates.len() == 1 {
            return MilestoneLookup::Found(candidates[0]);
        }
    }
    MilestoneLookup::MissingOrNull
}

/// Resolves the single authoritative direct unauthorized draft successor of `predecessor`.
/// - If any direct successor is already authorized (e.g., V1.2 authorized while V1.3 is draft),
///   returns `None` so stale V1.1->V1.2 authorization prompts are resolved.
/// - Never guesses authorization targets from historical prose substrings.
fn find_direct_unauthorized_draft_successor<'a>(
    ctx: &RepoAuthorityContext<'a>,
    predecessor: &MilestoneGraph,
) -> Option<&'a MilestoneGraph> {
    let pred_id = predecessor.milestone.id.as_str();
    let direct: Vec<&'a MilestoneGraph> = ctx
        .milestones
        .iter()
        .filter(|g| g.milestone.predecessor_milestone_id.as_deref() == Some(pred_id))
        .collect();
    if direct
        .iter()
        .any(|g| g.milestone.authorized_revision.is_some())
    {
        return None;
    }
    let drafts: Vec<&'a MilestoneGraph> = direct
        .into_iter()
        .filter(|g| {
            g.milestone.authorized_revision.is_none()
                && !g.milestone.cancelled
                && !g.milestone.frozen
        })
        .collect();
    if drafts.len() == 1 {
        Some(drafts[0])
    } else {
        None
    }
}

fn latest_plan_all_steps_completed(
    ctx: &RepoAuthorityContext<'_>,
    plan: &PipelineBoardPlan,
) -> bool {
    let Some(runs) = ctx
        .runs_by_plan
        .get(&(plan.plan_id.as_str(), plan.plan_version))
    else {
        return false;
    };
    if runs.is_empty() {
        return false;
    }
    let mut latest_by_step: BTreeMap<&str, &PipelineRun> = BTreeMap::new();
    for run in runs {
        latest_by_step
            .entry(run.step_id.as_str())
            .and_modify(|cur| {
                if run.attempt > cur.attempt {
                    *cur = run;
                }
            })
            .or_insert(run);
    }
    !latest_by_step.is_empty()
        && latest_by_step
            .values()
            .all(|run| run.state == PipelineRunState::Completed)
}

struct FollowUpItemRef<'a> {
    trigger_kind: &'a str,
    acknowledged: bool,
    milestone_id: Option<&'a str>,
    topic: Option<&'a str>,
    root_requirement_id: Option<&'a str>,
    task_id: Option<&'a str>,
    conclusion: &'a str,
}

/// Evaluates whether a persisted alert, dispatch, or summary is already resolved by live
/// authoritative repository state. Returns `Some(reason_code)` when resolved/historical, or
/// `None` when still active and actionable. Never suppresses unresolved failures or unacknowledged
/// user feedback.
#[allow(clippy::too_many_lines)]
fn resolve_follow_up_item_state(
    ctx: &RepoAuthorityContext<'_>,
    item: &FollowUpItemRef<'_>,
) -> Option<&'static str> {
    if item.acknowledged {
        return Some("acknowledged");
    }
    match item.trigger_kind {
        "milestone_ready_for_integration" => {
            match lookup_milestone_for_item(ctx, item.milestone_id, item.topic, item.conclusion) {
                MilestoneLookup::Found(g) => {
                    if milestone_evidence_lost_integration(g).is_some() {
                        Some("integration_evidence_invalidated")
                    } else if is_milestone_ready_for_integration(g) {
                        None
                    } else if g.summary.status == "accepted" {
                        Some("milestone_accepted")
                    } else if g.summary.status == "awaiting_experience" {
                        Some("integration_passed")
                    } else if g.milestone.cancelled || g.milestone.frozen || g.milestone.paused {
                        Some("milestone_inactive")
                    } else {
                        Some("integration_started_or_not_ready")
                    }
                }
                MilestoneLookup::MissingOldId | MilestoneLookup::MissingOrNull => {
                    Some("milestone_missing_or_superseded")
                }
            }
        }
        "milestone_integration_passed" => {
            match lookup_milestone_for_item(ctx, item.milestone_id, item.topic, item.conclusion) {
                MilestoneLookup::Found(g) => {
                    if milestone_evidence_lost_integration(g).is_some() {
                        Some("integration_evidence_invalidated")
                    } else if !g.milestone.cancelled
                        && !g.milestone.frozen
                        && g.summary.status == "awaiting_experience"
                    {
                        None
                    } else if g.summary.status == "accepted" {
                        Some("milestone_accepted")
                    } else {
                        Some("integration_superseded")
                    }
                }
                MilestoneLookup::MissingOldId | MilestoneLookup::MissingOrNull => {
                    Some("milestone_missing_or_superseded")
                }
            }
        }
        "milestone_accepted" => {
            match lookup_milestone_for_item(ctx, item.milestone_id, item.topic, item.conclusion) {
                MilestoneLookup::Found(g) => {
                    if g.summary.status != "accepted"
                        || g.milestone.human_experience_status != "accepted"
                    {
                        Some("acceptance_revoked_or_invalidated")
                    } else if find_direct_unauthorized_draft_successor(ctx, g).is_some() {
                        None
                    } else {
                        Some("successor_authorized_or_none")
                    }
                }
                MilestoneLookup::MissingOldId | MilestoneLookup::MissingOrNull => {
                    Some("milestone_missing_or_superseded")
                }
            }
        }
        "milestone_integration_failed" | "milestone_review_changes_requested" => {
            match lookup_milestone_for_item(ctx, item.milestone_id, item.topic, item.conclusion) {
                MilestoneLookup::Found(g) => {
                    if matches!(
                        g.summary.status.as_str(),
                        "awaiting_experience" | "accepted"
                    ) || g.milestone.cancelled
                        || g.milestone.frozen
                    {
                        Some("milestone_recovered_or_inactive")
                    } else {
                        None
                    }
                }
                MilestoneLookup::MissingOldId => Some("milestone_missing_or_superseded"),
                MilestoneLookup::MissingOrNull => None,
            }
        }
        "root_start_budget_exhausted" => {
            if let Some(root_id) = item.root_requirement_id
                && let Some(ledger) = ctx.ledgers_by_root.get(root_id)
            {
                let start_cap = ledger
                    .max_start_limit
                    .saturating_add(ledger.extra_budget_authorized.saturating_mul(2));
                let has_blocked_run = item
                    .task_id
                    .and_then(|tid| ctx.latest_plan_by_task.get(tid))
                    .and_then(|plan| {
                        ctx.runs_by_plan
                            .get(&(plan.plan_id.as_str(), plan.plan_version))
                    })
                    .is_some_and(|runs| runs.iter().any(|r| r.state == PipelineRunState::Blocked));
                if ledger.start_count < start_cap && !has_blocked_run {
                    return Some("budget_replenished");
                }
            }
            None
        }
        "rework_exhausted" | "rework_stalled" | "review_rejected" | "test_regression"
        | "step_failed" | "step_blocked" | "step_interrupted" => {
            if let Some(tid) = item.task_id {
                if ctx
                    .lead_request_by_task
                    .get(tid)
                    .is_some_and(|req| req.state == "replaced")
                {
                    return Some("task_superseded");
                }
                if let Some(plan) = ctx.latest_plan_by_task.get(tid)
                    && latest_plan_all_steps_completed(ctx, plan)
                {
                    return Some("task_recovered");
                }
            }
            None
        }
        // User feedback and governance/revocation notices stay visible until explicitly acknowledged.
        _ => None,
    }
}

fn resolved_summary_conclusion(
    ctx: &RepoAuthorityContext<'_>,
    summary: &LeadFollowUpTopicSummary,
    reason: &str,
) -> String {
    let label = summary
        .milestone_id
        .as_deref()
        .and_then(|mid| ctx.milestones_by_id.get(mid))
        .map_or("Milestone", |g| g.milestone.version_label.as_str());
    match reason {
        "successor_authorized_or_none" => {
            format!("{label} is accepted; follow-up authorization is already resolved.")
        }
        "acceptance_revoked_or_invalidated" => {
            format!(
                "{label} earlier acceptance is no longer valid because verification evidence changed or was invalidated."
            )
        }
        "integration_evidence_invalidated" => {
            format!(
                "{label} integration evidence was invalidated; previous readiness notice is historical."
            )
        }
        "milestone_accepted" => format!("{label} is accepted."),
        "integration_passed" => {
            format!("{label} passed isolated integration and is awaiting experience verification.")
        }
        "integration_started_or_not_ready" => {
            format!("{label} integration state updated; previous readiness prompt is historical.")
        }
        "milestone_recovered_or_inactive" => {
            format!("{label} issue was resolved or milestone is no longer active.")
        }
        "milestone_missing_or_superseded" => {
            "Referenced milestone version was superseded or removed.".to_owned()
        }
        "budget_replenished" => {
            "Requirement start budget was replenished and the block was cleared.".to_owned()
        }
        "task_recovered" | "task_superseded" => {
            "Previous task issue was recovered or superseded by a newer revision.".to_owned()
        }
        _ => summary.conclusion.clone(),
    }
}

fn is_revocation_notice_trigger(trigger_kind: &str) -> bool {
    matches!(
        trigger_kind,
        "task_frozen"
            | "task_cancelled"
            | "milestone_frozen"
            | "milestone_cancelled"
            | "milestone_paused"
            | "task_paused"
            | "policy_changed"
            | "sharing_policy_changed"
            | "decision_revoked"
            | "lead_cancelled"
    )
}

/// Context passed into `AssessmentModelRunner::synthesize`.
pub(crate) struct ModelSynthesisContext<'a> {
    pub event: &'a LeadOutboxEvent,
    pub baseline: &'a AssessmentOutput,
    pub assessment_id: &'a str,
    pub lease_token: &'a str,
    pub approved_engine: &'a str,
    pub approved_model: Option<&'a str>,
    pub start_policy_revision: i64,
    pub cancel: CancellationToken,
}

/// Result of a successful bounded read-only model synthesis turn.
#[derive(Debug, Clone)]
pub(crate) struct ModelSynthesisResponse {
    pub engine: String,
    pub model: Option<String>,
    pub conclusion: String,
    pub next_step: Option<String>,
    pub decision_needed: Option<String>,
    pub duration_ms: i64,
    pub tokens_used: Option<i64>,
    pub token_source: String,
}

/// Explicit outcome of attempting a bounded read-only model synthesis turn.
#[derive(Debug, Clone)]
pub(crate) enum ModelAttemptOutcome {
    /// Blocked before launching (offline, sharing denied, policy changed, unapproved engine) — 0 launch attempts.
    NotEligible(&'static str),
    /// Seat unavailable or foreground demand preempted before launch — caller releases with backoff.
    SeatBusyOrPreempted(&'static str),
    /// QA isolation hard-blocked a turn that passed every gate and would have launched an external CLI.
    QaIsolatedBlocked {
        engine: String,
        model: Option<String>,
        duration_ms: i64,
    },
    /// Real launch attempt succeeded with a non-empty reply.
    Completed(ModelSynthesisResponse),
    /// Real launch attempt returned an empty reply — STILL billed as a model attempt.
    EmptyReply {
        engine: String,
        model: Option<String>,
        duration_ms: i64,
    },
    /// Real launch attempt failed, timed out, or was cancelled/preempted — STILL billed as a model attempt.
    FailedOrCancelled {
        engine: String,
        model: Option<String>,
        duration_ms: i64,
        cancelled: bool,
        preempted: bool,
        error: String,
    },
}

/// Abstraction for read-only model assessment execution so production uses the real
/// read-only CLI driver (`LiveAssessmentRunner`) while unit tests verify every real
/// consumer path deterministically without requiring external API keys.
pub(crate) trait AssessmentModelRunner: Send + Sync {
    fn synthesize<'a>(
        &'a self,
        store: &'a LocalSnapshotStore,
        ctx: &'a ModelSynthesisContext<'a>,
    ) -> Pin<Box<dyn Future<Output = Result<ModelAttemptOutcome, String>> + Send + 'a>>;
}

/// Deterministic no-model runner used in unit tests.
#[cfg(test)]
pub(crate) struct NoModelRunner;

#[cfg(test)]
impl AssessmentModelRunner for NoModelRunner {
    fn synthesize<'a>(
        &'a self,
        _store: &'a LocalSnapshotStore,
        _ctx: &'a ModelSynthesisContext<'a>,
    ) -> Pin<Box<dyn Future<Output = Result<ModelAttemptOutcome, String>> + Send + 'a>> {
        Box::pin(async { Ok(ModelAttemptOutcome::NotEligible("no_model_test_runner")) })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MonitorAbort {
    PreemptedByForeground,
    LeaseOrSeatLost,
}

/// Background lease + seat heartbeat and foreground-preemption monitor running alongside
/// an active read-only CLI assessment turn.
#[allow(clippy::too_many_arguments)]
async fn monitor_assessment_turn(
    store: LocalSnapshotStore,
    app: AppHandle,
    repo_key: String,
    sequence: i64,
    assessment_id: String,
    lease_token: String,
    seat_token: String,
    cli_request_id: String,
) -> MonitorAbort {
    let mut ticker = tokio::time::interval(Duration::from_millis(HEARTBEAT_POLL_MS));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut tick_count: u32 = 0;
    loop {
        ticker.tick().await;
        if store
            .has_foreground_pipeline_demand(&repo_key)
            .await
            .unwrap_or(false)
        {
            let _ = cancel_cli_turn_by_id(&app, &cli_request_id);
            return MonitorAbort::PreemptedByForeground;
        }
        tick_count = tick_count.wrapping_add(1);
        if tick_count.is_multiple_of(LEASE_RENEW_TICKS) {
            let now_ms = Utc::now().timestamp_millis();
            let lease_ok = store
                .renew_lead_assessment_lease(
                    &repo_key,
                    sequence,
                    &assessment_id,
                    &lease_token,
                    DEFAULT_OUTBOX_LEASE_MS,
                    now_ms,
                )
                .await
                .unwrap_or(false);
            let seat_ok = store
                .update_pipeline_seat(&seat_token, true)
                .await
                .unwrap_or(false);
            if !lease_ok || !seat_ok {
                let _ = cancel_cli_turn_by_id(&app, &cli_request_id);
                return MonitorAbort::LeaseOrSeatLost;
            }
        }
    }
}

/// Production read-only model runner enforcing:
/// - Explicit user-approved read-only engine & optional model lock (NEVER picks a default tool)
/// - Global remote-AI policy and project sharing policy
/// - Lowest-priority `assessment` seat reservation (preserving interactive seats)
/// - Last-moment post-seat re-verification of sharing, remote AI, consumer mode/lock, policy rev, foreground demand
/// - QA isolation hard-block (counts `would_send_model_attempts`, never spawns external CLI in `p4_demo`/`p4_idle_30m`)
/// - Lease+seat heartbeat and foreground-demand child cancellation
/// - Unconditional billing of every real launch attempt (including failure, timeout, cancel, empty reply).
struct LiveAssessmentRunner {
    app: AppHandle,
}

impl AssessmentModelRunner for LiveAssessmentRunner {
    #[allow(clippy::too_many_lines)]
    fn synthesize<'a>(
        &'a self,
        store: &'a LocalSnapshotStore,
        ctx: &'a ModelSynthesisContext<'a>,
    ) -> Pin<Box<dyn Future<Output = Result<ModelAttemptOutcome, String>> + Send + 'a>> {
        Box::pin(async move {
            // 1. Strict explicit engine & model lock — NEVER guess or pick "first registered tool".
            let Some(tool) = parse_approved_read_only_tool(ctx.approved_engine) else {
                return Ok(ModelAttemptOutcome::NotEligible("unapproved_engine"));
            };
            if ctx.approved_model.is_none_or(|s| s.trim().is_empty()) {
                return Ok(ModelAttemptOutcome::NotEligible("missing_approved_model"));
            }
            if ensure_remote_ai_allowed(store, None).await.is_err() {
                return Ok(ModelAttemptOutcome::NotEligible("remote_ai_disabled"));
            }
            if ctx.cancel.is_cancelled() {
                return Ok(ModelAttemptOutcome::SeatBusyOrPreempted("cancelled"));
            }
            let Some(project_root) =
                resolve_registered_project_root(&self.app, &ctx.event.repo_key)
            else {
                return Ok(ModelAttemptOutcome::NotEligible("unregistered_project"));
            };
            let Ok(scope) = project_scope(&project_root) else {
                return Ok(ModelAttemptOutcome::NotEligible("invalid_project_scope"));
            };
            let engine_id = engine_name(tool);
            if crate::commands::project_context::ensure_engine_sharing_allowed(
                store,
                &scope.repository_id,
                engine_id,
                None,
            )
            .await
            .is_err()
            {
                return Ok(ModelAttemptOutcome::NotEligible("sharing_policy_denied"));
            }

            let request_id = format!("lead-assess-{}", Uuid::new_v4().simple());
            // 2. Reserve lowest-priority `assessment` seat (yields to waiting/chat, preserves interactive seat).
            let seat = store
                .reserve_pipeline_seat(&ctx.event.repo_key, engine_id, "assessment", &request_id)
                .await
                .map_err(safe_store_error)?;
            let Some(seat_token) = seat else {
                return Ok(ModelAttemptOutcome::SeatBusyOrPreempted(
                    "assessment_seat_busy",
                ));
            };

            // 3. Last-moment post-seat re-verification right before launch!
            let post_seat_ok = async {
                if ctx.cancel.is_cancelled()
                    || store
                        .has_foreground_pipeline_demand(&ctx.event.repo_key)
                        .await
                        .unwrap_or(true)
                {
                    return Err(ModelAttemptOutcome::SeatBusyOrPreempted(
                        "preempted_after_seat",
                    ));
                }
                let consumer = store
                    .get_lead_consumer_state(&ctx.event.repo_key)
                    .await
                    .map_err(|_| ModelAttemptOutcome::NotEligible("consumer_read_failed"))?;
                if consumer.paused
                    || LeadFollowUpMode::parse(&consumer.mode) != LeadFollowUpMode::AuthorizedAuto
                    || !consumer.model_assessment_enabled
                    || consumer.approved_engine.as_deref() != Some(ctx.approved_engine)
                    || consumer.approved_model.as_deref() != ctx.approved_model
                {
                    return Err(ModelAttemptOutcome::NotEligible(
                        "consumer_control_changed_before_launch",
                    ));
                }
                let policy = store
                    .pipeline_policy(&ctx.event.repo_key)
                    .await
                    .map_err(|_| ModelAttemptOutcome::NotEligible("policy_read_failed"))?;
                if policy.revision != ctx.start_policy_revision {
                    return Err(ModelAttemptOutcome::NotEligible(
                        "policy_changed_before_launch",
                    ));
                }
                if ensure_remote_ai_allowed(store, None).await.is_err() {
                    return Err(ModelAttemptOutcome::NotEligible(
                        "remote_ai_disabled_before_launch",
                    ));
                }
                if crate::commands::project_context::ensure_engine_sharing_allowed(
                    store,
                    &scope.repository_id,
                    engine_id,
                    None,
                )
                .await
                .is_err()
                {
                    return Err(ModelAttemptOutcome::NotEligible(
                        "sharing_revoked_before_launch",
                    ));
                }
                Ok(())
            }
            .await;

            if let Err(blocked) = post_seat_ok {
                let _ = store.update_pipeline_seat(&seat_token, false).await;
                return Ok(blocked);
            }

            // 4. QA isolation gate: in `p4_demo`/`p4_idle_30m`, hard-block real external CLI spawning
            // while recording real `would_send_model_attempts` + `model_attempts` so any regression fails QA.
            if is_qa_cli_isolated(&self.app) {
                METRICS
                    .would_send_model_attempts
                    .fetch_add(1, Ordering::Relaxed);
                METRICS.model_attempts.fetch_add(1, Ordering::Relaxed);
                let _ = store.update_pipeline_seat(&seat_token, false).await;
                return Ok(ModelAttemptOutcome::QaIsolatedBlocked {
                    engine: engine_id.to_owned(),
                    model: ctx.approved_model.map(str::to_owned),
                    duration_ms: 0,
                });
            }

            // 5. Register CLI request_id on our exact assessment handle so external cancellation kills the child promptly.
            if let Ok(mut map) = ACTIVE_ASSESSMENTS.lock()
                && let Some(entries) = map.get_mut(&ctx.event.repo_key)
                && let Some(handle) = entries.iter_mut().find(|h| h.id == ctx.assessment_id)
            {
                handle.cli_request_id = Some(request_id.clone());
            }

            // Record the real launch attempt BEFORE awaiting CLI so failure/timeout/cancel/empty reply are all counted.
            METRICS.model_attempts.fetch_add(1, Ordering::Relaxed);
            let started = Instant::now();
            let prompt = build_read_only_assessment_prompt(ctx.event, ctx.baseline);
            let worktree_str = project_root.to_string_lossy().into_owned();

            let turn_future = Box::pin(execute_cli_turn_internal(
                self.app.clone(),
                request_id.clone(),
                tool,
                worktree_str,
                prompt,
                None,
                None,
                Some("read_only".to_owned()),
                CliRuntimeLaunchOptions {
                    model: ctx.approved_model.map(str::to_owned),
                    cli_sandbox: Some("plan_readonly".to_owned()),
                    ..Default::default()
                },
                Vec::new(),
                None,
                false,
                false,
                true,
                Some(ASSESSMENT_TIMEOUT_SECS),
                None,
                None,
                AgentHandoffLaunch::default(),
            ));

            let monitor_future = monitor_assessment_turn(
                store.clone(),
                self.app.clone(),
                ctx.event.repo_key.clone(),
                ctx.event.sequence,
                ctx.assessment_id.to_owned(),
                ctx.lease_token.to_owned(),
                seat_token.clone(),
                request_id.clone(),
            );

            let (outcome, preempted) = tokio::select! {
                biased;
                () = ctx.cancel.cancelled() => {
                    let _ = cancel_cli_turn_by_id(&self.app, &request_id);
                    (Err("cancelled::Assessment cancelled.".to_owned()), false)
                }
                abort = monitor_future => {
                    let _ = cancel_cli_turn_by_id(&self.app, &request_id);
                    match abort {
                        MonitorAbort::PreemptedByForeground => (
                            Err("cancelled::Preempted by foreground interactive demand.".to_owned()),
                            true,
                        ),
                        MonitorAbort::LeaseOrSeatLost => (
                            Err("cancelled::Assessment lease or seat lost during execution.".to_owned()),
                            false,
                        ),
                    }
                }
                res = turn_future => (res, false),
            };

            let _ = store.update_pipeline_seat(&seat_token, false).await;
            let duration_ms = i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX);

            match outcome {
                Ok(turn) => {
                    let trimmed = turn.content.trim();
                    if trimmed.is_empty() {
                        Ok(ModelAttemptOutcome::EmptyReply {
                            engine: engine_id.to_owned(),
                            model: ctx.approved_model.map(str::to_owned),
                            duration_ms,
                        })
                    } else {
                        Ok(ModelAttemptOutcome::Completed(
                            parse_assessment_model_reply(
                                engine_id,
                                ctx.approved_model,
                                trimmed,
                                duration_ms,
                            ),
                        ))
                    }
                }
                Err(err) => Ok(ModelAttemptOutcome::FailedOrCancelled {
                    engine: engine_id.to_owned(),
                    model: ctx.approved_model.map(str::to_owned),
                    duration_ms,
                    cancelled: preempted
                        || err.starts_with("cancelled::")
                        || ctx.cancel.is_cancelled(),
                    preempted,
                    error: err,
                }),
            }
        })
    }
}

fn resolve_registered_project_root(app: &AppHandle, repo_key: &str) -> Option<PathBuf> {
    let review = app.try_state::<ReviewState>()?;
    review.root_for_repo_key(app, repo_key)
}

fn build_read_only_assessment_prompt(
    event: &LeadOutboxEvent,
    baseline: &AssessmentOutput,
) -> String {
    format!(
        "You are Nodal Studio's read-only Lead Follow-Up Assessor.\n\
         STRICT RULES: Read-only analysis ONLY. Do NOT edit files, run destructive commands, or assume authorization for unapproved milestones.\n\
         Summarize the current status concisely in JSON with keys: conclusion, nextStep, decisionNeeded (string or null).\n\
         Trigger: {}\n\
         Object: {} / {} (rev {})\n\
         Baseline conclusion: {}\n\
         Baseline blockers: {}\n\
         Event summary: {}",
        event.trigger_kind,
        event.object_type,
        event.object_id,
        event.revision,
        baseline.conclusion,
        baseline.blockers.join("; "),
        event.summary_json.chars().take(1_200).collect::<String>(),
    )
}

fn parse_assessment_model_reply(
    engine: &str,
    approved_model: Option<&str>,
    content: &str,
    duration_ms: i64,
) -> ModelSynthesisResponse {
    if let Ok(parsed) = serde_json::from_str::<Value>(content)
        && let Some(conclusion) = parsed.get("conclusion").and_then(Value::as_str)
    {
        return ModelSynthesisResponse {
            engine: engine.to_owned(),
            model: approved_model.map(str::to_owned),
            conclusion: conclusion.chars().take(600).collect(),
            next_step: parsed
                .get("nextStep")
                .and_then(Value::as_str)
                .map(|s| s.chars().take(400).collect()),
            decision_needed: parsed
                .get("decisionNeeded")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.chars().take(400).collect()),
            duration_ms,
            tokens_used: None,
            token_source: "unknown".to_owned(),
        };
    }
    ModelSynthesisResponse {
        engine: engine.to_owned(),
        model: approved_model.map(str::to_owned),
        conclusion: content.chars().take(600).collect(),
        next_step: None,
        decision_needed: None,
        duration_ms,
        tokens_used: None,
        token_source: "unknown".to_owned(),
    }
}

/// Authoritative state snapshot captured at Checkpoint 1 and re-verified at Checkpoints 2-4
/// and inside the atomic `SQLite` CAS commit transaction.
#[derive(Debug, Clone, Default)]
#[allow(clippy::struct_excessive_bools)]
pub(crate) struct ExpectedAuthorityState<'a> {
    pub policy_revision: i64,
    pub plan_id: Option<&'a str>,
    pub plan_version: Option<i64>,
    pub milestone_graph_revision: Option<i64>,
    pub approved_engine: Option<&'a str>,
    pub approved_model: Option<&'a str>,
    pub require_model_enabled: bool,
    pub require_target_exists: bool,
}

/// Verifies authorization revision, consumer control state, foreground demand, model lock,
/// latest plan version, milestone graph revision, and decision revocation at each of the 4 checkpoints.
#[allow(clippy::too_many_lines)]
pub(crate) async fn verify_authority_checkpoint(
    store: &LocalSnapshotStore,
    event: &LeadOutboxEvent,
    checkpoint: AuthorityCheckpoint,
    expected: Option<&ExpectedAuthorityState<'_>>,
    recommended_action: Option<&RecommendedAction>,
) -> Result<AuthorityVerdict, String> {
    let consumer = store
        .get_lead_consumer_state(&event.repo_key)
        .await
        .map_err(safe_store_error)?;
    let mode = LeadFollowUpMode::parse(&consumer.mode);

    if consumer.paused {
        return Ok(AuthorityVerdict::StaleOrRevoked {
            code: "consumer_paused",
            reason: format!(
                "Follow-up consumer is paused at checkpoint '{}'.",
                checkpoint.as_str()
            ),
        });
    }

    if let Some(exp) = expected
        && exp.require_model_enabled
        && (!consumer.model_assessment_enabled
            || consumer.approved_engine.as_deref() != exp.approved_engine
            || consumer.approved_model.as_deref() != exp.approved_model)
    {
        return Ok(AuthorityVerdict::StaleOrRevoked {
            code: "model_authority_changed",
            reason: format!(
                "Background model opt-in or locked engine/model changed at checkpoint '{}'.",
                checkpoint.as_str()
            ),
        });
    }

    // Foreground interactive waiting/chat demand preempts background model scheduling.
    if matches!(
        checkpoint,
        AuthorityCheckpoint::BeforeSchedule | AuthorityCheckpoint::BeforeModelSend
    ) && store
        .has_foreground_pipeline_demand(&event.repo_key)
        .await
        .map_err(safe_store_error)?
    {
        return Ok(AuthorityVerdict::PreemptedByForeground);
    }

    // Policy revision re-check at every checkpoint.
    let current_policy = store
        .pipeline_policy(&event.repo_key)
        .await
        .map_err(safe_store_error)?;
    if let Some(exp) = expected
        && current_policy.revision != exp.policy_revision
    {
        return Ok(AuthorityVerdict::StaleOrRevoked {
            code: "policy_revision_changed",
            reason: format!(
                "Policy revision changed ({} -> {}) at checkpoint '{}'.",
                exp.policy_revision,
                current_policy.revision,
                checkpoint.as_str()
            ),
        });
    }

    let is_revocation_notice = is_revocation_notice_trigger(&event.trigger_kind);

    if !is_revocation_notice {
        if store
            .has_decision_revoked_after(&event.repo_key, event.sequence)
            .await
            .map_err(safe_store_error)?
        {
            return Ok(AuthorityVerdict::StaleOrRevoked {
                code: "decision_revoked",
                reason: format!(
                    "A project decision was revoked after this event at checkpoint '{}'.",
                    checkpoint.as_str()
                ),
            });
        }

        if let Some(ref task_id) = event.task_id {
            let lead_requests = store
                .lead_requests(&event.repo_key)
                .await
                .map_err(safe_store_error)?;
            if lead_requests
                .iter()
                .any(|r| &r.task_id == task_id && matches!(r.state.as_str(), "frozen" | "replaced"))
            {
                return Ok(AuthorityVerdict::StaleOrRevoked {
                    code: "task_frozen_or_replaced",
                    reason: format!(
                        "Task '{task_id}' is frozen or replaced at checkpoint '{}'.",
                        checkpoint.as_str()
                    ),
                });
            }
            if let Some(plan) = store
                .latest_pipeline_plan_for_task(&event.repo_key, task_id)
                .await
                .map_err(safe_store_error)?
            {
                let (_, _, cancelled) = store
                    .pipeline_usage(&plan)
                    .await
                    .map_err(safe_store_error)?;
                if cancelled || plan.paused {
                    return Ok(AuthorityVerdict::StaleOrRevoked {
                        code: "task_paused_or_cancelled",
                        reason: format!(
                            "Latest plan for task '{task_id}' is paused or cancelled at checkpoint '{}'.",
                            checkpoint.as_str()
                        ),
                    });
                }
                let exp_pid = expected
                    .and_then(|e| e.plan_id)
                    .or(event.plan_id.as_deref());
                let exp_ver = expected.and_then(|e| e.plan_version).or(event.plan_version);
                if let Some(pid) = exp_pid
                    && (plan.plan_id != pid || exp_ver.is_some_and(|v| plan.plan_version != v))
                {
                    return Ok(AuthorityVerdict::StaleOrRevoked {
                        code: "plan_superseded",
                        reason: format!(
                            "Task '{task_id}' moved to a newer plan ({} v{}) at checkpoint '{}'.",
                            plan.plan_id,
                            plan.plan_version,
                            checkpoint.as_str()
                        ),
                    });
                }
            } else if expected.is_some_and(|e| e.require_target_exists && e.plan_id.is_some()) {
                return Ok(AuthorityVerdict::StaleOrRevoked {
                    code: "missing_plan",
                    reason: format!(
                        "Expected plan for task '{task_id}' is missing at checkpoint '{}'.",
                        checkpoint.as_str()
                    ),
                });
            }
        }

        if let Some(ref milestone_id) = event.milestone_id {
            let graph = store
                .get_milestone_graph(&event.repo_key, milestone_id)
                .await
                .map_err(safe_store_error)?;
            match graph {
                Some(graph) => {
                    if graph.milestone.paused || graph.milestone.cancelled || graph.milestone.frozen
                    {
                        return Ok(AuthorityVerdict::StaleOrRevoked {
                            code: "milestone_inactive",
                            reason: format!(
                                "Milestone '{}' is paused, cancelled, or frozen at checkpoint '{}'.",
                                graph.milestone.version_label,
                                checkpoint.as_str()
                            ),
                        });
                    }
                    let expected_graph_rev = expected
                        .and_then(|e| e.milestone_graph_revision)
                        .or_else(|| {
                            is_milestone_graph_revision_event(event).then_some(event.revision)
                        });
                    if let Some(exp_rev) = expected_graph_rev
                        && graph.milestone.graph_revision != exp_rev
                    {
                        return Ok(AuthorityVerdict::StaleOrRevoked {
                            code: "milestone_revision_changed",
                            reason: format!(
                                "Milestone '{}' graph revision changed ({exp_rev} -> {}) at checkpoint '{}'.",
                                graph.milestone.version_label,
                                graph.milestone.graph_revision,
                                checkpoint.as_str()
                            ),
                        });
                    }
                    // Even when graph_revision has not changed, deferred stale milestone action
                    // triggers must not fire once authoritative milestone state moved on.
                    let is_currently_authorized =
                        graph.milestone.authorized_revision == Some(graph.milestone.graph_revision);
                    if is_currently_authorized
                        && event.trigger_kind == "milestone_ready_for_integration"
                        && !is_milestone_ready_for_integration(&graph)
                    {
                        return Ok(AuthorityVerdict::StaleOrRevoked {
                            code: "milestone_no_longer_ready",
                            reason: format!(
                                "Milestone '{}' is no longer ready for isolated integration (status='{}') at checkpoint '{}'.",
                                graph.milestone.version_label,
                                graph.summary.status,
                                checkpoint.as_str()
                            ),
                        });
                    }
                    if is_currently_authorized
                        && event.trigger_kind == "milestone_integration_passed"
                        && graph.summary.status != "awaiting_experience"
                    {
                        return Ok(AuthorityVerdict::StaleOrRevoked {
                            code: "milestone_integration_superseded",
                            reason: format!(
                                "Milestone '{}' status is '{}' (no longer awaiting_experience) at checkpoint '{}'.",
                                graph.milestone.version_label,
                                graph.summary.status,
                                checkpoint.as_str()
                            ),
                        });
                    }
                }
                None if event.object_type == "milestone"
                    || expected.is_some_and(|e| e.require_target_exists) =>
                {
                    return Ok(AuthorityVerdict::StaleOrRevoked {
                        code: "missing_milestone",
                        reason: format!(
                            "Milestone '{milestone_id}' is missing at checkpoint '{}'.",
                            checkpoint.as_str()
                        ),
                    });
                }
                None => {}
            }
        }
    }

    // Checkpoint 4: Strict enforcement before applying any bounded automatic action.
    if checkpoint == AuthorityCheckpoint::BeforeActionApply {
        if mode == LeadFollowUpMode::AdvisoryOnly {
            return Ok(AuthorityVerdict::AdvisoryOnly);
        }
        if event.evidence_digest.trim().is_empty() {
            return Ok(AuthorityVerdict::StaleOrRevoked {
                code: "missing_evidence",
                reason: "Automatic action rejected because event lacks a valid evidence digest."
                    .into(),
            });
        }
        if let Some(action) = recommended_action {
            // Assessment recommendations can NEVER self-authorize.
            if action.requires_authorization
                || action.kind == FollowUpActionKind::RequireHumanAuthorization
            {
                return Ok(AuthorityVerdict::StaleOrRevoked {
                    code: "requires_human_authorization",
                    reason: "Recommended action requires explicit user authorization; auto-execution denied."
                        .into(),
                });
            }
            // Milestone-targeted actions MUST verify that the milestone is explicitly authorized at its current graph_revision.
            if let Some(ref milestone_id) = event.milestone_id
                && matches!(
                    action.kind,
                    FollowUpActionKind::NotifyMilestoneReadyForIntegration
                )
            {
                let graph = store
                    .get_milestone_graph(&event.repo_key, milestone_id)
                    .await
                    .map_err(safe_store_error)?;
                let authorized = graph.as_ref().is_some_and(|g| {
                    !g.milestone.paused
                        && !g.milestone.cancelled
                        && !g.milestone.frozen
                        && g.milestone.authorized_revision == Some(g.milestone.graph_revision)
                });
                if !authorized {
                    return Ok(AuthorityVerdict::StaleOrRevoked {
                        code: "unauthorized_milestone",
                        reason: format!(
                            "Milestone '{milestone_id}' is not authorized at its current revision; zero execution allowed."
                        ),
                    });
                }
            }
        }
    }

    Ok(AuthorityVerdict::Allowed {
        mode,
        policy_revision: current_policy.revision,
    })
}

/// Evaluates an outbox event purely programmatically against live authoritative `SQLite` state.
/// Produces 0 model calls.
#[allow(clippy::too_many_lines)]
async fn evaluate_programmatic_assessment(
    store: &LocalSnapshotStore,
    event: &LeadOutboxEvent,
) -> Result<AssessmentOutput, String> {
    let summary_val: Value =
        serde_json::from_str(&event.summary_json).unwrap_or_else(|_| json!({}));

    let milestone: Option<MilestoneGraph> = if let Some(ref mid) = event.milestone_id {
        store
            .get_milestone_graph(&event.repo_key, mid)
            .await
            .map_err(safe_store_error)?
    } else {
        None
    };

    let mut completed_summary = String::new();
    let mut pending_verification = String::new();
    let mut blockers: Vec<String> = Vec::new();

    if let Some(ref graph) = milestone {
        completed_summary = format!(
            "{} ({}/{})",
            graph.milestone.version_label,
            graph.summary.required_completed,
            graph.summary.required_total
        );
        pending_verification = if is_milestone_ready_for_integration(graph) {
            "All required tasks verified; ready for isolated milestone integration.".into()
        } else {
            match graph.summary.status.as_str() {
                "accepted" => "All required tasks verified and accepted.".into(),
                "awaiting_experience" => {
                    "Integration tests and independent review passed; awaiting user experience verification."
                        .into()
                }
                "integrating" => {
                    "Isolated milestone integration tests or independent final review in progress."
                        .into()
                }
                other => format!("Milestone status: {other}"),
            }
        };
        for b in &graph.summary.blockers {
            blockers.push(format!("{}: {}", b.code, b.reason));
        }
    } else if let Some(ref tid) = event.task_id
        && let Some(plan) = store
            .latest_pipeline_plan_for_task(&event.repo_key, tid)
            .await
            .map_err(safe_store_error)?
    {
        let runs = store
            .pipeline_submission_runs(&plan)
            .await
            .map_err(safe_store_error)?;
        let done = runs
            .iter()
            .filter(|r| r.state == PipelineRunState::Completed)
            .count();
        let active = runs
            .iter()
            .filter(|r| {
                matches!(
                    r.state,
                    PipelineRunState::Queued
                        | PipelineRunState::Claimed
                        | PipelineRunState::Running
                )
            })
            .count();
        let failed = runs
            .iter()
            .filter(|r| {
                matches!(
                    r.state,
                    PipelineRunState::Failed | PipelineRunState::Blocked
                )
            })
            .count();
        completed_summary = format!("{done} steps completed");
        pending_verification = if active > 0 {
            format!("{active} steps in progress")
        } else if failed > 0 {
            format!("{failed} steps failed or blocked")
        } else {
            "Awaiting final verification".into()
        };
    }

    let (severity, conclusion, decision_needed, next_step, recommended_action) = match event
        .trigger_kind
        .as_str()
    {
        "root_start_budget_exhausted" => {
            let err_detail = summary_val
                .get("error")
                .and_then(Value::as_str)
                .map(|s| {
                    s.trim()
                        .strip_prefix("root_start_budget_exhausted::")
                        .unwrap_or(s.trim())
                })
                .filter(|s| !s.is_empty());
            let step_id = summary_val
                .get("stepId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty());
            blockers.push(match err_detail {
                Some(detail) => format!(
                    "Root requirement start budget exhausted: {}",
                    detail.chars().take(200).collect::<String>()
                ),
                None => {
                    "Root requirement pipeline start budget exhausted before step launch.".into()
                }
            });
            let conclusion = match step_id {
                Some(step) => format!(
                    "Step '{step}' is blocked because the root requirement start budget is exhausted."
                ),
                None => "Pipeline step is blocked because the root requirement start budget is exhausted."
                    .to_owned(),
            };
            (
                "critical".to_owned(),
                conclusion,
                Some("Authorize additional requirement budget and retry the blocked step.".to_owned()),
                "Review accumulated starts in the cost ledger, authorize extra budget if appropriate, and run recovery retry on the blocked step."
                    .to_owned(),
                Some(RecommendedAction {
                    kind: FollowUpActionKind::EscalateReworkLimit,
                    target_id: event.object_id.clone(),
                    target_revision: event.revision,
                    requires_authorization: true,
                    summary: "Request explicit extra requirement budget before starting more steps.".into(),
                }),
            )
        }
        "rework_exhausted" => {
            blockers.push("Automatic rework budget exhausted.".into());
            (
                "critical".to_owned(),
                "Automatic rework budget is exhausted; manual decision or extra budget authorization is required."
                    .to_owned(),
                Some("Authorize additional rework budget or revise the plan.".to_owned()),
                "Inspect the failing step evidence and choose whether to authorize additional budget or adjust scope."
                    .to_owned(),
                Some(RecommendedAction {
                    kind: FollowUpActionKind::EscalateReworkLimit,
                    target_id: event.object_id.clone(),
                    target_revision: event.revision,
                    requires_authorization: true,
                    summary: "Request explicit user authorization before additional rework.".into(),
                }),
            )
        }
        "rework_stalled" => {
            blockers.push("Consecutive rework attempts produced identical failure state.".into());
            (
                "critical".to_owned(),
                "Automatic rework stalled on the same workspace fingerprint without progress."
                    .to_owned(),
                Some("Decide how to unblock the stalled step.".to_owned()),
                "Review the repeated failure diagnostics and provide guidance or revise acceptance steps."
                    .to_owned(),
                Some(RecommendedAction {
                    kind: FollowUpActionKind::EscalateReworkLimit,
                    target_id: event.object_id.clone(),
                    target_revision: event.revision,
                    requires_authorization: true,
                    summary: "Escalate stalled rework to the user.".into(),
                }),
            )
        }
        "review_rejected" => {
            blockers.push("Independent review requested changes.".into());
            (
                "critical".to_owned(),
                "Independent review requested changes that were not auto-reworked.".to_owned(),
                Some("Confirm whether to repair the review findings or update scope.".to_owned()),
                "Review the independent reviewer's findings and confirm the next repair pass."
                    .to_owned(),
                Some(RecommendedAction {
                    kind: FollowUpActionKind::RequireHumanAuthorization,
                    target_id: event.object_id.clone(),
                    target_revision: event.revision,
                    requires_authorization: true,
                    summary: "Await user confirmation for review repair.".into(),
                }),
            )
        }
        "test_regression" | "step_failed" => {
            let err_text = summary_val
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Verification step failed.");
            blockers.push(err_text.chars().take(240).collect());
            (
                "critical".to_owned(),
                format!(
                    "Execution or verification failed: {}",
                    err_text.chars().take(200).collect::<String>()
                ),
                Some("Inspect failure and approve next fix.".to_owned()),
                "Inspect failing test/step evidence before queuing a new fix.".to_owned(),
                Some(RecommendedAction {
                    kind: FollowUpActionKind::RequireHumanAuthorization,
                    target_id: event.object_id.clone(),
                    target_revision: event.revision,
                    requires_authorization: true,
                    summary: "Requires user decision on failure remediation.".into(),
                }),
            )
        }
        "step_blocked" => {
            blockers.push("Step blocked on environment, permissions, or missing evidence.".into());
            (
                "critical".to_owned(),
                "Execution step is blocked and requires attention.".to_owned(),
                Some("Unblock missing dependency, permission, or environment issue.".to_owned()),
                "Resolve the blocker and resume or retry the step.".to_owned(),
                Some(RecommendedAction {
                    kind: FollowUpActionKind::RequireHumanAuthorization,
                    target_id: event.object_id.clone(),
                    target_revision: event.revision,
                    requires_authorization: true,
                    summary: "Await blocker resolution.".into(),
                }),
            )
        }
        "milestone_ready_for_integration" => {
            let label = summary_val
                .get("versionLabel")
                .and_then(Value::as_str)
                .unwrap_or("milestone");
            (
                "attention".to_owned(),
                format!(
                    "All required tasks in {label} are verified and ready for isolated integration."
                ),
                None,
                "Run isolated milestone integration and independent final review.".to_owned(),
                Some(RecommendedAction {
                    kind: FollowUpActionKind::NotifyMilestoneReadyForIntegration,
                    target_id: event
                        .milestone_id
                        .clone()
                        .unwrap_or_else(|| event.object_id.clone()),
                    target_revision: event.revision,
                    requires_authorization: false,
                    summary: format!("Mark {label} ready for isolated integration."),
                }),
            )
        }
        "milestone_integration_failed" | "milestone_review_changes_requested" => {
            let reason = summary_val
                .get("failureReason")
                .and_then(Value::as_str)
                .unwrap_or(
                    "Integration conflict, test failure, or final review changes requested.",
                );
            blockers.push(reason.chars().take(240).collect());
            (
                "critical".to_owned(),
                format!(
                    "Milestone integration requires attention: {}",
                    reason.chars().take(200).collect::<String>()
                ),
                Some("Resolve integration conflict or review findings.".to_owned()),
                "Address the failing subtask or conflict path and re-run isolated integration."
                    .to_owned(),
                Some(RecommendedAction {
                    kind: FollowUpActionKind::RequireHumanAuthorization,
                    target_id: event.object_id.clone(),
                    target_revision: event.revision,
                    requires_authorization: true,
                    summary: "Await conflict/review remediation.".into(),
                }),
            )
        }
        "milestone_integration_passed" => {
            let label = summary_val
                .get("versionLabel")
                .and_then(Value::as_str)
                .unwrap_or("milestone");
            (
                "critical".to_owned(),
                format!(
                    "{label} passed isolated integration tests and independent final review; deliverable is ready to experience."
                ),
                Some(format!(
                    "Experience {label} and record acceptance or feedback."
                )),
                "Verify the deliverable build and record your experience outcome.".to_owned(),
                Some(RecommendedAction {
                    kind: FollowUpActionKind::ReportOnly,
                    target_id: event.object_id.clone(),
                    target_revision: event.revision,
                    requires_authorization: false,
                    summary: format!("Notify user that {label} is ready to experience."),
                }),
            )
        }
        "milestone_accepted" => {
            let label = summary_val
                .get("versionLabel")
                .and_then(Value::as_str)
                .unwrap_or("milestone");
            // Check whether there is a draft successor milestone (e.g. V1.2) — NEVER auto-authorize it!
            let all_milestones = store
                .list_milestones(&event.repo_key)
                .await
                .map_err(safe_store_error)?;
            let draft_next = all_milestones.iter().find(|g| {
                g.milestone.predecessor_milestone_id.as_deref() == event.milestone_id.as_deref()
                    && g.milestone.authorized_revision.is_none()
                    && !g.milestone.cancelled
                    && !g.milestone.frozen
            });
            if let Some(next_ms) = draft_next {
                (
                    "attention".to_owned(),
                    format!(
                        "{label} is accepted. Draft successor {} is waiting for your explicit authorization (zero work started).",
                        next_ms.milestone.version_label
                    ),
                    Some(format!(
                        "Review and explicitly authorize {} before execution can begin.",
                        next_ms.milestone.version_label
                    )),
                    format!(
                        "Review draft {} and click Authorize if you want to start the next version.",
                        next_ms.milestone.version_label
                    ),
                    Some(RecommendedAction {
                        kind: FollowUpActionKind::RequireHumanAuthorization,
                        target_id: next_ms.milestone.id.clone(),
                        target_revision: next_ms.milestone.graph_revision,
                        requires_authorization: true,
                        summary: format!(
                            "Explicit human authorization required for {}.",
                            next_ms.milestone.version_label
                        ),
                    }),
                )
            } else {
                (
                    "routine".to_owned(),
                    format!("{label} has been accepted."),
                    None,
                    "Draft a follow-up milestone version or close the topic when ready.".to_owned(),
                    None,
                )
            }
        }
        "product_feedback" | "milestone_experience_changes_requested" => {
            let note = summary_val
                .get("note")
                .and_then(Value::as_str)
                .unwrap_or("User recorded product experience feedback.");
            let aspect = summary_val
                .get("aspect")
                .and_then(Value::as_str)
                .unwrap_or("experience");
            let preserve = summary_val
                .get("preserveBehavior")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let conclusion = if preserve {
                format!(
                    "Recorded feedback ({aspect}) while preserving original behavior/diff: {}",
                    note.chars().take(200).collect::<String>()
                )
            } else {
                format!(
                    "Recorded product feedback ({aspect}): {}",
                    note.chars().take(200).collect::<String>()
                )
            };
            (
                "attention".to_owned(),
                conclusion,
                Some("Confirm whether to fold this feedback into the next authorized iteration.".to_owned()),
                "Review the proposed follow-up adjustment; unauthorized future versions will not start automatically."
                    .to_owned(),
                Some(RecommendedAction {
                    kind: FollowUpActionKind::RecordFeedbackTriage,
                    target_id: event.object_id.clone(),
                    target_revision: event.revision,
                    requires_authorization: false,
                    summary: "Record feedback triage in original topic without auto-executing unapproved scope."
                        .into(),
                }),
            )
        }
        "step_interrupted" => {
            let step_id = summary_val
                .get("stepId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty());
            blockers.push(
                "Execution step was interrupted before completion (lease expired or process exited)."
                    .into(),
            );
            let conclusion = match step_id {
                Some(step) => format!(
                    "Execution step '{step}' was interrupted before completion and needs recovery."
                ),
                None => "Execution step was interrupted before completion and needs recovery."
                    .to_owned(),
            };
            (
                "critical".to_owned(),
                conclusion,
                Some("Verify checkout state and recover or retry the interrupted step.".to_owned()),
                "Inspect the workspace state and use pipeline recovery to release or retry the interrupted step."
                    .to_owned(),
                Some(RecommendedAction {
                    kind: FollowUpActionKind::RequireHumanAuthorization,
                    target_id: event.object_id.clone(),
                    target_revision: event.revision,
                    requires_authorization: true,
                    summary: "Await explicit step recovery after interruption.".into(),
                }),
            )
        }
        "step_cancelled" => {
            let step_id = summary_val
                .get("stepId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty());
            let conclusion = match step_id {
                Some(step) => format!("Execution step '{step}' was cancelled before completion."),
                None => "Execution step was cancelled before completion.".to_owned(),
            };
            (
                "attention".to_owned(),
                conclusion,
                None,
                "Retry the cancelled step or adjust the plan if this work is still needed."
                    .to_owned(),
                None,
            )
        }
        "milestone_paused" | "task_paused" => (
            "attention".to_owned(),
            "Execution paused; background follow-up is waiting until execution resumes.".to_owned(),
            None,
            "Resume execution when you are ready for follow-up to continue.".to_owned(),
            None,
        ),
        "policy_changed" | "sharing_policy_changed" | "decision_revoked" => {
            let label = match event.trigger_kind.as_str() {
                "policy_changed" => "Project automation policy updated",
                "sharing_policy_changed" => "Project engine sharing policy updated",
                _ => "A project decision was revoked",
            };
            (
                "critical".to_owned(),
                format!(
                    "{label}; active background assessments were cancelled and re-verification is required."
                ),
                Some("Confirm affected tasks align with updated policy or decisions.".to_owned()),
                "Review active tasks against the updated policy or revoked decision before continuing."
                    .to_owned(),
                None,
            )
        }
        "task_frozen"
        | "task_cancelled"
        | "milestone_frozen"
        | "milestone_cancelled"
        | "lead_cancelled" => {
            let label = match event.trigger_kind.as_str() {
                "task_frozen" => "Task frozen",
                "task_cancelled" => "Task cancelled",
                "milestone_frozen" => "Milestone frozen",
                "milestone_cancelled" => "Milestone cancelled",
                _ => "Lead request cancelled",
            };
            (
                "attention".to_owned(),
                format!("{label}; background follow-up stopped for this scope."),
                None,
                "No further automatic follow-up will run for this frozen or cancelled scope."
                    .to_owned(),
                None,
            )
        }
        _ => {
            let custom_progress = summary_val
                .get("summary")
                .or_else(|| summary_val.get("progress"))
                .or_else(|| summary_val.get("message"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(180).collect::<String>())
                .or_else(|| {
                    let step = summary_val.get("step").and_then(Value::as_i64)?;
                    let total = summary_val.get("total").and_then(Value::as_i64)?;
                    Some(format!("Progress step {step}/{total}"))
                });
            let human_label = match event.trigger_kind.as_str() {
                "step_submitted" => "Pipeline plan submitted",
                "step_claimed" => "Step claimed by worker",
                "step_started" => "Step started",
                "step_completed" => "Step completed",
                "milestone_draft_saved" => "Milestone draft saved",
                "milestone_artifact_verified" => "Milestone subtask artifact verified",
                "milestone_authorized" => "Milestone authorized",
                "milestone_resumed" | "task_resumed" => "Execution resumed",
                "lead_authorized" => "Lead request authorized",
                "milestone_experience_updated" => "Milestone experience status updated",
                "decision_saved" | "decision_confirmed" | "decision_approved" => {
                    "Project decision recorded"
                }
                _ => "Progress updated",
            };
            let base_text = if let Some(ref progress) = custom_progress {
                if completed_summary.is_empty() {
                    completed_summary.clone_from(progress);
                }
                progress.clone()
            } else if let Some(step_id) = summary_val
                .get("stepId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let text = format!("{human_label} ({step_id})");
                if completed_summary.is_empty() {
                    completed_summary.clone_from(&text);
                }
                text
            } else {
                human_label.to_owned()
            };
            let coalesced = if event.coalesced_count > 1 {
                format!(" ({} updates coalesced)", event.coalesced_count)
            } else {
                String::new()
            };
            (
                "routine".to_owned(),
                format!("{base_text}{coalesced}."),
                None,
                "Continue monitoring until verification or a milestone gate is reached.".to_owned(),
                None,
            )
        }
    };

    Ok(AssessmentOutput {
        severity,
        conclusion,
        completed_summary,
        pending_verification,
        blockers,
        decision_needed,
        next_step,
        recommended_action,
        used_model: false,
        engine: None,
        model: None,
        duration_ms: 0,
        tokens_used: None,
        token_source: "none".to_owned(),
    })
}

/// Prepared real dispatch descriptor to be committed atomically with assessment & outbox ack.
struct PreparedDispatch {
    dispatch_key: String,
    dispatch_kind: &'static str,
    action_kind: String,
    target_id: String,
    action_applied: bool,
    result_json: String,
    permission_result: String,
    require_authorized_auto_mode: bool,
    require_milestone_authorized: bool,
}

#[allow(clippy::too_many_lines)]
async fn prepare_verifiable_dispatch(
    store: &LocalSnapshotStore,
    event: &LeadOutboxEvent,
    expected: &ExpectedAuthorityState<'_>,
    output: &AssessmentOutput,
) -> Result<(String, Option<PreparedDispatch>), String> {
    if let Some(ref action) = output.recommended_action {
        let action_kind_str = serde_json::to_value(&action.kind)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_else(|| "report_only".to_owned());
        let dispatch_key = compute_action_idempotency_key(
            &event.repo_key,
            &event.dedup_key,
            &action_kind_str,
            &action.target_id,
            action.target_revision,
        );
        let verdict = verify_authority_checkpoint(
            store,
            event,
            AuthorityCheckpoint::BeforeActionApply,
            Some(expected),
            Some(action),
        )
        .await?;

        let prepared = match verdict {
            AuthorityVerdict::AdvisoryOnly => {
                METRICS.actions_blocked.fetch_add(1, Ordering::Relaxed);
                let result_json = json!({
                    "kind": action_kind_str,
                    "mode": "advisory_only",
                    "targetId": action.target_id,
                    "targetRevision": action.target_revision,
                    "summary": action.summary,
                    "evidenceDigest": event.evidence_digest,
                })
                .to_string();
                PreparedDispatch {
                    dispatch_key,
                    dispatch_kind: "advisory_suggestion",
                    action_kind: action_kind_str,
                    target_id: action.target_id.clone(),
                    action_applied: false,
                    result_json,
                    permission_result: "advisory_only_recorded".to_owned(),
                    require_authorized_auto_mode: false,
                    require_milestone_authorized: false,
                }
            }
            AuthorityVerdict::PreemptedByForeground => {
                METRICS
                    .preempted_by_foreground
                    .fetch_add(1, Ordering::Relaxed);
                return Ok(("preempted_by_foreground".to_owned(), None));
            }
            AuthorityVerdict::StaleOrRevoked { code, .. } => {
                METRICS.actions_blocked.fetch_add(1, Ordering::Relaxed);
                let result_json = json!({
                    "kind": action_kind_str,
                    "blockedCode": code,
                    "targetId": action.target_id,
                    "targetRevision": action.target_revision,
                    "summary": action.summary,
                })
                .to_string();
                PreparedDispatch {
                    dispatch_key,
                    dispatch_kind: "authorization_required_alert",
                    action_kind: action_kind_str,
                    target_id: action.target_id.clone(),
                    action_applied: false,
                    result_json,
                    permission_result: format!("blocked::{code}"),
                    require_authorized_auto_mode: false,
                    require_milestone_authorized: false,
                }
            }
            AuthorityVerdict::Allowed { .. } => {
                let can_apply = matches!(
                    action.kind,
                    FollowUpActionKind::ReportOnly
                        | FollowUpActionKind::NotifyMilestoneReadyForIntegration
                        | FollowUpActionKind::RecordFeedbackTriage
                );
                let require_ms = matches!(
                    action.kind,
                    FollowUpActionKind::NotifyMilestoneReadyForIntegration
                ) && event.milestone_id.is_some();
                if can_apply {
                    let result_json = json!({
                        "kind": action_kind_str,
                        "targetId": action.target_id,
                        "targetRevision": action.target_revision,
                        "summary": action.summary,
                        "evidenceDigest": event.evidence_digest,
                    })
                    .to_string();
                    PreparedDispatch {
                        dispatch_key,
                        dispatch_kind: "authorized_action_notice",
                        action_kind: action_kind_str.clone(),
                        target_id: action.target_id.clone(),
                        action_applied: true,
                        result_json,
                        permission_result: format!("applied::{action_kind_str}"),
                        require_authorized_auto_mode: true,
                        require_milestone_authorized: require_ms,
                    }
                } else {
                    METRICS.actions_blocked.fetch_add(1, Ordering::Relaxed);
                    let result_json = json!({
                        "kind": action_kind_str,
                        "reason": "explicit_human_authorization_required",
                        "targetId": action.target_id,
                    })
                    .to_string();
                    PreparedDispatch {
                        dispatch_key,
                        dispatch_kind: "authorization_required_alert",
                        action_kind: action_kind_str.clone(),
                        target_id: action.target_id.clone(),
                        action_applied: false,
                        result_json,
                        permission_result: format!("blocked::{action_kind_str}"),
                        require_authorized_auto_mode: false,
                        require_milestone_authorized: false,
                    }
                }
            }
        };
        let perm = prepared.permission_result.clone();
        return Ok((perm, Some(prepared)));
    }

    // Critical/attention events without a recommended action (e.g. policy_changed, decision_revoked,
    // task_frozen) still persist one verifiable governance notice card in the topic!
    if matches!(output.severity.as_str(), "critical" | "attention") {
        let dispatch_key = compute_action_idempotency_key(
            &event.repo_key,
            &event.dedup_key,
            "governance_alert",
            &event.object_id,
            event.revision,
        );
        let result_json = json!({
            "kind": "governance_alert",
            "triggerKind": event.trigger_kind,
            "targetId": event.object_id,
            "evidenceDigest": event.evidence_digest,
        })
        .to_string();
        return Ok((
            "not_applicable".to_owned(),
            Some(PreparedDispatch {
                dispatch_key,
                dispatch_kind: "governance_alert",
                action_kind: "governance_alert".to_owned(),
                target_id: event.object_id.clone(),
                action_applied: false,
                result_json,
                permission_result: "not_applicable".to_owned(),
                require_authorized_auto_mode: false,
                require_milestone_authorized: false,
            }),
        ));
    }

    // Routine progress updates produce zero spam dispatches.
    Ok(("not_applicable".to_owned(), None))
}

#[allow(clippy::too_many_arguments)]
async fn commit_atomic_outcome(
    app: Option<&AppHandle>,
    store: &LocalSnapshotStore,
    event: &LeadOutboxEvent,
    assessment_id: &str,
    lease_token: &str,
    expected: &ExpectedAuthorityState<'_>,
    assessment_status: &str,
    outbox_final_status: &str,
    output: &AssessmentOutput,
    permission_result: &str,
    failure_reason: Option<&str>,
    attempted_model: bool,
    prepared: Option<&PreparedDispatch>,
    now_ms: i64,
) -> Result<Option<LeadAssessmentRecord>, String> {
    let blockers_json = serde_json::to_string(&output.blockers).unwrap_or_else(|_| "[]".to_owned());
    let recommended_action_json = output
        .recommended_action
        .as_ref()
        .and_then(|act| serde_json::to_string(act).ok());
    let dispatch = prepared.map(|d| NewLeadTopicDispatch {
        dispatch_key: &d.dispatch_key,
        dispatch_kind: d.dispatch_kind,
        action_kind: &d.action_kind,
        target_id: &d.target_id,
        action_applied: d.action_applied,
        result_json: &d.result_json,
    });
    let outcome = store
        .commit_lead_follow_up_outcome(&CommitLeadFollowUpInput {
            assessment_id,
            repo_key: &event.repo_key,
            event_sequence: event.sequence,
            expected_lease_token: lease_token,
            expected_policy_revision: expected.policy_revision,
            expected_plan_id: expected.plan_id,
            expected_plan_version: expected.plan_version,
            expected_milestone_graph_revision: expected.milestone_graph_revision,
            expected_approved_engine: expected.approved_engine,
            expected_approved_model: expected.approved_model,
            require_model_assessment_enabled: expected.require_model_enabled,
            require_authorized_auto_mode: prepared.is_some_and(|d| d.require_authorized_auto_mode),
            require_milestone_authorized: prepared.is_some_and(|d| d.require_milestone_authorized),
            require_target_exists: expected.require_target_exists
                || prepared.is_some_and(|d| d.action_applied),
            is_revocation_notice: is_revocation_notice_trigger(&event.trigger_kind),
            task_id: event.task_id.as_deref(),
            milestone_id: event.milestone_id.as_deref(),
            topic: event.topic.as_deref(),
            root_requirement_id: event.root_requirement_id.as_deref(),
            trigger_kind: &event.trigger_kind,
            evidence_digest: &event.evidence_digest,
            assessment_status,
            outbox_final_status,
            severity: &output.severity,
            conclusion: &output.conclusion,
            completed_summary: &output.completed_summary,
            pending_verification: &output.pending_verification,
            blockers_json: &blockers_json,
            decision_needed: output.decision_needed.as_deref(),
            next_step: &output.next_step,
            recommended_action_json: recommended_action_json.as_deref(),
            permission_result,
            failure_reason,
            attempted_model,
            engine: output.engine.as_deref(),
            model: output.model.as_deref(),
            duration_ms: output.duration_ms,
            tokens_used: output.tokens_used,
            token_source: &output.token_source,
            dispatch,
            now_ms,
        })
        .await
        .map_err(safe_store_error)?;

    match outcome {
        CommitLeadFollowUpOutcome::Committed {
            assessment,
            dispatched_new,
            ..
        } => {
            if dispatched_new {
                METRICS.real_dispatches.fetch_add(1, Ordering::Relaxed);
                if prepared.is_some_and(|d| d.action_applied) {
                    METRICS.actions_applied.fetch_add(1, Ordering::Relaxed);
                }
            }
            if let Some(app_handle) = app {
                emit_change(app_handle, &event.repo_key);
            }
            Ok(Some(*assessment))
        }
        CommitLeadFollowUpOutcome::LostLeaseOrAuthority { .. } => {
            METRICS.stale_discarded.fetch_add(1, Ordering::Relaxed);
            Ok(None)
        }
    }
}

/// Processes a single claimed outbox event end-to-end through all 4 checkpoints,
/// single-rework-ownership skip, optional explicitly-approved read-only model synthesis,
/// and single-transaction atomic CAS commit of verifiable dispatches + outbox ack.
///
/// Exposed `pub(crate)` so both the live native consumer loop and deterministic
/// tests exercise the exact same production code path.
#[allow(clippy::too_many_lines)]
pub(crate) async fn process_claimed_outbox_event(
    app: Option<&AppHandle>,
    store: &LocalSnapshotStore,
    event: &LeadOutboxEvent,
    runner: &dyn AssessmentModelRunner,
) -> Result<Option<LeadAssessmentRecord>, String> {
    let now_ms = Utc::now().timestamp_millis();
    let Some(lease_token) = event.lease_token.as_deref() else {
        return Ok(None);
    };
    let lease_owner = event
        .lease_owner
        .as_deref()
        .unwrap_or(CONSUMER_OWNER.as_str());
    let lease_until_ms = event
        .lease_until_ms
        .unwrap_or_else(|| now_ms.saturating_add(DEFAULT_OUTBOX_LEASE_MS));

    METRICS.events_consumed.fetch_add(1, Ordering::Relaxed);

    // 1. Single rework ownership: if finish_pipeline_run_with_recovery or resume_lead_rework
    // already took over atomically, acknowledge as skipped without double-dispatching or calling any model.
    let disposition = classify_trigger(event);
    if disposition == TriggerDisposition::SkipHandledByRework {
        METRICS.rework_skipped.fetch_add(1, Ordering::Relaxed);
        let _ = store
            .acknowledge_lead_outbox_event(
                event.sequence,
                lease_token,
                "skipped",
                Some("handled_by_rework"),
                now_ms,
            )
            .await;
        return Ok(None);
    }

    // 2. Revocation / freeze / policy-change events immediately cancel any in-flight assessments.
    if disposition == TriggerDisposition::CancelAndProgrammatic {
        let _ =
            cancel_active_assessments_for_repo(app, &event.repo_key, event.milestone_id.as_deref());
    }

    // 3. Checkpoint 1: BeforeSchedule — re-verify consumer pause, foreground demand, policy, and state.
    let (mode, start_policy_revision) = match verify_authority_checkpoint(
        store,
        event,
        AuthorityCheckpoint::BeforeSchedule,
        None,
        None,
    )
    .await?
    {
        AuthorityVerdict::Allowed {
            mode,
            policy_revision,
        } => (mode, policy_revision),
        AuthorityVerdict::PreemptedByForeground => {
            METRICS
                .preempted_by_foreground
                .fetch_add(1, Ordering::Relaxed);
            let _ = store
                .release_lead_outbox_event_with_backoff(
                    event.sequence,
                    lease_token,
                    Some("preempted_by_foreground"),
                    SEAT_BUSY_BACKOFF_MS,
                    now_ms,
                )
                .await;
            return Ok(None);
        }
        AuthorityVerdict::StaleOrRevoked { code, reason } => {
            METRICS.stale_discarded.fetch_add(1, Ordering::Relaxed);
            if code != "consumer_paused" {
                let _ = store
                    .acknowledge_lead_outbox_event(
                        event.sequence,
                        lease_token,
                        "superseded",
                        Some(&format!("{code}::{reason}")),
                        now_ms,
                    )
                    .await;
            }
            return Ok(None);
        }
        AuthorityVerdict::AdvisoryOnly => (LeadFollowUpMode::AdvisoryOnly, 0),
    };

    // Pure programmatic baseline (always 0 model calls).
    let mut output = evaluate_programmatic_assessment(store, event).await?;

    // Capture authoritative milestone graph_revision & plan binding at Checkpoint 1 so any
    // pre-consumption or mid-flight edit, re-authorization, deletion, or newer plan version
    // invalidates stale work and binds the exact same revision into the commit transaction.
    let start_milestone_graph_revision: Option<i64> = if let Some(ref mid) = event.milestone_id {
        if is_milestone_graph_revision_event(event) {
            Some(event.revision)
        } else {
            store
                .get_milestone_graph(&event.repo_key, mid)
                .await
                .map_err(safe_store_error)?
                .map(|g| g.milestone.graph_revision)
        }
    } else {
        None
    };
    let start_plan_exists: bool = if let Some(ref tid) = event.task_id {
        store
            .latest_pipeline_plan_for_task(&event.repo_key, tid)
            .await
            .map_err(safe_store_error)?
            .is_some()
    } else {
        false
    };

    // Check explicit model authorization, locked engine/model, AND valid root_requirement_id:
    // NEVER attempt model synthesis in default `advisory_only` mode, without explicit user opt-in +
    // locked read-only engine, or when the event lacks a root requirement!
    let consumer = store
        .get_lead_consumer_state(&event.repo_key)
        .await
        .map_err(safe_store_error)?;
    let approved_engine = consumer
        .approved_engine
        .as_deref()
        .filter(|eng| parse_approved_read_only_tool(eng).is_some())
        .map(str::to_owned);
    let approved_model = consumer
        .approved_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let has_root_requirement = event
        .root_requirement_id
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    let wants_model = matches!(
        disposition,
        TriggerDisposition::Assess {
            needs_model_synthesis: true
        }
    ) && mode == LeadFollowUpMode::AuthorizedAuto
        && consumer.model_assessment_enabled
        && approved_engine.is_some()
        && approved_model.is_some()
        && has_root_requirement;

    let base_expected = ExpectedAuthorityState {
        policy_revision: start_policy_revision,
        plan_id: event.plan_id.as_deref(),
        plan_version: event.plan_version,
        milestone_graph_revision: start_milestone_graph_revision,
        approved_engine: approved_engine.as_deref(),
        approved_model: approved_model.as_deref(),
        require_model_enabled: wants_model,
        require_target_exists: event.object_type == "milestone"
            || start_milestone_graph_revision.is_some()
            || start_plan_exists,
    };

    if disposition == TriggerDisposition::ProgrammaticOnly {
        METRICS.routine_programmatic.fetch_add(1, Ordering::Relaxed);
    } else {
        METRICS.important_processed.fetch_add(1, Ordering::Relaxed);
    }

    let assessment_id = format!("asm-{}", Uuid::new_v4().simple());
    let begin = store
        .begin_lead_assessment(&BeginLeadAssessmentInput {
            id: &assessment_id,
            repo_key: &event.repo_key,
            event_sequence: event.sequence,
            event_id: &event.event_id,
            dedup_key: &event.dedup_key,
            root_requirement_id: event.root_requirement_id.as_deref(),
            milestone_id: event.milestone_id.as_deref(),
            topic: event.topic.as_deref(),
            task_id: event.task_id.as_deref(),
            plan_id: event.plan_id.as_deref(),
            plan_version: event.plan_version,
            trigger_kind: &event.trigger_kind,
            mode,
            used_model: wants_model,
            engine: approved_engine.as_deref(),
            model: approved_model.as_deref(),
            policy_revision_at_start: start_policy_revision,
            lease_owner,
            lease_token,
            lease_until_ms,
            now_ms,
        })
        .await
        .map_err(safe_store_error)?;

    match begin {
        BeginAssessmentOutcome::LeaseLost => {
            METRICS.stale_discarded.fetch_add(1, Ordering::Relaxed);
            Ok(None)
        }
        BeginAssessmentOutcome::AlreadySucceeded => {
            let _ = store
                .acknowledge_lead_outbox_event(
                    event.sequence,
                    lease_token,
                    "skipped",
                    Some("already_succeeded"),
                    now_ms,
                )
                .await;
            Ok(None)
        }
        BeginAssessmentOutcome::MilestoneBusy => {
            let _ = store
                .release_lead_outbox_event_with_backoff(
                    event.sequence,
                    lease_token,
                    Some("milestone_assessment_busy"),
                    MILESTONE_BUSY_BACKOFF_MS,
                    now_ms,
                )
                .await;
            Ok(None)
        }
        BeginAssessmentOutcome::RetryLimitReached => {
            let _ = store
                .acknowledge_lead_outbox_event(
                    event.sequence,
                    lease_token,
                    "failed",
                    Some("assessment_retry_limit_reached"),
                    now_ms,
                )
                .await;
            Ok(None)
        }
        BeginAssessmentOutcome::MissingRootRequirement => {
            // Fail-closed: events without a bound root_requirement_id can never spend model budget.
            let _ = store
                .acknowledge_lead_outbox_event(
                    event.sequence,
                    lease_token,
                    "superseded",
                    Some("missing_root_requirement_for_model"),
                    now_ms,
                )
                .await;
            Ok(None)
        }
        BeginAssessmentOutcome::BudgetExhausted => {
            // Root requirement model budget exhausted: NEVER fabricate a fake model success and NEVER
            // loop/retry! Record an explicit budget_exhausted alert with 0 model attempts.
            output.used_model = false;
            "critical".clone_into(&mut output.severity);
            output
                .blockers
                .push("Root requirement background assessment budget exhausted.".into());
            output.decision_needed =
                Some("Authorize additional requirement budget to resume model assessments.".into());
            let fallback_id = format!("asm-budget-{}", Uuid::new_v4().simple());
            let fallback_begin = store
                .begin_lead_assessment(&BeginLeadAssessmentInput {
                    id: &fallback_id,
                    repo_key: &event.repo_key,
                    event_sequence: event.sequence,
                    event_id: &event.event_id,
                    dedup_key: &event.dedup_key,
                    root_requirement_id: event.root_requirement_id.as_deref(),
                    milestone_id: event.milestone_id.as_deref(),
                    topic: event.topic.as_deref(),
                    task_id: event.task_id.as_deref(),
                    plan_id: event.plan_id.as_deref(),
                    plan_version: event.plan_version,
                    trigger_kind: &event.trigger_kind,
                    mode,
                    used_model: false,
                    engine: None,
                    model: None,
                    policy_revision_at_start: start_policy_revision,
                    lease_owner,
                    lease_token,
                    lease_until_ms,
                    now_ms,
                })
                .await
                .map_err(safe_store_error)?;
            if !matches!(fallback_begin, BeginAssessmentOutcome::Started { .. }) {
                return Ok(None);
            }
            let dispatch_key = compute_action_idempotency_key(
                &event.repo_key,
                &event.dedup_key,
                "budget_exhausted_alert",
                &event.object_id,
                event.revision,
            );
            let prepared = PreparedDispatch {
                dispatch_key,
                dispatch_kind: "budget_exhausted_alert",
                action_kind: "budget_exhausted_alert".to_owned(),
                target_id: event.object_id.clone(),
                action_applied: false,
                result_json: json!({
                    "kind": "budget_exhausted_alert",
                    "rootRequirementId": event.root_requirement_id,
                })
                .to_string(),
                permission_result: "budget_exhausted".to_owned(),
                require_authorized_auto_mode: false,
                require_milestone_authorized: false,
            };
            let mut budget_expected = base_expected.clone();
            budget_expected.require_model_enabled = false;
            commit_atomic_outcome(
                app,
                store,
                event,
                &fallback_id,
                lease_token,
                &budget_expected,
                "failed",
                "failed",
                &output,
                "budget_exhausted",
                Some("root_requirement_assessment_budget_exhausted"),
                false,
                Some(&prepared),
                Utc::now().timestamp_millis(),
            )
            .await
        }
        BeginAssessmentOutcome::Started { retry_count } => {
            let cancel = CancellationToken::new();
            let _active_guard = {
                if let Ok(mut map) = ACTIVE_ASSESSMENTS.lock() {
                    map.entry(event.repo_key.clone())
                        .or_default()
                        .push(ActiveAssessmentHandle {
                            id: assessment_id.clone(),
                            milestone_id: event.milestone_id.clone(),
                            cancel: cancel.clone(),
                            cli_request_id: None,
                        });
                }
                ActiveAssessmentGuard {
                    repo_key: event.repo_key.clone(),
                    id: assessment_id.clone(),
                }
            };

            let mut attempted_model = false;

            if wants_model && let Some(ref eng) = approved_engine {
                // Checkpoint 2: BeforeModelSend
                match verify_authority_checkpoint(
                    store,
                    event,
                    AuthorityCheckpoint::BeforeModelSend,
                    Some(&base_expected),
                    None,
                )
                .await?
                {
                    AuthorityVerdict::Allowed { .. } if !cancel.is_cancelled() => {
                        let synth_ctx = ModelSynthesisContext {
                            event,
                            baseline: &output,
                            assessment_id: &assessment_id,
                            lease_token,
                            approved_engine: eng,
                            approved_model: approved_model.as_deref(),
                            start_policy_revision,
                            cancel: cancel.clone(),
                        };
                        match runner.synthesize(store, &synth_ctx).await? {
                            ModelAttemptOutcome::NotEligible(reason) => {
                                output.used_model = false;
                                if matches!(
                                    reason,
                                    "consumer_control_changed_before_launch"
                                        | "policy_changed_before_launch"
                                        | "sharing_revoked_before_launch"
                                ) {
                                    METRICS.stale_discarded.fetch_add(1, Ordering::Relaxed);
                                    let finish_ms = Utc::now().timestamp_millis();
                                    return commit_atomic_outcome(
                                        app,
                                        store,
                                        event,
                                        &assessment_id,
                                        lease_token,
                                        &base_expected,
                                        "superseded",
                                        "superseded",
                                        &output,
                                        reason,
                                        Some(reason),
                                        false,
                                        None,
                                        finish_ms,
                                    )
                                    .await;
                                }
                            }
                            ModelAttemptOutcome::SeatBusyOrPreempted(reason) => {
                                if reason.contains("preempted") {
                                    METRICS
                                        .preempted_by_foreground
                                        .fetch_add(1, Ordering::Relaxed);
                                }
                                let finish_ms = Utc::now().timestamp_millis();
                                store
                                    .record_failed_or_cancelled_assessment_attempt(
                                        &assessment_id,
                                        &event.repo_key,
                                        event.sequence,
                                        lease_token,
                                        event.root_requirement_id.as_deref(),
                                        "cancelled",
                                        reason,
                                        false,
                                        None,
                                        None,
                                        0,
                                        Some(SEAT_BUSY_BACKOFF_MS),
                                        finish_ms,
                                    )
                                    .await
                                    .map_err(safe_store_error)?;
                                return Ok(None);
                            }
                            ModelAttemptOutcome::QaIsolatedBlocked {
                                engine,
                                model,
                                duration_ms,
                            } => {
                                let finish_ms = Utc::now().timestamp_millis();
                                store
                                    .record_failed_or_cancelled_assessment_attempt(
                                        &assessment_id,
                                        &event.repo_key,
                                        event.sequence,
                                        lease_token,
                                        event.root_requirement_id.as_deref(),
                                        "failed",
                                        "qa_cli_isolated",
                                        true,
                                        Some(&engine),
                                        model.as_deref(),
                                        duration_ms,
                                        None,
                                        finish_ms,
                                    )
                                    .await
                                    .map_err(safe_store_error)?;
                                return Ok(None);
                            }
                            ModelAttemptOutcome::Completed(model_resp) => {
                                attempted_model = true;
                                METRICS.model_calls.fetch_add(1, Ordering::Relaxed);
                                output.used_model = true;
                                output.engine = Some(model_resp.engine);
                                output.model = model_resp.model;
                                output.conclusion = model_resp.conclusion;
                                if let Some(ns) = model_resp.next_step {
                                    output.next_step = ns;
                                }
                                if model_resp.decision_needed.is_some() {
                                    output.decision_needed = model_resp.decision_needed;
                                }
                                output.duration_ms = model_resp.duration_ms;
                                output.tokens_used = model_resp.tokens_used;
                                output.token_source = model_resp.token_source;
                            }
                            ModelAttemptOutcome::EmptyReply {
                                engine,
                                model,
                                duration_ms,
                            } => {
                                // Empty model response STILL bills the model attempt in the ledger!
                                attempted_model = true;
                                output.used_model = true;
                                output.engine = Some(engine);
                                output.model = model;
                                output.duration_ms = duration_ms;
                                output.tokens_used = None;
                                "unknown".clone_into(&mut output.token_source);
                            }
                            ModelAttemptOutcome::FailedOrCancelled {
                                engine,
                                model,
                                duration_ms,
                                cancelled,
                                preempted,
                                error,
                            } => {
                                if preempted {
                                    METRICS
                                        .preempted_by_foreground
                                        .fetch_add(1, Ordering::Relaxed);
                                }
                                let finish_ms = Utc::now().timestamp_millis();
                                let status = if cancelled { "cancelled" } else { "failed" };
                                let backoff = if preempted {
                                    Some(SEAT_BUSY_BACKOFF_MS)
                                } else if !cancelled && retry_count < MAX_ASSESSMENT_FAILURE_RETRIES
                                {
                                    Some(FAILURE_RETRY_BACKOFF_MS)
                                } else {
                                    None
                                };
                                store
                                    .record_failed_or_cancelled_assessment_attempt(
                                        &assessment_id,
                                        &event.repo_key,
                                        event.sequence,
                                        lease_token,
                                        event.root_requirement_id.as_deref(),
                                        status,
                                        &error,
                                        true,
                                        Some(&engine),
                                        model.as_deref(),
                                        duration_ms,
                                        backoff,
                                        finish_ms,
                                    )
                                    .await
                                    .map_err(safe_store_error)?;
                                if let Some(app_handle) = app {
                                    emit_change(app_handle, &event.repo_key);
                                }
                                return Ok(None);
                            }
                        }
                    }
                    AuthorityVerdict::PreemptedByForeground => {
                        METRICS
                            .preempted_by_foreground
                            .fetch_add(1, Ordering::Relaxed);
                        let finish_ms = Utc::now().timestamp_millis();
                        store
                            .record_failed_or_cancelled_assessment_attempt(
                                &assessment_id,
                                &event.repo_key,
                                event.sequence,
                                lease_token,
                                event.root_requirement_id.as_deref(),
                                "cancelled",
                                "preempted_by_foreground",
                                false,
                                None,
                                None,
                                0,
                                Some(SEAT_BUSY_BACKOFF_MS),
                                finish_ms,
                            )
                            .await
                            .map_err(safe_store_error)?;
                        return Ok(None);
                    }
                    _ => {
                        METRICS.stale_discarded.fetch_add(1, Ordering::Relaxed);
                        let finish_ms = Utc::now().timestamp_millis();
                        return commit_atomic_outcome(
                            app,
                            store,
                            event,
                            &assessment_id,
                            lease_token,
                            &base_expected,
                            "superseded",
                            "superseded",
                            &output,
                            "revoked_before_send",
                            Some("authority_revoked_before_send"),
                            false,
                            None,
                            finish_ms,
                        )
                        .await;
                    }
                }
            }

            let mut commit_expected = base_expected.clone();
            commit_expected.require_model_enabled = attempted_model;

            // Checkpoint 3: AfterModelResult — discard stale results if cancelled/frozen/revoked/paused/changed in flight!
            if cancel.is_cancelled() {
                METRICS.stale_discarded.fetch_add(1, Ordering::Relaxed);
                let finish_ms = Utc::now().timestamp_millis();
                return commit_atomic_outcome(
                    app,
                    store,
                    event,
                    &assessment_id,
                    lease_token,
                    &commit_expected,
                    "superseded",
                    "superseded",
                    &output,
                    "cancelled_in_flight",
                    Some("cancelled_in_flight"),
                    attempted_model,
                    None,
                    finish_ms,
                )
                .await;
            }

            match verify_authority_checkpoint(
                store,
                event,
                AuthorityCheckpoint::AfterModelResult,
                Some(&commit_expected),
                None,
            )
            .await?
            {
                AuthorityVerdict::Allowed { .. } | AuthorityVerdict::AdvisoryOnly => {}
                AuthorityVerdict::PreemptedByForeground => {
                    METRICS
                        .preempted_by_foreground
                        .fetch_add(1, Ordering::Relaxed);
                    let finish_ms = Utc::now().timestamp_millis();
                    store
                        .record_failed_or_cancelled_assessment_attempt(
                            &assessment_id,
                            &event.repo_key,
                            event.sequence,
                            lease_token,
                            event.root_requirement_id.as_deref(),
                            "cancelled",
                            "preempted_by_foreground",
                            attempted_model,
                            output.engine.as_deref(),
                            output.model.as_deref(),
                            output.duration_ms,
                            Some(SEAT_BUSY_BACKOFF_MS),
                            finish_ms,
                        )
                        .await
                        .map_err(safe_store_error)?;
                    return Ok(None);
                }
                AuthorityVerdict::StaleOrRevoked { code, reason } => {
                    METRICS.stale_discarded.fetch_add(1, Ordering::Relaxed);
                    let finish_ms = Utc::now().timestamp_millis();
                    return commit_atomic_outcome(
                        app,
                        store,
                        event,
                        &assessment_id,
                        lease_token,
                        &commit_expected,
                        "superseded",
                        "superseded",
                        &output,
                        code,
                        Some(&reason),
                        attempted_model,
                        None,
                        finish_ms,
                    )
                    .await;
                }
            }

            // Checkpoint 4: BeforeActionApply + single-transaction atomic CAS commit of verifiable dispatch & outbox ack.
            let (permission_result, prepared_dispatch) =
                prepare_verifiable_dispatch(store, event, &commit_expected, &output).await?;
            if permission_result == "preempted_by_foreground" {
                let finish_ms = Utc::now().timestamp_millis();
                store
                    .record_failed_or_cancelled_assessment_attempt(
                        &assessment_id,
                        &event.repo_key,
                        event.sequence,
                        lease_token,
                        event.root_requirement_id.as_deref(),
                        "cancelled",
                        "preempted_by_foreground",
                        attempted_model,
                        output.engine.as_deref(),
                        output.model.as_deref(),
                        output.duration_ms,
                        Some(SEAT_BUSY_BACKOFF_MS),
                        finish_ms,
                    )
                    .await
                    .map_err(safe_store_error)?;
                return Ok(None);
            }

            commit_atomic_outcome(
                app,
                store,
                event,
                &assessment_id,
                lease_token,
                &commit_expected,
                "completed",
                "processed",
                &output,
                &permission_result,
                None,
                attempted_model,
                prepared_dispatch.as_ref(),
                Utc::now().timestamp_millis(),
            )
            .await
        }
    }
}

/// Drains up to `max_events` currently pending outbox events for an optional `repo_filter`
/// using the supplied `AssessmentModelRunner`.
///
/// # Errors
/// Returns an error if `SQLite` operations fail.
pub(crate) async fn drain_outbox_events_core(
    app: Option<&AppHandle>,
    store: &LocalSnapshotStore,
    lease_owner: &str,
    repo_filter: Option<&str>,
    max_events: usize,
    runner: &dyn AssessmentModelRunner,
) -> Result<usize, String> {
    let mut processed = 0_usize;
    while processed < max_events {
        let now_ms = Utc::now().timestamp_millis();
        let Some(event) = store
            .claim_next_lead_outbox_event(lease_owner, DEFAULT_OUTBOX_LEASE_MS, now_ms, repo_filter)
            .await
            .map_err(safe_store_error)?
        else {
            break;
        };
        let _ = process_claimed_outbox_event(app, store, &event, runner).await?;
        processed += 1;
    }
    Ok(processed)
}

/// Starts the Rust-native P4 continuous follow-up consumer inside Tauri desktop setup.
/// Completely independent of UI window liveness; stops cleanly on `pipeline_shutdown` or `factory_reset`.
pub(crate) fn start_consumer(app: AppHandle) {
    let state = app.state::<AgentOrchestratorState>();
    let inner = state.inner.clone();
    let shutdown = state.pipeline_shutdown.clone();
    let ready = state.follow_up_ready.clone();
    let store = app.state::<AppState>().store.clone();
    tauri::async_runtime::spawn(async move {
        let now_ms = Utc::now().timestamp_millis();
        // Reconcile ONLY own or genuinely expired rows — never cancel live assessments owned by another process!
        let _ = store
            .reconcile_interrupted_lead_assessments(now_ms, &CONSUMER_OWNER)
            .await;
        let _ = store.reclaim_expired_lead_outbox_leases(now_ms).await;

        let runner = LiveAssessmentRunner { app: app.clone() };
        let mut idle_clock = tokio::time::interval(IDLE_POLL_INTERVAL);
        idle_clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                () = shutdown.cancelled() => {
                    cancel_all_active_assessments(Some(&app));
                    break;
                }
                _ = idle_clock.tick() => {}
                () = ready.notified() => {}
            }
            let lifecycle = inner.lifecycle.read().await;
            if lifecycle.is_cancelled() {
                cancel_all_active_assessments(Some(&app));
                continue;
            }
            drop(lifecycle);

            // Drain available outbox events in bounded batches; idle tick with 0 events does 0 model calls.
            match drain_outbox_events_core(Some(&app), &store, &CONSUMER_OWNER, None, 16, &runner)
                .await
            {
                Ok(n) if n >= 16 => {
                    ready.notify_one();
                }
                Ok(_) => {}
                Err(err) => eprintln!("[agent-lead-follow-up] {err}"),
            }
        }
    });
}

fn default_alert_kind_persisted() -> String {
    "persisted".to_owned()
}

const fn default_true() -> bool {
    true
}

/// Aggregated topic / milestone card summary displayed in the main Lead conversation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LeadFollowUpTopicSummary {
    pub key: String,
    pub milestone_id: Option<String>,
    pub topic: Option<String>,
    pub root_requirement_id: Option<String>,
    pub latest_assessment_id: String,
    pub trigger_kind: String,
    pub severity: String,
    pub conclusion: String,
    pub completed_summary: String,
    pub pending_verification: String,
    pub blockers: Vec<String>,
    pub decision_needed: Option<String>,
    pub next_step: String,
    pub permission_result: String,
    pub used_model: bool,
    #[serde(default)]
    pub historical: bool,
    #[serde(default)]
    pub resolved_reason: Option<String>,
    #[serde(default)]
    pub version_label: Option<String>,
    #[serde(default)]
    pub evidence_reason_code: Option<String>,
    pub updated_at_ms: i64,
}

/// Non-focus-stealing alert item surfaced in the Lead conversation banner.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LeadFollowUpAlert {
    pub assessment_id: String,
    pub milestone_id: Option<String>,
    pub topic: Option<String>,
    pub trigger_kind: String,
    pub severity: String,
    pub conclusion: String,
    pub decision_needed: Option<String>,
    pub next_step: String,
    #[serde(default = "default_alert_kind_persisted")]
    pub alert_kind: String,
    #[serde(default = "default_true")]
    pub acknowledgeable: bool,
    #[serde(default)]
    pub version_label: Option<String>,
    #[serde(default)]
    pub evidence_reason_code: Option<String>,
    pub updated_at_ms: i64,
}

/// Complete P4 follow-up snapshot embedded inside `ProjectPipeline` (avoiding per-progress queries).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LeadFollowUpSnapshot {
    pub consumer: LeadConsumerState,
    pub pending_outbox_count: i64,
    pub topic_summaries: Vec<LeadFollowUpTopicSummary>,
    pub active_alerts: Vec<LeadFollowUpAlert>,
    pub topic_dispatches: Vec<LeadTopicDispatchRecord>,
    #[serde(default)]
    pub resolved_dispatch_reasons: BTreeMap<String, String>,
    pub recent_assessments: Vec<LeadAssessmentRecord>,
    pub cost_ledgers: Vec<RequirementCostLedger>,
    pub metrics: FollowUpMetricsSnapshot,
}

/// Pre-loaded repository state shared with `get_agent_pipeline` so follow-up snapshot
/// construction never repeats full milestone/plan/run/request queries or observes stale state.
pub(crate) struct FollowUpSnapshotInputs<'a> {
    pub milestones: &'a [MilestoneGraph],
    pub plans: &'a [PipelineBoardPlan],
    pub runs: &'a [PipelineRun],
    pub lead_requests: &'a [LeadRequest],
}

/// Builds the aggregated P4/P5 follow-up snapshot for one repository in a bounded set of local reads
/// (zero N+1 queries) with consistent authoritative resolution across alerts, summaries, and history.
///
/// # Errors
/// Returns a sanitized error string when `SQLite` queries fail.
pub(crate) async fn build_follow_up_snapshot(
    store: &LocalSnapshotStore,
    repo_key: &str,
) -> Result<LeadFollowUpSnapshot, String> {
    let milestones = store
        .list_milestones(repo_key)
        .await
        .map_err(safe_store_error)?;
    let (plans, runs, _) = store
        .pipeline_snapshot(repo_key, 0)
        .await
        .map_err(safe_store_error)?;
    let lead_requests = store
        .lead_requests(repo_key)
        .await
        .map_err(safe_store_error)?;
    build_follow_up_snapshot_with_inputs(
        store,
        repo_key,
        FollowUpSnapshotInputs {
            milestones: &milestones,
            plans: &plans,
            runs: &runs,
            lead_requests: &lead_requests,
        },
    )
    .await
}

/// Builds the follow-up snapshot reusing already-fetched live milestones, plans, runs, and
/// `lead_requests` (e.g. from `get_agent_pipeline`) to avoid duplicate queries and state drift.
///
/// # Errors
/// Returns a sanitized error string when `SQLite` queries fail.
#[allow(clippy::too_many_lines)]
pub(crate) async fn build_follow_up_snapshot_with_inputs(
    store: &LocalSnapshotStore,
    repo_key: &str,
    inputs: FollowUpSnapshotInputs<'_>,
) -> Result<LeadFollowUpSnapshot, String> {
    const MAX_ACTIVE_ALERTS_PER_TOPIC: usize = 6;
    let consumer = store
        .get_lead_consumer_state(repo_key)
        .await
        .map_err(safe_store_error)?;
    let pending_outbox_count = store
        .count_pending_lead_outbox_events(repo_key)
        .await
        .map_err(safe_store_error)?;
    let topic_dispatches = store
        .list_lead_topic_dispatches(repo_key, ASSESSMENT_MAX_RECENT)
        .await
        .map_err(safe_store_error)?;
    let recent_assessments = store
        .list_lead_assessments(repo_key, ASSESSMENT_MAX_RECENT)
        .await
        .map_err(safe_store_error)?;
    let cost_ledgers = store
        .list_requirement_cost_ledgers(repo_key)
        .await
        .map_err(safe_store_error)?;

    let ctx = RepoAuthorityContext::build(
        inputs.milestones,
        &cost_ledgers,
        inputs.plans,
        inputs.runs,
        inputs.lead_requests,
        &recent_assessments,
    );

    // Consistently resolve every persisted dispatch against live authoritative state:
    // - Per-topic capping ensures one busy topic never drops valid alerts for another topic.
    // - Active `milestone_accepted` prompts are reconstructed from live direct draft successor
    //   graph state rather than echoing stale historical prose.
    // - Resolved items remain in `topic_dispatches` for audit/delivery history and are indexed
    //   in `resolved_dispatch_reasons` so UI never renders stale operational next-steps on them.
    let mut active_alerts: Vec<LeadFollowUpAlert> = Vec::new();
    let mut alerts_per_topic: BTreeMap<String, usize> = BTreeMap::new();
    let mut resolved_dispatch_reasons: BTreeMap<String, String> = BTreeMap::new();
    for dispatch in &topic_dispatches {
        let linked_asm = ctx.assessment_by_id.get(dispatch.assessment_id.as_str());
        let item_ref = FollowUpItemRef {
            trigger_kind: &dispatch.trigger_kind,
            acknowledged: dispatch.acknowledged || linked_asm.is_some_and(|a| a.alert_acknowledged),
            milestone_id: dispatch.milestone_id.as_deref(),
            topic: dispatch.topic.as_deref(),
            root_requirement_id: dispatch.root_requirement_id.as_deref(),
            task_id: linked_asm.and_then(|a| a.task_id.as_deref()),
            conclusion: &dispatch.conclusion,
        };
        if let Some(reason) = resolve_follow_up_item_state(&ctx, &item_ref) {
            resolved_dispatch_reasons.insert(dispatch.dispatch_key.clone(), reason.to_owned());
        } else if matches!(dispatch.severity.as_str(), "critical" | "attention") {
            let topic_bucket = dispatch.topic.as_deref().unwrap_or("general").to_owned();
            let count = alerts_per_topic.entry(topic_bucket).or_insert(0);
            if *count < MAX_ACTIVE_ALERTS_PER_TOPIC {
                *count += 1;
                let (conclusion, decision_needed, next_step) = reconstruct_authoritative_prompt(
                    &ctx,
                    &dispatch.trigger_kind,
                    dispatch.milestone_id.as_deref(),
                    dispatch.topic.as_deref(),
                    &dispatch.conclusion,
                    dispatch.decision_needed.as_deref(),
                    &dispatch.next_step,
                );
                let version_label = dispatch
                    .milestone_id
                    .as_deref()
                    .and_then(|id| ctx.milestones_by_id.get(id))
                    .map(|g| g.milestone.version_label.clone());
                active_alerts.push(LeadFollowUpAlert {
                    assessment_id: dispatch.assessment_id.clone(),
                    milestone_id: dispatch.milestone_id.clone(),
                    topic: dispatch.topic.clone(),
                    trigger_kind: dispatch.trigger_kind.clone(),
                    severity: dispatch.severity.clone(),
                    conclusion,
                    decision_needed,
                    next_step,
                    alert_kind: default_alert_kind_persisted(),
                    acknowledgeable: true,
                    version_label,
                    evidence_reason_code: None,
                    updated_at_ms: dispatch.updated_at_ms,
                });
            }
        }
    }

    // Aggregate newest completed assessment per (milestone_id, topic) in the original topic:
    // - Resolved historical prompts (e.g. V1.1 ready/integration/authorize-V1.2 after V1.2 auth
    //   or invalidated evidence) are marked `historical = true` with stale prompts cleared.
    // - Unresolved active failures and unacknowledged user feedback are NEVER hidden by routine
    //   progress or resolved milestone prompts, while preserving latest progress in `completed_summary`.
    let mut grouped: BTreeMap<String, LeadFollowUpTopicSummary> = BTreeMap::new();
    for rec in &recent_assessments {
        if rec.status != "completed" && rec.permission_result != "budget_exhausted" {
            continue;
        }
        let rec_ref = FollowUpItemRef {
            trigger_kind: &rec.trigger_kind,
            acknowledged: rec.alert_acknowledged,
            milestone_id: rec.milestone_id.as_deref(),
            topic: rec.topic.as_deref(),
            root_requirement_id: rec.root_requirement_id.as_deref(),
            task_id: rec.task_id.as_deref(),
            conclusion: &rec.conclusion,
        };
        let rec_resolved = resolve_follow_up_item_state(&ctx, &rec_ref);
        let key = format!(
            "{}::{}",
            rec.milestone_id.as_deref().unwrap_or("project"),
            rec.topic.as_deref().unwrap_or("general")
        );
        grouped
            .entry(key.clone())
            .and_modify(|existing| {
                let rec_is_active_urgent = rec_resolved.is_none()
                    && !rec.alert_acknowledged
                    && ((rec.severity == "critical"
                        && is_active_failure_or_governance_alert(&rec.trigger_kind))
                        || matches!(
                            rec.trigger_kind.as_str(),
                            "product_feedback" | "milestone_experience_changes_requested"
                        ));
                let existing_can_yield = existing.historical
                    || (existing.severity == "routine"
                        && rec.severity == "critical"
                        && is_active_failure_or_governance_alert(&rec.trigger_kind));
                if existing_can_yield && rec_is_active_urgent {
                    if existing.completed_summary.trim().is_empty()
                        && !existing.conclusion.trim().is_empty()
                    {
                        existing.completed_summary.clone_from(&existing.conclusion);
                    }
                    existing.latest_assessment_id.clone_from(&rec.id);
                    existing.trigger_kind.clone_from(&rec.trigger_kind);
                    existing.severity.clone_from(&rec.severity);
                    existing.conclusion.clone_from(&rec.conclusion);
                    existing.decision_needed.clone_from(&rec.decision_needed);
                    existing.next_step.clone_from(&rec.next_step);
                    existing
                        .permission_result
                        .clone_from(&rec.permission_result);
                    existing.blockers =
                        serde_json::from_str(&rec.blockers_json).unwrap_or_default();
                    existing.historical = false;
                    existing.resolved_reason = None;
                } else if existing.completed_summary.trim().is_empty()
                    && rec.severity == "routine"
                    && !rec.completed_summary.trim().is_empty()
                {
                    existing
                        .completed_summary
                        .clone_from(&rec.completed_summary);
                }
            })
            .or_insert_with(|| {
                let (conclusion, decision_needed, next_step) = if rec_resolved.is_some() {
                    (
                        rec.conclusion.clone(),
                        rec.decision_needed.clone(),
                        rec.next_step.clone(),
                    )
                } else {
                    reconstruct_authoritative_prompt(
                        &ctx,
                        &rec.trigger_kind,
                        rec.milestone_id.as_deref(),
                        rec.topic.as_deref(),
                        &rec.conclusion,
                        rec.decision_needed.as_deref(),
                        &rec.next_step,
                    )
                };
                let mut summary = LeadFollowUpTopicSummary {
                    key,
                    milestone_id: rec.milestone_id.clone(),
                    topic: rec.topic.clone(),
                    root_requirement_id: rec.root_requirement_id.clone(),
                    latest_assessment_id: rec.id.clone(),
                    trigger_kind: rec.trigger_kind.clone(),
                    severity: rec.severity.clone(),
                    conclusion,
                    completed_summary: rec.completed_summary.clone(),
                    pending_verification: rec.pending_verification.clone(),
                    blockers: serde_json::from_str(&rec.blockers_json).unwrap_or_default(),
                    decision_needed,
                    next_step,
                    permission_result: rec.permission_result.clone(),
                    used_model: rec.used_model,
                    historical: rec_resolved.is_some(),
                    resolved_reason: rec_resolved.map(str::to_owned),
                    version_label: rec
                        .milestone_id
                        .as_deref()
                        .and_then(|id| ctx.milestones_by_id.get(id))
                        .map(|g| g.milestone.version_label.clone()),
                    evidence_reason_code: None,
                    updated_at_ms: rec.updated_at_ms,
                };
                if let Some(reason) = rec_resolved {
                    "routine".clone_into(&mut summary.severity);
                    summary.decision_needed = None;
                    summary.next_step.clear();
                    summary.conclusion = resolved_summary_conclusion(&ctx, &summary, reason);
                }
                summary
            });
    }

    // Surface authoritative re-verification alerts/summaries whenever a live milestone's
    // controlled integration evidence was invalidated/lost on disk (never leaving it as a
    // plain "ready for integration" or stale "accepted" card!).
    for graph in inputs.milestones {
        let Some(integ) = milestone_evidence_lost_integration(graph) else {
            continue;
        };
        let mid = &graph.milestone.id;
        let version = &graph.milestone.version_label;
        let topic = (!graph.milestone.parent_topic.trim().is_empty())
            .then(|| graph.milestone.parent_topic.clone());
        let reason_code = evidence_lost_reason_code(integ);
        let clean_reason = integ
            .failure_reason
            .as_deref()
            .map(|r| {
                r.trim()
                    .strip_prefix("integration_evidence_lost::")
                    .unwrap_or(r.trim())
            })
            .filter(|r| !r.is_empty())
            .unwrap_or("Controlled integration artifacts or test evidence are missing on disk.");
        let assessment_id = format!(
            "live-evidence-invalidated-{mid}-r{}",
            graph.milestone.graph_revision
        );
        let conclusion = format!(
            "{version} controlled integration evidence is invalid ({clean_reason}). Re-verification is required before relying on this version."
        );
        let decision_needed = Some(format!(
            "Re-verify {version} required task artifacts and run isolated integration again."
        ));
        let next_step = format!(
            "Open {version} in Milestone Planner to inspect missing evidence, re-verify tasks, and re-run isolated integration."
        );
        let updated_ms = chrono::DateTime::parse_from_rfc3339(&integ.updated_at).map_or_else(
            |_| Utc::now().timestamp_millis(),
            |dt| dt.timestamp_millis(),
        );
        if !active_alerts
            .iter()
            .any(|a| a.assessment_id == assessment_id)
        {
            active_alerts.push(LeadFollowUpAlert {
                assessment_id: assessment_id.clone(),
                milestone_id: Some(mid.clone()),
                topic: topic.clone(),
                trigger_kind: "milestone_integration_failed".to_owned(),
                severity: "critical".to_owned(),
                conclusion: conclusion.clone(),
                decision_needed: decision_needed.clone(),
                next_step: next_step.clone(),
                alert_kind: "live_evidence_invalidated".to_owned(),
                acknowledgeable: false,
                version_label: Some(version.clone()),
                evidence_reason_code: Some(reason_code.to_owned()),
                updated_at_ms: updated_ms,
            });
        }
        let summary_key = format!("{mid}::{}", topic.as_deref().unwrap_or("general"));
        let completed_summary = format!(
            "{version} ({}/{})",
            graph.summary.required_completed, graph.summary.required_total
        );
        grouped.insert(
            summary_key.clone(),
            LeadFollowUpTopicSummary {
                key: summary_key,
                milestone_id: Some(mid.clone()),
                topic,
                root_requirement_id: None,
                latest_assessment_id: assessment_id,
                trigger_kind: "milestone_integration_failed".to_owned(),
                severity: "critical".to_owned(),
                conclusion,
                completed_summary,
                pending_verification: "Controlled evidence invalidated; re-verification required."
                    .to_owned(),
                blockers: vec![clean_reason.to_owned()],
                decision_needed,
                next_step,
                permission_result: "not_applicable".to_owned(),
                used_model: false,
                historical: false,
                resolved_reason: None,
                version_label: Some(version.clone()),
                evidence_reason_code: Some(reason_code.to_owned()),
                updated_at_ms: updated_ms,
            },
        );
    }

    active_alerts.sort_by_key(|a| {
        (
            u8::from(a.severity != "critical"),
            std::cmp::Reverse(a.updated_at_ms),
        )
    });

    let mut topic_summaries: Vec<LeadFollowUpTopicSummary> = grouped.into_values().collect();
    topic_summaries.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));

    Ok(LeadFollowUpSnapshot {
        consumer,
        pending_outbox_count,
        topic_summaries,
        active_alerts,
        topic_dispatches,
        resolved_dispatch_reasons,
        recent_assessments,
        cost_ledgers,
        metrics: metrics_snapshot(),
    })
}

/// Reconstructs prompt fields authoritatively from live graph state for milestone-acceptance
/// successor prompts so stale historical prose never requests authorizing an already-authorized version.
fn reconstruct_authoritative_prompt(
    ctx: &RepoAuthorityContext<'_>,
    trigger_kind: &str,
    milestone_id: Option<&str>,
    topic: Option<&str>,
    conclusion: &str,
    decision_needed: Option<&str>,
    next_step: &str,
) -> (String, Option<String>, String) {
    if trigger_kind == "milestone_accepted"
        && let MilestoneLookup::Found(g) =
            lookup_milestone_for_item(ctx, milestone_id, topic, conclusion)
        && let Some(next_draft) = find_direct_unauthorized_draft_successor(ctx, g)
    {
        return (
            format!(
                "{} is accepted; {} draft is ready for explicit authorization.",
                g.milestone.version_label, next_draft.milestone.version_label
            ),
            Some(format!(
                "Review and explicitly authorize {} before execution begins.",
                next_draft.milestone.version_label
            )),
            format!(
                "Open Milestone Planner to review and authorize {}.",
                next_draft.milestone.version_label
            ),
        );
    }
    (
        conclusion.to_owned(),
        decision_needed.map(str::to_owned),
        next_step.to_owned(),
    )
}

/// Loads the aggregated P4 Lead follow-up snapshot for a verified project.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn get_agent_lead_follow_up(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
) -> Result<LeadFollowUpSnapshot, String> {
    verify_project(&app, &project_path, &repo_key)?;
    build_follow_up_snapshot(&app_state.store, &repo_key).await
}

#[allow(clippy::too_many_arguments)]
async fn set_lead_follow_up_control_with_window_check(
    window_label: &str,
    store: &LocalSnapshotStore,
    repo_key: &str,
    mode: Option<LeadFollowUpMode>,
    paused: Option<bool>,
    paused_reason: Option<&str>,
    model_assessment_enabled: Option<bool>,
    approved_engine: Option<&str>,
    approved_model: Option<&str>,
) -> Result<LeadConsumerState, String> {
    super::milestones::verify_trusted_main_window_label(window_label)?;

    // Validate explicitly approved read-only engine when provided.
    let engine_ref = match approved_engine {
        Some(raw) if !raw.trim().is_empty() => {
            if parse_approved_read_only_tool(raw).is_none() {
                return Err(format!(
                    "invalid_engine::Engine '{raw}' does not support enforced read-only assessment."
                ));
            }
            Some(Some(raw.trim()))
        }
        Some(_) => Some(None),
        None => None,
    };
    let model_ref = match approved_model {
        Some(raw) if !raw.trim().is_empty() => Some(Some(raw.trim())),
        Some(_) => Some(None),
        None => None,
    };

    let existing = store
        .get_lead_consumer_state(repo_key)
        .await
        .map_err(safe_store_error)?;
    let effective_engine = engine_ref.unwrap_or(existing.approved_engine.as_deref());
    let effective_model = model_ref
        .unwrap_or(existing.approved_model.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if model_assessment_enabled == Some(true) {
        if effective_engine
            .and_then(parse_approved_read_only_tool)
            .is_none()
        {
            return Err(
                "missing_approved_engine::Enabling background model assessments requires an explicitly locked read-only engine (codex or claude_code)."
                    .into(),
            );
        }
        if effective_model.is_none() {
            return Err(
                "missing_approved_model::Enabling background model assessments requires an explicitly locked non-empty model ID."
                    .into(),
            );
        }
    }

    // Clearing either engine or model immediately disables background model assessments.
    let effective_model_enabled = if effective_engine
        .and_then(parse_approved_read_only_tool)
        .is_none()
        || effective_model.is_none()
    {
        Some(false)
    } else {
        model_assessment_enabled
    };

    store
        .set_lead_consumer_control(
            repo_key,
            &LeadConsumerControlUpdate {
                mode,
                paused,
                paused_reason,
                model_assessment_enabled: effective_model_enabled,
                approved_engine: engine_ref,
                approved_model: model_ref,
            },
        )
        .await
        .map_err(safe_store_error)
}

async fn authorize_requirement_extra_budget_with_window_check(
    window_label: &str,
    store: &LocalSnapshotStore,
    repo_key: &str,
    root_requirement_id: &str,
    extra_units: i64,
) -> Result<RequirementCostLedger, String> {
    super::milestones::verify_trusted_main_window_label(window_label)?;
    store
        .authorize_requirement_extra_budget(repo_key, root_requirement_id, extra_units)
        .await
        .map_err(safe_store_error)
}

/// Updates P4 Lead follow-up operating mode (`advisory_only` / `authorized_auto`), pause/resume,
/// and explicit model-assessment engine/model lock. Strictly guarded by main-window + project checks.
/// Passing `Some("")` for `approved_engine` or `approved_model` clears the locked value and disables
/// background model assessments; `None` keeps existing.
#[tauri::command]
#[allow(clippy::too_many_arguments, clippy::needless_pass_by_value)]
pub(crate) async fn set_agent_lead_follow_up_control(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    mode: Option<LeadFollowUpMode>,
    paused: Option<bool>,
    paused_reason: Option<String>,
    model_assessment_enabled: Option<bool>,
    approved_engine: Option<String>,
    approved_model: Option<String>,
) -> Result<LeadConsumerState, String> {
    verify_project(&app, &project_path, &repo_key)?;
    let updated = set_lead_follow_up_control_with_window_check(
        window.label(),
        &app_state.store,
        &repo_key,
        mode,
        paused,
        paused_reason.as_deref(),
        model_assessment_enabled,
        approved_engine.as_deref(),
        approved_model.as_deref(),
    )
    .await?;
    if updated.paused {
        let _ = cancel_active_assessments_for_repo(Some(&app), &repo_key, None);
    } else if let Some(orch) = app.try_state::<AgentOrchestratorState>() {
        orch.wake_follow_up();
    }
    emit_change(&app, &repo_key);
    Ok(updated)
}

/// Explicitly authorizes additional budget for a root requirement (never callable by models).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn authorize_requirement_extra_budget(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    root_requirement_id: String,
    extra_units: i64,
) -> Result<RequirementCostLedger, String> {
    verify_project(&app, &project_path, &repo_key)?;
    let ledger = authorize_requirement_extra_budget_with_window_check(
        window.label(),
        &app_state.store,
        &repo_key,
        &root_requirement_id,
        extra_units,
    )
    .await?;
    emit_change(&app, &repo_key);
    Ok(ledger)
}

/// Marks a critical/attention follow-up alert as acknowledged without deleting audit history.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn acknowledge_lead_follow_up_alert(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    assessment_id: String,
) -> Result<bool, String> {
    super::milestones::verify_trusted_main_window_label(window.label())?;
    verify_project(&app, &project_path, &repo_key)?;
    let acked = app_state
        .store
        .acknowledge_lead_assessment_alert(&repo_key, &assessment_id)
        .await
        .map_err(safe_store_error)?;
    if acked {
        emit_change(&app, &repo_key);
    }
    Ok(acked)
}

#[cfg(test)]
mod tests {
    use super::*;
    use snapshot_store::{
        delivery_evidence::StoredProductFeedback,
        lead_follow_up::{NewLeadOutboxEvent, OutboxPriority},
        milestones::{MilestoneAcceptanceCriterion, MilestoneTaskInput, SaveMilestoneDraftInput},
        pipeline_store::{
            PipelineClaimLimits, PipelineOutcome, PipelinePlan, PipelinePolicy, PipelineRework,
            PipelineStep,
        },
    };
    use std::sync::{Arc, atomic::AtomicUsize};

    async fn enable_authorized_auto(store: &LocalSnapshotStore, repo: &str, enable_model: bool) {
        store
            .set_lead_consumer_control(
                repo,
                &LeadConsumerControlUpdate {
                    mode: Some(LeadFollowUpMode::AuthorizedAuto),
                    paused: Some(false),
                    paused_reason: None,
                    model_assessment_enabled: Some(enable_model),
                    approved_engine: Some(if enable_model { Some("codex") } else { None }),
                    approved_model: Some(if enable_model {
                        Some("deterministic-test")
                    } else {
                        None
                    }),
                },
            )
            .await
            .unwrap();
    }

    struct CountingRunner {
        calls: Arc<AtomicUsize>,
        fail_first: bool,
        return_empty: bool,
        mutate_policy_mid_flight: Option<(LocalSnapshotStore, String)>,
        pause_mid_flight: Option<(LocalSnapshotStore, String)>,
        tokens: Option<i64>,
    }

    impl AssessmentModelRunner for CountingRunner {
        fn synthesize<'a>(
            &'a self,
            _store: &'a LocalSnapshotStore,
            ctx: &'a ModelSynthesisContext<'a>,
        ) -> Pin<Box<dyn Future<Output = Result<ModelAttemptOutcome, String>> + Send + 'a>>
        {
            Box::pin(async move {
                let n = self.calls.fetch_add(1, Ordering::SeqCst);
                if self.fail_first && n == 0 {
                    return Ok(ModelAttemptOutcome::FailedOrCancelled {
                        engine: ctx.approved_engine.to_owned(),
                        model: ctx.approved_model.map(str::to_owned),
                        duration_ms: 25,
                        cancelled: false,
                        preempted: false,
                        error: "provider_transient::Temporary network error".into(),
                    });
                }
                if let Some((ref store, ref repo)) = self.mutate_policy_mid_flight {
                    let current = store.pipeline_policy(repo).await.unwrap();
                    store
                        .set_pipeline_policy(
                            repo,
                            &PipelinePolicy {
                                revision: current.revision,
                                autonomy: Some("L2".into()),
                                rollout: "observe".into(),
                            },
                        )
                        .await
                        .unwrap();
                }
                if let Some((ref store, ref repo)) = self.pause_mid_flight {
                    store
                        .set_lead_consumer_control(
                            repo,
                            &LeadConsumerControlUpdate {
                                paused: Some(true),
                                paused_reason: Some("mid_flight_pause"),
                                ..Default::default()
                            },
                        )
                        .await
                        .unwrap();
                }
                if self.return_empty {
                    return Ok(ModelAttemptOutcome::EmptyReply {
                        engine: ctx.approved_engine.to_owned(),
                        model: ctx.approved_model.map(str::to_owned),
                        duration_ms: 19,
                    });
                }
                Ok(ModelAttemptOutcome::Completed(ModelSynthesisResponse {
                    engine: ctx.approved_engine.to_owned(),
                    model: ctx.approved_model.map(str::to_owned),
                    conclusion: format!("Synthesized assessment for {}", ctx.event.trigger_kind),
                    next_step: Some("Follow verified next step.".into()),
                    decision_needed: None,
                    duration_ms: 42,
                    tokens_used: self.tokens,
                    token_source: if self.tokens.is_some() {
                        "reported".into()
                    } else {
                        "unknown".into()
                    },
                }))
            })
        }
    }

    #[tokio::test]
    async fn default_advisory_only_makes_zero_model_attempts_even_on_critical_events() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-default-safe";
        let state = store.get_lead_consumer_state(repo).await.unwrap();
        assert_eq!(state.mode, "advisory_only");
        assert!(!state.model_assessment_enabled);
        assert!(state.approved_engine.is_none());

        let calls = Arc::new(AtomicUsize::new(0));
        let runner = CountingRunner {
            calls: Arc::clone(&calls),
            fail_first: false,
            return_empty: false,
            mutate_policy_mid_flight: None,
            pause_mid_flight: None,
            tokens: Some(100),
        };
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-def",
                revision: 1,
                trigger_kind: "rework_exhausted",
                priority: OutboxPriority::Critical,
                evidence_digest: "def-crit-1",
                scope_json: "{}",
                summary_json: r#"{"error":"tests failed"}"#,
                root_requirement_id: Some("req-def"),
                milestone_id: None,
                topic: Some("topic-def"),
                task_id: Some("task-def"),
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 1_000,
            })
            .await
            .unwrap();
        drain_outbox_events_core(None, &store, "test-def", Some(repo), 10, &runner)
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        let dispatches = store.list_lead_topic_dispatches(repo, 10).await.unwrap();
        assert_eq!(dispatches.len(), 1);
        assert_eq!(dispatches[0].dispatch_kind, "advisory_suggestion");
        assert!(!dispatches[0].action_applied);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn p4_a1_single_rework_ownership_and_no_double_dispatch_on_100_dups() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-p4-a1";
        enable_authorized_auto(&store, repo, true).await;
        let calls = Arc::new(AtomicUsize::new(0));
        let runner = CountingRunner {
            calls: Arc::clone(&calls),
            fail_first: false,
            return_empty: false,
            mutate_policy_mid_flight: None,
            pause_mid_flight: None,
            tokens: Some(120),
        };

        // 1. Event marked handled_by_rework = true MUST be skipped with 0 model calls.
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-1",
                revision: 1,
                trigger_kind: "step_failed",
                priority: OutboxPriority::Important,
                evidence_digest: "ev-rework-1",
                scope_json: "{}",
                summary_json: r#"{"handledByRework":true}"#,
                root_requirement_id: Some("req-a1"),
                milestone_id: None,
                topic: Some("topic-a1"),
                task_id: Some("task-1"),
                plan_id: Some("plan-1"),
                plan_version: Some(1),
                handled_by_rework: true,
                occurred_at_ms: 1_000,
            })
            .await
            .unwrap();

        let n = drain_outbox_events_core(None, &store, "test-a1", Some(repo), 50, &runner)
            .await
            .unwrap();
        assert_eq!(n, 1);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert!(
            store
                .list_lead_assessments(repo, 20)
                .await
                .unwrap()
                .is_empty()
        );

        // 2. Emit 100 duplicate & out-of-order milestone_ready_for_integration events for an authorized milestone.
        let ms = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: Some("ms-a1".into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-a1".into(),
                version_label: "V1.1".into(),
                title: "Auth".into(),
                user_outcome: "Users sign in".into(),
                scope: "auth".into(),
                exclusions: String::new(),
                predecessor_milestone_id: None,
                key_risks: String::new(),
                delivery_criteria: "passes tests".into(),
                base_commit: Some("deadbeef".into()),
                commit_policy: "allow_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: None,
                tasks: vec![MilestoneTaskInput {
                    task_key: "t1".into(),
                    title: "Implement".into(),
                    goal: "Build auth".into(),
                    scope: "auth".into(),
                    exclusions: String::new(),
                    required: true,
                    order_index: 1,
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "passes tests".into(),
                    }],
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();
        store
            .authorize_milestone(&snapshot_store::milestones::AuthorizeMilestoneInput {
                repo_key: repo.into(),
                milestone_id: ms.milestone.id.clone(),
                expected_graph_revision: ms.milestone.graph_revision,
                authorized_turn_id: Some("turn-1".into()),
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                base_commit: Some("deadbeef".into()),
                commit_policy: Some("allow_commit".into()),
                task_keys: None,
            })
            .await
            .unwrap();
        // Bind subtask and record a real verified artifact so the milestone genuinely reaches `ready_for_integration`
        // and emits its real production `milestone_ready_for_integration` outbox event.
        store
            .bind_milestone_task_execution(
                repo,
                &ms.milestone.id,
                "t1",
                "task-a1-t1",
                1,
                None,
                None,
                None,
                Some("running"),
            )
            .await
            .unwrap();
        store
            .record_milestone_task_artifact(
                &snapshot_store::milestones::RecordMilestoneArtifactInput {
                    repo_key: repo.into(),
                    milestone_id: ms.milestone.id.clone(),
                    task_key: "t1".into(),
                    task_id: "task-a1-t1".into(),
                    task_revision: 1,
                    plan_id: None,
                    plan_version: None,
                    base_commit: "deadbeef".into(),
                    commit_oid: None,
                    source_fingerprint: "fp-a1-t1".into(),
                    source_worktree_path: None,
                    content_digest: "art-digest-a1-t1".into(),
                    manifest_json: "[]".into(),
                    patch_text: "diff --git a/auth.rs b/auth.rs\n".into(),
                    dedup_sources: vec![],
                    expected_upstream_digests: BTreeMap::new(),
                },
            )
            .await
            .unwrap();
        let ready_graph = store
            .get_milestone_graph(repo, &ms.milestone.id)
            .await
            .unwrap()
            .unwrap();
        assert!(is_milestone_ready_for_integration(&ready_graph));

        let real_ready = store
            .list_lead_outbox_events(repo, 20)
            .await
            .unwrap()
            .into_iter()
            .find(|e| e.trigger_kind == "milestone_ready_for_integration")
            .unwrap();

        // Replay the real `milestone_ready_for_integration` event 100 times with out-of-order timestamps
        // and identical dedup key fields; every duplicate must deduplicate cleanly.
        for i in 0_i64..100 {
            let dup = store
                .emit_lead_outbox_event(&NewLeadOutboxEvent {
                    repo_key: &real_ready.repo_key,
                    repository_id: real_ready.repository_id.as_deref(),
                    object_type: &real_ready.object_type,
                    object_id: &real_ready.object_id,
                    revision: real_ready.revision,
                    trigger_kind: &real_ready.trigger_kind,
                    priority: OutboxPriority::Important,
                    evidence_digest: &real_ready.evidence_digest,
                    scope_json: &real_ready.scope_json,
                    summary_json: &real_ready.summary_json,
                    root_requirement_id: real_ready.root_requirement_id.as_deref(),
                    milestone_id: real_ready.milestone_id.as_deref(),
                    topic: real_ready.topic.as_deref(),
                    task_id: real_ready.task_id.as_deref(),
                    plan_id: real_ready.plan_id.as_deref(),
                    plan_version: real_ready.plan_version,
                    handled_by_rework: false,
                    occurred_at_ms: real_ready.occurred_at_ms - (i % 13) + (i % 5),
                })
                .await
                .unwrap();
            assert!(dup.is_none());
        }
        drain_outbox_events_core(None, &store, "test-a1", Some(repo), 50, &runner)
            .await
            .unwrap();
        let dispatches = store.list_lead_topic_dispatches(repo, 20).await.unwrap();
        assert_eq!(dispatches.len(), 1);
        assert!(dispatches[0].action_applied);
        assert_eq!(dispatches[0].dispatch_kind, "authorized_action_notice");
        let receipts = store.list_lead_action_receipts(repo, 20).await.unwrap();
        assert_eq!(receipts.len(), 1);
        assert_eq!(receipts[0].status, "applied");
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn p4_a2_1000_routine_progress_events_zero_model_calls_and_critical_preserved() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-p4-a2";
        let calls = Arc::new(AtomicUsize::new(0));
        let runner = CountingRunner {
            calls: Arc::clone(&calls),
            fail_first: false,
            return_empty: false,
            mutate_policy_mid_flight: None,
            pause_mid_flight: None,
            tokens: None,
        };

        for i in 0_i64..500 {
            let dig = format!("prog-{i}");
            store
                .emit_lead_outbox_event(&NewLeadOutboxEvent {
                    repo_key: repo,
                    repository_id: None,
                    object_type: "run",
                    object_id: "plan-a2",
                    revision: i,
                    trigger_kind: "routine_progress",
                    priority: OutboxPriority::Routine,
                    evidence_digest: &dig,
                    scope_json: "{}",
                    summary_json: "{}",
                    root_requirement_id: Some("req-a2"),
                    milestone_id: Some("ms-a2"),
                    topic: Some("topic-a2"),
                    task_id: Some("task-a2"),
                    plan_id: Some("plan-a2"),
                    plan_version: Some(1),
                    handled_by_rework: false,
                    occurred_at_ms: 1_000 + i,
                })
                .await
                .unwrap();
        }
        // Inject critical failure in the middle of 1,000 routine updates
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-a2",
                revision: 500,
                trigger_kind: "rework_exhausted",
                priority: OutboxPriority::Critical,
                evidence_digest: "exhausted-a2",
                scope_json: "{}",
                summary_json: r#"{"error":"tests failed"}"#,
                root_requirement_id: Some("req-a2"),
                milestone_id: Some("ms-a2"),
                topic: Some("topic-a2"),
                task_id: Some("task-a2"),
                plan_id: Some("plan-a2"),
                plan_version: Some(1),
                handled_by_rework: false,
                occurred_at_ms: 2_000,
            })
            .await
            .unwrap();
        for i in 500_i64..1_000 {
            let dig = format!("prog-{i}");
            store
                .emit_lead_outbox_event(&NewLeadOutboxEvent {
                    repo_key: repo,
                    repository_id: None,
                    object_type: "run",
                    object_id: "plan-a2",
                    revision: i,
                    trigger_kind: "routine_progress",
                    priority: OutboxPriority::Routine,
                    evidence_digest: &dig,
                    scope_json: "{}",
                    summary_json: "{}",
                    root_requirement_id: Some("req-a2"),
                    milestone_id: Some("ms-a2"),
                    topic: Some("topic-a2"),
                    task_id: Some("task-a2"),
                    plan_id: Some("plan-a2"),
                    plan_version: Some(1),
                    handled_by_rework: false,
                    occurred_at_ms: 2_001 + i,
                })
                .await
                .unwrap();
        }

        let processed = drain_outbox_events_core(None, &store, "test-a2", Some(repo), 50, &runner)
            .await
            .unwrap();
        assert_eq!(processed, 2); // 1 critical + 1 coalesced routine row!
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // Snapshot MUST retain the critical alert via real verifiable dispatch (no routine spam!).
        let snap = build_follow_up_snapshot(&store, repo).await.unwrap();
        assert_eq!(snap.topic_dispatches.len(), 1);
        assert_eq!(snap.active_alerts.len(), 1);
        assert_eq!(snap.active_alerts[0].severity, "critical");
        assert_eq!(snap.active_alerts[0].trigger_kind, "rework_exhausted");
        assert_eq!(snap.topic_summaries[0].severity, "critical");

        // Subsequent idle drains produce 0 events and 0 model calls.
        for _ in 0..10 {
            let idle = drain_outbox_events_core(None, &store, "test-a2", Some(repo), 16, &runner)
                .await
                .unwrap();
            assert_eq!(idle, 0);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn p4_a3_policy_change_and_pause_mid_assessment_block_stale_commit_and_advisory_blocks_actions()
     {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-p4-a3";
        enable_authorized_auto(&store, repo, true).await;
        let calls = Arc::new(AtomicUsize::new(0));
        let runner = CountingRunner {
            calls: Arc::clone(&calls),
            fail_first: false,
            return_empty: false,
            mutate_policy_mid_flight: Some((store.clone(), repo.into())),
            pause_mid_flight: None,
            tokens: None,
        };

        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-a3",
                revision: 1,
                trigger_kind: "review_rejected",
                priority: OutboxPriority::Critical,
                evidence_digest: "rev-rej-1",
                scope_json: "{}",
                summary_json: "{}",
                root_requirement_id: Some("req-a3"),
                milestone_id: None,
                topic: Some("topic-a3"),
                task_id: Some("task-a3"),
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 1_000,
            })
            .await
            .unwrap();

        let outcome = drain_outbox_events_core(None, &store, "test-a3", Some(repo), 1, &runner)
            .await
            .unwrap();
        assert_eq!(outcome, 1);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        // Checkpoint 3 + atomic CAS rejected the stale policy revision and wrote ZERO topic dispatches!
        let assessments = store.list_lead_assessments(repo, 10).await.unwrap();
        assert_eq!(assessments.len(), 1);
        assert_eq!(assessments[0].status, "superseded");
        assert!(
            store
                .list_lead_topic_dispatches(repo, 10)
                .await
                .unwrap()
                .is_empty()
        );
        // The attempted model call WAS still billed in the root requirement cost ledger!
        let ledger = store
            .get_requirement_cost_ledger(repo, "req-a3")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ledger.model_assessment_count, 1);

        // Drain the preceding `policy_changed` governance notice first (0 model calls, 1 governance notice)
        // so the pause test below cleanly claims and evaluates `task-a3-pause` itself!
        let drained_gov =
            drain_outbox_events_core(None, &store, "test-a3", Some(repo), 5, &NoModelRunner)
                .await
                .unwrap();
        assert_eq!(drained_gov, 1);
        let gov_dispatches = store.list_lead_topic_dispatches(repo, 10).await.unwrap();
        assert_eq!(gov_dispatches.len(), 1);
        assert_eq!(gov_dispatches[0].trigger_kind, "policy_changed");
        assert!(!gov_dispatches[0].action_applied);

        // Mid-flight pause also blocks commit atomically and writes ZERO dispatches/actions from this event!
        let pause_runner = CountingRunner {
            calls: Arc::clone(&calls),
            fail_first: false,
            return_empty: false,
            mutate_policy_mid_flight: None,
            pause_mid_flight: Some((store.clone(), repo.into())),
            tokens: None,
        };
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-a3-pause",
                revision: 1,
                trigger_kind: "review_rejected",
                priority: OutboxPriority::Critical,
                evidence_digest: "rev-rej-pause",
                scope_json: "{}",
                summary_json: "{}",
                root_requirement_id: Some("req-a3"),
                milestone_id: None,
                topic: Some("topic-a3"),
                task_id: Some("task-a3-pause"),
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 1_500,
            })
            .await
            .unwrap();
        let paused_drained =
            drain_outbox_events_core(None, &store, "test-a3", Some(repo), 1, &pause_runner)
                .await
                .unwrap();
        assert_eq!(paused_drained, 1);
        // Strictly prove pause_runner actually ran and paused mid-flight!
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert!(store.get_lead_consumer_state(repo).await.unwrap().paused);
        let after_pause_dispatches = store.list_lead_topic_dispatches(repo, 10).await.unwrap();
        assert_eq!(after_pause_dispatches.len(), 1);
        assert_eq!(after_pause_dispatches[0].trigger_kind, "policy_changed");
        assert!(after_pause_dispatches.iter().all(|d| !d.action_applied));
        let ledger_after_pause = store
            .get_requirement_cost_ledger(repo, "req-a3")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ledger_after_pause.model_assessment_count, 2);

        // Switch to advisory_only mode and unpause: suggestions are recorded, ZERO actions applied.
        store
            .set_lead_consumer_control(
                repo,
                &LeadConsumerControlUpdate {
                    mode: Some(LeadFollowUpMode::AdvisoryOnly),
                    paused: Some(false),
                    paused_reason: None,
                    model_assessment_enabled: Some(false),
                    approved_engine: None,
                    approved_model: None,
                },
            )
            .await
            .unwrap();
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "feedback",
                object_id: "fb-adv",
                revision: 1,
                trigger_kind: "product_feedback",
                priority: OutboxPriority::Important,
                evidence_digest: "fb-adv-dig",
                scope_json: "{}",
                summary_json: r#"{"note":"Make layout tighter","aspect":"ux"}"#,
                root_requirement_id: Some("req-a3"),
                milestone_id: None,
                topic: Some("topic-a3"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 2_000,
            })
            .await
            .unwrap();
        drain_outbox_events_core(None, &store, "test-a3", Some(repo), 10, &NoModelRunner)
            .await
            .unwrap();
        let latest = store.list_lead_assessments(repo, 10).await.unwrap();
        assert!(latest.iter().any(|a| a.trigger_kind == "product_feedback"
            && a.permission_result == "advisory_only_recorded"));
        let dispatches = store.list_lead_topic_dispatches(repo, 10).await.unwrap();
        assert!(dispatches.iter().all(|d| !d.action_applied));
    }

    #[tokio::test]
    async fn p4_a4_foreground_demand_yields_and_failure_and_empty_replies_are_billed() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-p4-a4";
        enable_authorized_auto(&store, repo, true).await;

        // 1. Foreground waiting demand blocks assessment seat & preempts consumer scheduling!
        store
            .pipeline_demand(repo, "codex", "chat-1", true)
            .await
            .unwrap();
        assert!(
            store
                .reserve_pipeline_seat(repo, "codex", "assessment", "asm-seat-1")
                .await
                .unwrap()
                .is_none()
        );
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-a4",
                revision: 1,
                trigger_kind: "step_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "fail-a4",
                scope_json: "{}",
                summary_json: "{}",
                root_requirement_id: Some("req-a4"),
                milestone_id: None,
                topic: Some("topic-a4"),
                task_id: Some("task-a4"),
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 1_000,
            })
            .await
            .unwrap();
        drain_outbox_events_core(None, &store, "test-a4", Some(repo), 1, &NoModelRunner)
            .await
            .unwrap();
        // Event remains pending with backoff until foreground demand clears (no retry storm)!
        assert_eq!(
            store.count_pending_lead_outbox_events(repo).await.unwrap(),
            1
        );

        // Clear foreground demand; run with runner that fails once then returns empty reply on retry!
        store
            .pipeline_demand(repo, "codex", "chat-1", false)
            .await
            .unwrap();
        // Reset next_attempt_at_ms so test doesn't wait full 2s seat backoff.
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-a4-retry",
                revision: 1,
                trigger_kind: "step_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "fail-a4-retry",
                scope_json: "{}",
                summary_json: "{}",
                root_requirement_id: Some("req-a4-retry"),
                milestone_id: None,
                topic: Some("topic-a4"),
                task_id: Some("task-a4-retry"),
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 1_100,
            })
            .await
            .unwrap();

        let calls = Arc::new(AtomicUsize::new(0));
        let retry_runner = CountingRunner {
            calls: Arc::clone(&calls),
            fail_first: true,
            return_empty: true,
            mutate_policy_mid_flight: None,
            pause_mid_flight: None,
            tokens: None,
        };
        // Attempt 1 fails (billed!) -> released with 40ms backoff for 1 reasoned retry.
        drain_outbox_events_core(None, &store, "test-a4", Some(repo), 1, &retry_runner)
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        tokio::time::sleep(Duration::from_millis(60)).await;
        // Attempt 2 runs and returns EmptyReply (ALSO billed!).
        drain_outbox_events_core(None, &store, "test-a4", Some(repo), 5, &retry_runner)
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Both the failed attempt AND the empty-reply attempt were billed into the root cost ledger!
        let ledger = store
            .get_requirement_cost_ledger(repo, "req-a4-retry")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ledger.model_assessment_count, 2);
        assert_eq!(ledger.unknown_token_runs, 2);
        assert!(ledger.total_duration_ms >= 44);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn p4_a5_v11_acceptance_and_feedback_never_auto_executes_unauthorized_v12() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-p4-a5";
        enable_authorized_auto(&store, repo, false).await;

        let v11 = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: Some("ms-v11".into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-release".into(),
                version_label: "V1.1".into(),
                title: "Core Release".into(),
                user_outcome: "Core works".into(),
                scope: "core".into(),
                exclusions: "v1.2".into(),
                predecessor_milestone_id: None,
                key_risks: String::new(),
                delivery_criteria: "ok".into(),
                base_commit: Some("abc1234".into()),
                commit_policy: "allow_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: None,
                tasks: vec![MilestoneTaskInput {
                    task_key: "core".into(),
                    title: "Core".into(),
                    goal: "Build core".into(),
                    scope: "core".into(),
                    exclusions: String::new(),
                    required: true,
                    order_index: 1,
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "ok".into(),
                    }],
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();
        let _v12 = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: Some("ms-v12".into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-release".into(),
                version_label: "V1.2".into(),
                title: "Next Iteration".into(),
                user_outcome: "Extras".into(),
                scope: "extras".into(),
                exclusions: String::new(),
                predecessor_milestone_id: Some(v11.milestone.id.clone()),
                key_risks: String::new(),
                delivery_criteria: "ok".into(),
                base_commit: Some("abc1234".into()),
                commit_policy: "allow_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: None,
                tasks: vec![MilestoneTaskInput {
                    task_key: "extras".into(),
                    title: "Extras".into(),
                    goal: "Build extras".into(),
                    scope: "extras".into(),
                    exclusions: String::new(),
                    required: true,
                    order_index: 1,
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "ok".into(),
                    }],
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();

        store
            .append_product_feedback(&StoredProductFeedback {
                id: "fb-v11-1".into(),
                repo_key: repo.into(),
                task_id: "task-v11-core".into(),
                task_revision: 1,
                plan_id: None,
                plan_version: None,
                milestone_id: Some(v11.milestone.id.clone()),
                build_id: "build-v11".into(),
                build_digest: "dig-v11".into(),
                head_commit: Some("abc1234".into()),
                criterion_id: None,
                criterion_digest: None,
                aspect: "ux".into(),
                verdict: "needs_improvement".into(),
                note: "Keep original diff, add dark theme toggle in V1.2".into(),
                preserve_behavior: true,
                linked_decision_id: None,
                linked_defect_task_id: None,
                evidence_id: None,
                created_at_ms: 5_000,
            })
            .await
            .unwrap();
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "milestone",
                object_id: &v11.milestone.id,
                revision: 1,
                trigger_kind: "milestone_accepted",
                priority: OutboxPriority::Important,
                evidence_digest: "accepted-v11",
                scope_json: "{}",
                summary_json: r#"{"versionLabel":"V1.1"}"#,
                root_requirement_id: None,
                milestone_id: Some(&v11.milestone.id),
                topic: Some("topic-release"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 6_000,
            })
            .await
            .unwrap();

        drain_outbox_events_core(None, &store, "test-a5", Some(repo), 20, &NoModelRunner)
            .await
            .unwrap();

        // V1.2 MUST remain strictly unauthorized with zero tasks dispatched and zero lead requests!
        let v12_after = store
            .get_milestone_graph(repo, "ms-v12")
            .await
            .unwrap()
            .unwrap();
        assert!(v12_after.milestone.authorized_revision.is_none());
        assert_eq!(v12_after.tasks[0].state, "draft");
        assert!(store.lead_requests(repo).await.unwrap().is_empty());

        let assessments = store.list_lead_assessments(repo, 20).await.unwrap();
        let accepted_asm = assessments
            .iter()
            .find(|a| a.trigger_kind == "milestone_accepted")
            .unwrap();
        assert_eq!(
            accepted_asm.permission_result,
            "blocked::requires_human_authorization"
        );
        assert!(accepted_asm.conclusion.contains("V1.2"));

        // Direct attempt to trigger NotifyMilestoneReadyForIntegration on unauthorized V1.2 is rejected!
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "milestone",
                object_id: "ms-v12",
                revision: 1,
                trigger_kind: "milestone_ready_for_integration",
                priority: OutboxPriority::Important,
                evidence_digest: "forged-v12",
                scope_json: "{}",
                summary_json: r#"{"versionLabel":"V1.2"}"#,
                root_requirement_id: None,
                milestone_id: Some("ms-v12"),
                topic: Some("topic-release"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 7_000,
            })
            .await
            .unwrap();
        drain_outbox_events_core(None, &store, "test-a5", Some(repo), 10, &NoModelRunner)
            .await
            .unwrap();
        let latest = store.list_lead_assessments(repo, 20).await.unwrap();
        let forged_asm = latest
            .iter()
            .find(|a| {
                a.milestone_id.as_deref() == Some("ms-v12")
                    && a.trigger_kind == "milestone_ready_for_integration"
            })
            .unwrap();
        assert_eq!(
            forged_asm.permission_result,
            "blocked::unauthorized_milestone"
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn finish_pipeline_run_enforces_single_rework_ownership_and_root_ledger_across_replacements()
     {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-rework-own";
        enable_authorized_auto(&store, repo, true).await;

        // Bind task-rw-v1 and replacement task-rw-v2 to the same milestone through real production milestone entry!
        let ms = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: Some("ms-rw".into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-rw-lineage".into(),
                version_label: "V1.0".into(),
                title: "Rework Lineage".into(),
                user_outcome: "Bound".into(),
                scope: "core".into(),
                exclusions: String::new(),
                predecessor_milestone_id: None,
                key_risks: String::new(),
                delivery_criteria: "ok".into(),
                base_commit: Some("abc".into()),
                commit_policy: "no_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: None,
                tasks: vec![MilestoneTaskInput {
                    task_key: "k1".into(),
                    title: "Task 1".into(),
                    goal: "Work".into(),
                    scope: "core".into(),
                    exclusions: String::new(),
                    required: true,
                    order_index: 1,
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "ok".into(),
                    }],
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();
        store
            .authorize_milestone(&snapshot_store::milestones::AuthorizeMilestoneInput {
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
                "task-rw-v1",
                1,
                None,
                Some("plan-rw-v1"),
                Some(1),
                Some("running"),
            )
            .await
            .unwrap();

        let now = Utc::now().to_rfc3339();
        let payload = json!({
            "taskId": "task-rw-v1",
            "version": 1,
            "approvedVersion": 1,
            "approved": true,
            "autonomyLevel": "L4"
        })
        .to_string();
        store
            .upsert_orchestrator_plan(
                "plan-rw-v1",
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
            plan_id: "plan-rw-v1".into(),
            plan_version: 1,
            repo_key: repo.into(),
            task_id: "task-rw-v1".into(),
            worktree_path: "/wt".into(),
            worktree_identity: "id-1".into(),
            execution_json: "{}".into(),
            paused: false,
        };
        store
            .enqueue_pipeline(
                &plan,
                &[
                    PipelineStep {
                        id: "impl".into(),
                        engine: "codex".into(),
                        writes: true,
                        dependencies: vec![],
                        state: PipelineRunState::Completed,
                    },
                    PipelineStep {
                        id: "review".into(),
                        engine: "claude_code".into(),
                        writes: false,
                        dependencies: vec!["impl".into()],
                        state: PipelineRunState::Queued,
                    },
                ],
            )
            .await
            .unwrap();

        let limits = PipelineClaimLimits {
            project: 2,
            engine: 2,
            lease_ms: 60_000,
        };
        let claimed = store
            .claim_pipeline_run("claude_code", limits)
            .await
            .unwrap()
            .unwrap();
        let lease = claimed.lease_token.as_deref().unwrap();
        assert!(
            store
                .start_pipeline_run(&claimed.id, lease, "{}", 16)
                .await
                .unwrap()
        );
        let updated_payload = json!({
            "taskId": "task-rw-v1",
            "version": 1,
            "approvedVersion": 1,
            "approved": true,
            "autonomyLevel": "L4",
            "updatedAt": Utc::now().to_rfc3339(),
            "reworkPass": 1
        })
        .to_string();
        let rework = PipelineRework {
            writer_step: "impl".into(),
            expected_plan: payload,
            updated_plan: updated_payload,
        };
        assert!(
            store
                .finish_pipeline_run_with_rework(
                    &claimed.id,
                    lease,
                    PipelineOutcome::Failed,
                    r#"{"specialistVerdict":"REQUEST_CHANGES","afterFingerprint":"fp1"}"#,
                    Some(&rework),
                )
                .await
                .unwrap()
        );

        let events = store.list_lead_outbox_events(repo, 20).await.unwrap();
        let failed_ev = events
            .iter()
            .find(|e| e.trigger_kind == "review_rejected")
            .unwrap();
        assert!(failed_ev.handled_by_rework);

        // Bind replacement task-rw-v2 on the same milestone through real bind_milestone_task_execution
        // and verify it shares the EXACT SAME root requirement cost ledger!
        store
            .bind_milestone_task_execution(
                repo,
                &ms.milestone.id,
                "k1",
                "task-rw-v2",
                2,
                None,
                Some("plan-rw-v2"),
                Some(1),
                Some("running"),
            )
            .await
            .unwrap();
        let ledgers = store.list_requirement_cost_ledgers(repo).await.unwrap();
        assert_eq!(ledgers.len(), 1);
        assert_eq!(ledgers[0].rework_count, 1);
        assert_eq!(ledgers[0].run_count, 1);

        // Drain P4 consumer: review_rejected with handled_by_rework=true MUST be skipped (0 model calls!).
        let calls = Arc::new(AtomicUsize::new(0));
        let runner = CountingRunner {
            calls: Arc::clone(&calls),
            fail_first: false,
            return_empty: false,
            mutate_policy_mid_flight: None,
            pause_mid_flight: None,
            tokens: None,
        };
        drain_outbox_events_core(None, &store, "test-rw", Some(repo), 20, &runner)
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        let assessments = store.list_lead_assessments(repo, 20).await.unwrap();
        assert!(
            !assessments
                .iter()
                .any(|a| a.trigger_kind == "review_rejected")
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn mid_flight_model_revoke_engine_change_decision_revoke_and_old_paused_plan_isolation() {
        struct MutateRunner {
            action: Box<dyn Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>,
        }
        impl AssessmentModelRunner for MutateRunner {
            fn synthesize<'a>(
                &'a self,
                _store: &'a LocalSnapshotStore,
                ctx: &'a ModelSynthesisContext<'a>,
            ) -> Pin<Box<dyn Future<Output = Result<ModelAttemptOutcome, String>> + Send + 'a>>
            {
                Box::pin(async move {
                    (self.action)().await;
                    Ok(ModelAttemptOutcome::Completed(ModelSynthesisResponse {
                        engine: ctx.approved_engine.to_owned(),
                        model: ctx.approved_model.map(str::to_owned),
                        conclusion: "Should be discarded".into(),
                        next_step: None,
                        decision_needed: None,
                        duration_ms: 15,
                        tokens_used: Some(50),
                        token_source: "reported".into(),
                    }))
                })
            }
        }

        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-midflight-checks";
        enable_authorized_auto(&store, repo, true).await;

        // 1. Revoking model_assessment_enabled mid-flight discards stale model output & writes 0 dispatches!
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-mrev",
                revision: 1,
                trigger_kind: "review_rejected",
                priority: OutboxPriority::Critical,
                evidence_digest: "mrev-1",
                scope_json: "{}",
                summary_json: "{}",
                root_requirement_id: Some("req-mrev"),
                milestone_id: None,
                topic: Some("topic-mrev"),
                task_id: Some("task-mrev"),
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 1_000,
            })
            .await
            .unwrap();
        let store_c = store.clone();
        let revoke_runner = MutateRunner {
            action: Box::new(move || {
                let s = store_c.clone();
                Box::pin(async move {
                    s.set_lead_consumer_control(
                        repo,
                        &LeadConsumerControlUpdate {
                            model_assessment_enabled: Some(false),
                            ..Default::default()
                        },
                    )
                    .await
                    .unwrap();
                })
            }),
        };
        drain_outbox_events_core(None, &store, "test-mrev", Some(repo), 1, &revoke_runner)
            .await
            .unwrap();
        assert!(
            store
                .list_lead_topic_dispatches(repo, 10)
                .await
                .unwrap()
                .is_empty()
        );
        // Model attempt was STILL billed once (and not double-counted!).
        let ledger = store
            .get_requirement_cost_ledger(repo, "req-mrev")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ledger.model_assessment_count, 1);

        // 2. Old paused plan v1 MUST NOT poison newer active plan v2 for the same task!
        enable_authorized_auto(&store, repo, false).await;
        let now = Utc::now().to_rfc3339();
        let old_payload = json!({
            "taskId": "task-twoplan",
            "version": 1,
            "approvedVersion": 1,
            "approved": true,
            "autonomyLevel": "L3"
        })
        .to_string();
        store
            .upsert_orchestrator_plan(
                "plan-old-v1",
                repo,
                "/wt",
                "paused",
                &old_payload,
                &now,
                &now,
            )
            .await
            .unwrap();
        store
            .enqueue_pipeline(
                &PipelinePlan {
                    plan_id: "plan-old-v1".into(),
                    plan_version: 1,
                    repo_key: repo.into(),
                    task_id: "task-twoplan".into(),
                    worktree_path: "/wt".into(),
                    worktree_identity: "wt-1".into(),
                    execution_json: "{}".into(),
                    paused: true,
                },
                &[PipelineStep {
                    id: "s1".into(),
                    engine: "codex".into(),
                    writes: true,
                    dependencies: vec![],
                    state: PipelineRunState::Completed,
                }],
            )
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
        let new_payload = json!({
            "taskId": "task-twoplan",
            "version": 2,
            "approvedVersion": 2,
            "approved": true,
            "autonomyLevel": "L3"
        })
        .to_string();
        store
            .upsert_orchestrator_plan(
                "plan-new-v2",
                repo,
                "/wt",
                "in_progress",
                &new_payload,
                &now,
                &now,
            )
            .await
            .unwrap();
        store
            .enqueue_pipeline(
                &PipelinePlan {
                    plan_id: "plan-new-v2".into(),
                    plan_version: 2,
                    repo_key: repo.into(),
                    task_id: "task-twoplan".into(),
                    worktree_path: "/wt".into(),
                    worktree_identity: "wt-1".into(),
                    execution_json: "{}".into(),
                    paused: false,
                },
                &[PipelineStep {
                    id: "s1".into(),
                    engine: "codex".into(),
                    writes: true,
                    dependencies: vec![],
                    state: PipelineRunState::Completed,
                }],
            )
            .await
            .unwrap();

        // Drain submitted routine events, then emit a critical event for active plan-new-v2:
        drain_outbox_events_core(None, &store, "test-twoplan", Some(repo), 10, &NoModelRunner)
            .await
            .unwrap();
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-twoplan",
                revision: 2,
                trigger_kind: "step_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "twoplan-fail-2",
                scope_json: "{}",
                summary_json: r#"{"error":"active plan failed"}"#,
                root_requirement_id: Some("req-twoplan"),
                milestone_id: None,
                topic: Some("topic-twoplan"),
                task_id: Some("task-twoplan"),
                plan_id: Some("plan-new-v2"),
                plan_version: Some(2),
                handled_by_rework: false,
                occurred_at_ms: 5_000,
            })
            .await
            .unwrap();
        drain_outbox_events_core(None, &store, "test-twoplan", Some(repo), 5, &NoModelRunner)
            .await
            .unwrap();
        let dispatches = store.list_lead_topic_dispatches(repo, 10).await.unwrap();
        assert_eq!(dispatches.len(), 1);
        assert_eq!(dispatches[0].topic.as_deref(), Some("topic-twoplan"));
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn dual_window_20_round_contention_and_peer_window_control_budget_blocked() {
        let root = std::env::temp_dir().join(format!("nodalstudio-p4-20r-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");
        let conn_main = LocalSnapshotStore::open_path(&database).await.unwrap();
        let conn_peer = LocalSnapshotStore::open_path(&database).await.unwrap();
        let repo = "repo-dual-20r";

        // 1. Peer window MUST be rejected on mode, pause, model lock, and budget authorization!
        assert!(
            set_lead_follow_up_control_with_window_check(
                "peer-window-1",
                &conn_peer,
                repo,
                Some(LeadFollowUpMode::AuthorizedAuto),
                None,
                None,
                None,
                None,
                None,
            )
            .await
            .is_err()
        );
        let root_id = conn_main
            .resolve_or_register_requirement_root(
                repo,
                Some("task-20r"),
                None,
                Some("topic-20r"),
                None,
                None,
            )
            .await
            .unwrap();
        assert!(
            authorize_requirement_extra_budget_with_window_check(
                "peer-window-1",
                &conn_peer,
                repo,
                &root_id,
                2,
            )
            .await
            .is_err()
        );

        // 2. Main window MUST enforce non-empty read-only engine AND non-empty explicit model,
        // and clearing either automatically disables model_assessment_enabled!
        assert!(
            set_lead_follow_up_control_with_window_check(
                "main",
                &conn_main,
                repo,
                Some(LeadFollowUpMode::AuthorizedAuto),
                Some(false),
                None,
                Some(true),
                Some("codex"),
                Some("   "),
            )
            .await
            .is_err()
        );
        let locked = set_lead_follow_up_control_with_window_check(
            "main",
            &conn_main,
            repo,
            Some(LeadFollowUpMode::AuthorizedAuto),
            Some(false),
            None,
            Some(true),
            Some("codex"),
            Some("gpt-5.4"),
        )
        .await
        .unwrap();
        assert!(locked.model_assessment_enabled);
        assert_eq!(locked.approved_engine.as_deref(), Some("codex"));
        assert_eq!(locked.approved_model.as_deref(), Some("gpt-5.4"));

        // Clearing model MUST automatically turn off model_assessment_enabled!
        let cleared = set_lead_follow_up_control_with_window_check(
            "main",
            &conn_main,
            repo,
            None,
            None,
            None,
            None,
            None,
            Some(""),
        )
        .await
        .unwrap();
        assert!(!cleared.model_assessment_enabled);
        assert!(cleared.approved_model.is_none());

        // Main window can legally authorize extra budget:
        let boosted = authorize_requirement_extra_budget_with_window_check(
            "main", &conn_main, repo, &root_id, 2,
        )
        .await
        .unwrap();
        assert_eq!(boosted.extra_budget_authorized, 2);

        // 3. 20 rounds of concurrent main/peer consumer drain contention over real SQLite:
        // exactly 1 winner and 1 unique topic dispatch per round (20 total, 0 duplicates, 0 stuck leases).
        for round in 1_i64..=20 {
            let obj = format!("task-20r-{round}");
            let dig = format!("dig-20r-{round}");
            conn_main
                .emit_lead_outbox_event(&NewLeadOutboxEvent {
                    repo_key: repo,
                    repository_id: None,
                    object_type: "task",
                    object_id: &obj,
                    revision: round,
                    trigger_kind: "rework_exhausted",
                    priority: OutboxPriority::Critical,
                    evidence_digest: &dig,
                    scope_json: "{}",
                    summary_json: r#"{"error":"bounded test"}"#,
                    root_requirement_id: Some(&root_id),
                    milestone_id: None,
                    topic: Some("topic-20r"),
                    task_id: None,
                    plan_id: None,
                    plan_version: None,
                    handled_by_rework: false,
                    occurred_at_ms: 10_000 + round,
                })
                .await
                .unwrap();

            let (m_res, p_res) = tokio::join!(
                drain_outbox_events_core(
                    None,
                    &conn_main,
                    "main-window",
                    Some(repo),
                    4,
                    &NoModelRunner
                ),
                drain_outbox_events_core(
                    None,
                    &conn_peer,
                    "peer-window",
                    Some(repo),
                    4,
                    &NoModelRunner
                ),
            );
            assert_eq!(m_res.unwrap() + p_res.unwrap(), 1);
            assert_eq!(
                conn_main
                    .count_pending_lead_outbox_events(repo)
                    .await
                    .unwrap(),
                0
            );
        }

        let dispatches = conn_main
            .list_lead_topic_dispatches(repo, 50)
            .await
            .unwrap();
        assert_eq!(dispatches.len(), 20);
        let unique_keys: std::collections::HashSet<&str> =
            dispatches.iter().map(|d| d.dispatch_key.as_str()).collect();
        assert_eq!(unique_keys.len(), 20);

        conn_peer.close().await;
        conn_main.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn freeze_milestone_mid_flight_blocks_stale_commit_with_zero_dispatches() {
        struct FreezeRunner {
            store: LocalSnapshotStore,
            repo: String,
            milestone_id: String,
            calls: Arc<AtomicUsize>,
        }
        impl AssessmentModelRunner for FreezeRunner {
            fn synthesize<'a>(
                &'a self,
                _store: &'a LocalSnapshotStore,
                ctx: &'a ModelSynthesisContext<'a>,
            ) -> Pin<Box<dyn Future<Output = Result<ModelAttemptOutcome, String>> + Send + 'a>>
            {
                Box::pin(async move {
                    self.calls.fetch_add(1, Ordering::SeqCst);
                    self.store
                        .freeze_milestone(&self.repo, &self.milestone_id)
                        .await
                        .unwrap();
                    Ok(ModelAttemptOutcome::Completed(ModelSynthesisResponse {
                        engine: ctx.approved_engine.to_owned(),
                        model: ctx.approved_model.map(str::to_owned),
                        conclusion: "Stale conclusion after milestone freeze".into(),
                        next_step: None,
                        decision_needed: None,
                        duration_ms: 20,
                        tokens_used: Some(30),
                        token_source: "reported".into(),
                    }))
                })
            }
        }

        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-midflight-freeze";
        enable_authorized_auto(&store, repo, true).await;

        let ms = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: Some("ms-freeze".into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-freeze".into(),
                version_label: "V1.0".into(),
                title: "Freeze Target".into(),
                user_outcome: "Freeze mid-assessment".into(),
                scope: "core".into(),
                exclusions: String::new(),
                predecessor_milestone_id: None,
                key_risks: String::new(),
                delivery_criteria: "ok".into(),
                base_commit: Some("abc".into()),
                commit_policy: "no_commit".into(),
                requires_human_experience: false,
                expected_graph_revision: None,
                tasks: vec![MilestoneTaskInput {
                    task_key: "t1".into(),
                    title: "Task 1".into(),
                    goal: "Work".into(),
                    scope: "core".into(),
                    exclusions: String::new(),
                    required: true,
                    order_index: 1,
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "ok".into(),
                    }],
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();

        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "milestone",
                object_id: &ms.milestone.id,
                revision: ms.milestone.graph_revision,
                trigger_kind: "milestone_integration_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "freeze-fail-1",
                scope_json: "{}",
                summary_json: r#"{"failureReason":"conflict"}"#,
                root_requirement_id: Some("req-freeze"),
                milestone_id: Some(&ms.milestone.id),
                topic: Some("topic-freeze"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 1_000,
            })
            .await
            .unwrap();

        let calls = Arc::new(AtomicUsize::new(0));
        let runner = FreezeRunner {
            store: store.clone(),
            repo: repo.into(),
            milestone_id: ms.milestone.id.clone(),
            calls: Arc::clone(&calls),
        };
        let drained = drain_outbox_events_core(None, &store, "test-freeze", Some(repo), 1, &runner)
            .await
            .unwrap();
        assert_eq!(drained, 1);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Stale assessment MUST be superseded with ZERO topic dispatches written!
        assert!(
            store
                .list_lead_topic_dispatches(repo, 10)
                .await
                .unwrap()
                .is_empty()
        );
        let assessments = store.list_lead_assessments(repo, 10).await.unwrap();
        assert_eq!(assessments.len(), 1);
        assert_eq!(assessments[0].status, "superseded");
        assert_eq!(assessments[0].permission_result, "milestone_inactive");

        // Model attempt was still billed once in the root requirement ledger!
        let ledger = store
            .get_requirement_cost_ledger(repo, "req-freeze")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ledger.model_assessment_count, 1);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn stale_milestone_revision_deferred_ready_resolved_alerts_and_trigger_copy_regression() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-r4-reg";
        enable_authorized_auto(&store, repo, true).await;

        let ms_v1 = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: Some("ms-r4".into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-r4".into(),
                version_label: "V1.0".into(),
                title: "Initial".into(),
                user_outcome: "Goal".into(),
                scope: "core".into(),
                exclusions: String::new(),
                predecessor_milestone_id: None,
                key_risks: String::new(),
                delivery_criteria: "ok".into(),
                base_commit: Some("abc".into()),
                commit_policy: "no_commit".into(),
                requires_human_experience: false,
                expected_graph_revision: None,
                tasks: vec![MilestoneTaskInput {
                    task_key: "t1".into(),
                    title: "Task 1".into(),
                    goal: "Work".into(),
                    scope: "core".into(),
                    exclusions: String::new(),
                    required: true,
                    order_index: 1,
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "ok".into(),
                    }],
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();
        assert_eq!(ms_v1.milestone.graph_revision, 1);

        // 1. Queue milestone events at rev 1, then advance milestone graph_revision to 2 BEFORE consumption!
        for (tk, prio, dig) in [
            (
                "milestone_ready_for_integration",
                OutboxPriority::Important,
                "r4-ready-1",
            ),
            (
                "milestone_integration_failed",
                OutboxPriority::Critical,
                "r4-fail-1",
            ),
            ("milestone_accepted", OutboxPriority::Important, "r4-acc-1"),
        ] {
            store
                .emit_lead_outbox_event(&NewLeadOutboxEvent {
                    repo_key: repo,
                    repository_id: None,
                    object_type: "milestone",
                    object_id: &ms_v1.milestone.id,
                    revision: 1,
                    trigger_kind: tk,
                    priority: prio,
                    evidence_digest: dig,
                    scope_json: "{}",
                    summary_json: r#"{"versionLabel":"V1.0"}"#,
                    root_requirement_id: Some("req-r4"),
                    milestone_id: Some(&ms_v1.milestone.id),
                    topic: Some("topic-r4"),
                    task_id: None,
                    plan_id: None,
                    plan_version: None,
                    handled_by_rework: false,
                    occurred_at_ms: 1_000,
                })
                .await
                .unwrap();
        }
        // Advance graph_revision from 1 -> 2 before consumer drains!
        let ms_v2 = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: Some("ms-r4".into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-r4".into(),
                version_label: "V1.0".into(),
                title: "Revised Scope".into(),
                user_outcome: "Updated goal".into(),
                scope: "core".into(),
                exclusions: String::new(),
                predecessor_milestone_id: None,
                key_risks: String::new(),
                delivery_criteria: "ok".into(),
                base_commit: Some("abc".into()),
                commit_policy: "no_commit".into(),
                requires_human_experience: false,
                expected_graph_revision: Some(1),
                tasks: vec![MilestoneTaskInput {
                    task_key: "t1".into(),
                    title: "Task 1".into(),
                    goal: "Work".into(),
                    scope: "core".into(),
                    exclusions: String::new(),
                    required: true,
                    order_index: 1,
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "ok".into(),
                    }],
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();
        assert_eq!(ms_v2.milestone.graph_revision, 2);

        let calls = Arc::new(AtomicUsize::new(0));
        let runner = CountingRunner {
            calls: Arc::clone(&calls),
            fail_first: false,
            return_empty: false,
            mutate_policy_mid_flight: None,
            pause_mid_flight: None,
            tokens: Some(40),
        };
        drain_outbox_events_core(None, &store, "test-r4", Some(repo), 20, &runner)
            .await
            .unwrap();
        // Stale rev-1 milestone events MUST trigger ZERO model calls and ZERO dispatches!
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert!(
            store
                .list_lead_topic_dispatches(repo, 20)
                .await
                .unwrap()
                .is_empty()
        );

        // 2. Authorize ms-r4 at rev 2 (task t1 is `ready`, NOT `verified`, so status != ready_for_integration):
        // deferred `milestone_ready_for_integration` at matching rev 2 MUST still be rejected!
        store
            .authorize_milestone(&snapshot_store::milestones::AuthorizeMilestoneInput {
                repo_key: repo.into(),
                milestone_id: ms_v2.milestone.id.clone(),
                expected_graph_revision: ms_v2.milestone.graph_revision,
                authorized_turn_id: None,
                level: "L3".into(),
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
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "milestone",
                object_id: &ms_v2.milestone.id,
                revision: 2,
                trigger_kind: "milestone_ready_for_integration",
                priority: OutboxPriority::Important,
                evidence_digest: "r4-deferred-ready-2",
                scope_json: "{}",
                summary_json: r#"{"versionLabel":"V1.0"}"#,
                root_requirement_id: Some("req-r4"),
                milestone_id: Some(&ms_v2.milestone.id),
                topic: Some("topic-r4"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 2_000,
            })
            .await
            .unwrap();
        drain_outbox_events_core(None, &store, "test-r4", Some(repo), 10, &NoModelRunner)
            .await
            .unwrap();
        assert!(
            store
                .list_lead_topic_dispatches(repo, 20)
                .await
                .unwrap()
                .is_empty()
        );
        // Verify predicate behavior directly: stale prior-revision passed integration does NOT
        // block rev-2 readiness, whereas active/passed rev-2 integration suppresses readiness.
        let mut pred_graph = store
            .get_milestone_graph(repo, &ms_v2.milestone.id)
            .await
            .unwrap()
            .unwrap();
        assert!(!is_milestone_ready_for_integration(&pred_graph));
        pred_graph.summary.required_completed = pred_graph.summary.required_total;
        assert!(is_milestone_ready_for_integration(&pred_graph));
        let make_integ =
            |rev: i64, status: &str| snapshot_store::milestones::MilestoneIntegrationRecord {
                id: format!("msi-{rev}-{status}"),
                repo_key: repo.into(),
                milestone_id: ms_v2.milestone.id.clone(),
                milestone_revision: rev,
                candidate_digest: "dig".into(),
                build_id: "build".into(),
                base_commit: "abc".into(),
                synthetic_commit_oid: None,
                worktree_path: None,
                worktree_identity: None,
                included_artifact_ids_json: "[]".into(),
                dedup_order_json: "[]".into(),
                conflict_paths_json: "[]".into(),
                test_status: "passed".into(),
                test_exit_code: Some(0),
                test_summary: None,
                review_status: "passed".into(),
                review_verdict: Some("APPROVE".into()),
                review_artifact_id: None,
                review_summary: None,
                status: status.into(),
                failure_reason: None,
                created_at: "2026-12-20T00:00:00Z".into(),
                updated_at: "2026-12-20T00:00:00Z".into(),
            };
        pred_graph.latest_integration = Some(make_integ(1, "passed"));
        assert!(is_milestone_ready_for_integration(&pred_graph));
        for active_status in ["preparing", "testing", "reviewing", "passed"] {
            pred_graph.latest_integration = Some(make_integ(2, active_status));
            assert!(!is_milestone_ready_for_integration(&pred_graph));
        }
        pred_graph.latest_integration = Some(make_integ(2, "failed"));
        assert!(is_milestone_ready_for_integration(&pred_graph));

        // 3. `product_feedback` with task_revision=1 (while graph_revision=2) MUST NOT be mistakenly rejected!
        enable_authorized_auto(&store, repo, false).await;
        store
            .append_product_feedback(&StoredProductFeedback {
                id: "fb-r4-1".into(),
                repo_key: repo.into(),
                task_id: "task-r4".into(),
                task_revision: 1,
                plan_id: None,
                plan_version: None,
                milestone_id: Some(ms_v2.milestone.id.clone()),
                build_id: "build-r4".into(),
                build_digest: "dig-r4".into(),
                head_commit: Some("abc".into()),
                criterion_id: None,
                criterion_digest: None,
                aspect: "ux".into(),
                verdict: "needs_adjustment".into(),
                note: "Keep button spacing clean".into(),
                preserve_behavior: false,
                linked_decision_id: None,
                linked_defect_task_id: None,
                evidence_id: None,
                created_at_ms: 3_000,
            })
            .await
            .unwrap();
        drain_outbox_events_core(None, &store, "test-r4", Some(repo), 10, &NoModelRunner)
            .await
            .unwrap();
        let fb_dispatches = store.list_lead_topic_dispatches(repo, 20).await.unwrap();
        assert!(fb_dispatches.iter().any(|d| {
            d.trigger_kind == "product_feedback" && d.topic.as_deref() == Some("topic-r4")
        }));

        // 4. `root_start_budget_exhausted`, `step_interrupted`, and routine `step_completed`
        // must produce human-readable copy & proper severity (NEVER raw `Progress updated: <trigger_kind>`)!
        for (tk, prio, summary, obj) in [
            (
                "root_start_budget_exhausted",
                OutboxPriority::Critical,
                r#"{"stepId":"impl","error":"root_start_budget_exhausted::Start limit reached."}"#,
                "task-r4-cap",
            ),
            (
                "step_interrupted",
                OutboxPriority::Important,
                r#"{"stepId":"review","attempt":1}"#,
                "task-r4-int",
            ),
            (
                "step_completed",
                OutboxPriority::Routine,
                r#"{"stepId":"impl","summary":"Progress step 1000/1000"}"#,
                "plan-r4-prog",
            ),
        ] {
            store
                .emit_lead_outbox_event(&NewLeadOutboxEvent {
                    repo_key: repo,
                    repository_id: None,
                    object_type: if prio == OutboxPriority::Routine {
                        "run"
                    } else {
                        "task"
                    },
                    object_id: obj,
                    revision: 1,
                    trigger_kind: tk,
                    priority: prio,
                    evidence_digest: obj,
                    scope_json: "{}",
                    summary_json: summary,
                    root_requirement_id: Some("req-r4"),
                    milestone_id: None,
                    topic: Some("topic-r4-copy"),
                    task_id: None,
                    plan_id: None,
                    plan_version: None,
                    handled_by_rework: false,
                    occurred_at_ms: 4_000,
                })
                .await
                .unwrap();
        }
        drain_outbox_events_core(None, &store, "test-r4", Some(repo), 10, &NoModelRunner)
            .await
            .unwrap();
        let all_asm = store.list_lead_assessments(repo, 30).await.unwrap();
        let cap_asm = all_asm
            .iter()
            .find(|a| a.trigger_kind == "root_start_budget_exhausted")
            .unwrap();
        assert_eq!(cap_asm.severity, "critical");
        assert!(!cap_asm.conclusion.contains("root_start_budget_exhausted"));
        assert_ne!(cap_asm.blockers_json, "[]");
        let int_asm = all_asm
            .iter()
            .find(|a| a.trigger_kind == "step_interrupted")
            .unwrap();
        assert_eq!(int_asm.severity, "critical");
        assert!(!int_asm.conclusion.contains("step_interrupted"));
        let prog_asm = all_asm
            .iter()
            .find(|a| a.trigger_kind == "step_completed")
            .unwrap();
        assert_eq!(prog_asm.severity, "routine");
        assert!(!prog_asm.conclusion.contains("step_completed"));
        assert!(prog_asm.conclusion.contains("1000/1000"));
        assert!(prog_asm.completed_summary.contains("1000/1000"));
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn p5_a1_restart_resolves_stale_v11_ready_and_v12_auth_prompts_including_null_and_old_ids()
     {
        let root = std::env::temp_dir().join(format!("nodalstudio-p5-a1-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");
        let repo = "repo-p5-a1";

        let store1 = LocalSnapshotStore::open_path(&database).await.unwrap();
        enable_authorized_auto(&store1, repo, false).await;

        let v11 = store1
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: Some("ms-p5-v11".into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-p5".into(),
                version_label: "V1.1".into(),
                title: "V1.1 Release".into(),
                user_outcome: "CSV export".into(),
                scope: "export.rs".into(),
                exclusions: String::new(),
                predecessor_milestone_id: None,
                key_risks: String::new(),
                delivery_criteria: "ok".into(),
                base_commit: Some("abc".into()),
                commit_policy: "no_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: None,
                tasks: vec![MilestoneTaskInput {
                    task_key: "t1".into(),
                    title: "Export".into(),
                    goal: "Implement export".into(),
                    scope: "export.rs".into(),
                    exclusions: String::new(),
                    required: true,
                    order_index: 1,
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "ok".into(),
                    }],
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();
        let v12 = store1
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: Some("ms-p5-v12".into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-p5".into(),
                version_label: "V1.2".into(),
                title: "V1.2 Release".into(),
                user_outcome: "JSON export".into(),
                scope: "json.rs".into(),
                exclusions: String::new(),
                predecessor_milestone_id: Some(v11.milestone.id.clone()),
                key_risks: String::new(),
                delivery_criteria: "ok".into(),
                base_commit: Some("abc".into()),
                commit_policy: "no_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: None,
                tasks: vec![MilestoneTaskInput {
                    task_key: "t2".into(),
                    title: "JSON".into(),
                    goal: "Implement JSON".into(),
                    scope: "json.rs".into(),
                    exclusions: String::new(),
                    required: true,
                    order_index: 1,
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-02".into(),
                        text: "ok".into(),
                    }],
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();

        // Authorize V1.1, bind & verify artifact -> real `milestone_ready_for_integration` dispatched!
        store1
            .authorize_milestone(&snapshot_store::milestones::AuthorizeMilestoneInput {
                repo_key: repo.into(),
                milestone_id: v11.milestone.id.clone(),
                expected_graph_revision: v11.milestone.graph_revision,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                base_commit: Some("abc".into()),
                commit_policy: Some("no_commit".into()),
                task_keys: None,
            })
            .await
            .unwrap();
        store1
            .bind_milestone_task_execution(
                repo,
                &v11.milestone.id,
                "t1",
                "task-p5-v11",
                1,
                None,
                None,
                None,
                Some("running"),
            )
            .await
            .unwrap();
        let art = store1
            .record_milestone_task_artifact(
                &snapshot_store::milestones::RecordMilestoneArtifactInput {
                    repo_key: repo.into(),
                    milestone_id: v11.milestone.id.clone(),
                    task_key: "t1".into(),
                    task_id: "task-p5-v11".into(),
                    task_revision: 1,
                    plan_id: None,
                    plan_version: None,
                    base_commit: "abc".into(),
                    commit_oid: None,
                    source_fingerprint: "fp-v11".into(),
                    source_worktree_path: None,
                    content_digest: "art-v11".into(),
                    manifest_json: "[]".into(),
                    patch_text: "diff --git a/export.rs b/export.rs\n".into(),
                    dedup_sources: vec![],
                    expected_upstream_digests: BTreeMap::new(),
                },
            )
            .await
            .unwrap();
        drain_outbox_events_core(None, &store1, "p5-a1", Some(repo), 20, &NoModelRunner)
            .await
            .unwrap();
        let snap_ready = build_follow_up_snapshot(&store1, repo).await.unwrap();
        assert!(
            snap_ready
                .active_alerts
                .iter()
                .any(|a| a.trigger_kind == "milestone_ready_for_integration")
        );

        // Emit V1.1 accepted (while V1.2 is still draft) -> dispatches "authorize V1.2" reminder.
        store1
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "milestone",
                object_id: &v11.milestone.id,
                revision: v11.milestone.graph_revision,
                trigger_kind: "milestone_accepted",
                priority: OutboxPriority::Important,
                evidence_digest: "p5-v11-acc",
                scope_json: "{}",
                summary_json: r#"{"versionLabel":"V1.1"}"#,
                root_requirement_id: Some("req-p5"),
                milestone_id: Some(&v11.milestone.id),
                topic: Some("topic-p5"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 2_000,
            })
            .await
            .unwrap();
        // Inject legacy P4 rows with NULL milestone_id and deleted old milestone_id!
        for (mid, dig) in [
            (None, "legacy-null-ready"),
            (Some("ms-deleted-old"), "legacy-old-ready"),
        ] {
            store1
                .emit_lead_outbox_event(&NewLeadOutboxEvent {
                    repo_key: repo,
                    repository_id: None,
                    object_type: "task",
                    object_id: dig,
                    revision: 1,
                    trigger_kind: "milestone_ready_for_integration",
                    priority: OutboxPriority::Important,
                    evidence_digest: dig,
                    scope_json: "{}",
                    summary_json: r#"{"versionLabel":"V1.1"}"#,
                    root_requirement_id: Some("req-p5"),
                    milestone_id: mid,
                    topic: Some("topic-p5"),
                    task_id: None,
                    plan_id: None,
                    plan_version: None,
                    handled_by_rework: false,
                    occurred_at_ms: 2_100,
                })
                .await
                .unwrap();
        }
        // Inject an unresolved critical failure AND an unacknowledged user feedback!
        store1
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-unresolved-fail",
                revision: 1,
                trigger_kind: "step_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "p5-fail-1",
                scope_json: "{}",
                summary_json: r#"{"error":"Real regression still open"}"#,
                root_requirement_id: Some("req-p5-fail"),
                milestone_id: None,
                topic: Some("topic-p5"),
                task_id: Some("task-unresolved-fail"),
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 2_200,
            })
            .await
            .unwrap();
        store1
            .append_product_feedback(&StoredProductFeedback {
                id: "fb-p5-open".into(),
                repo_key: repo.into(),
                task_id: "task-p5-v11".into(),
                task_revision: 1,
                plan_id: None,
                plan_version: None,
                milestone_id: Some(v11.milestone.id.clone()),
                build_id: "build-v11".into(),
                build_digest: "dig-v11".into(),
                head_commit: Some("abc".into()),
                criterion_id: None,
                criterion_digest: None,
                aspect: "ux".into(),
                verdict: "needs_adjustment".into(),
                note: "Button placement needs polish".into(),
                preserve_behavior: false,
                linked_decision_id: None,
                linked_defect_task_id: None,
                evidence_id: None,
                created_at_ms: 2_300,
            })
            .await
            .unwrap();
        drain_outbox_events_core(None, &store1, "p5-a1", Some(repo), 30, &NoModelRunner)
            .await
            .unwrap();

        // Mark V1.1 integrated + independently reviewed + human-accepted, then authorize V1.2!
        let integ_id = "msi-p5-v11";
        store1
            .save_milestone_integration(
                &snapshot_store::milestones::SaveMilestoneIntegrationInput {
                    id: integ_id.into(),
                    repo_key: repo.into(),
                    milestone_id: v11.milestone.id.clone(),
                    milestone_revision: v11.milestone.graph_revision,
                    candidate_digest: "dig-v11".into(),
                    build_id: "build-v11".into(),
                    base_commit: "abc".into(),
                    synthetic_commit_oid: None,
                    worktree_path: None,
                    worktree_identity: None,
                    included_artifact_ids: vec![art.id.clone()],
                    dedup_order: vec!["t1".into()],
                    conflict_paths: vec![],
                    test_status: "passed".into(),
                    test_exit_code: Some(0),
                    test_summary: Some("ok".into()),
                    status: "reviewing".into(),
                    failure_reason: None,
                },
            )
            .await
            .unwrap();
        store1
            .record_milestone_integration_review(
                &snapshot_store::milestones::RecordIntegrationReviewInput {
                    repo_key: repo.into(),
                    milestone_id: v11.milestone.id.clone(),
                    integration_id: integ_id.into(),
                    candidate_digest: "dig-v11".into(),
                    build_id: "build-v11".into(),
                    review_verdict: "APPROVE".into(),
                    review_artifact_id: "rev-art-p5-v11".into(),
                    review_summary: "Independent review passed.".into(),
                },
            )
            .await
            .unwrap();
        drain_outbox_events_core(None, &store1, "p5-a1", Some(repo), 20, &NoModelRunner)
            .await
            .unwrap();
        store1
            .record_milestone_human_experience(
                &snapshot_store::milestones::RecordHumanExperienceInput {
                    repo_key: repo.into(),
                    milestone_id: v11.milestone.id.clone(),
                    status: "accepted".into(),
                    note: Some("Verified V1.1 locally in P5 restart regression test.".into()),
                    expected_integration_id: integ_id.into(),
                    expected_build_id: "build-v11".into(),
                    expected_candidate_digest: "dig-v11".into(),
                    expected_milestone_revision: v11.milestone.graph_revision,
                },
            )
            .await
            .unwrap();
        drain_outbox_events_core(None, &store1, "p5-a1", Some(repo), 20, &NoModelRunner)
            .await
            .unwrap();
        store1
            .authorize_milestone(&snapshot_store::milestones::AuthorizeMilestoneInput {
                repo_key: repo.into(),
                milestone_id: v12.milestone.id.clone(),
                expected_graph_revision: v12.milestone.graph_revision,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                base_commit: Some("abc".into()),
                commit_policy: Some("no_commit".into()),
                task_keys: None,
            })
            .await
            .unwrap();

        // Out-of-order stale ready replay after V1.1 passed & V1.2 authorized MUST NOT produce new alert!
        store1
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "milestone",
                object_id: &v11.milestone.id,
                revision: v11.milestone.graph_revision,
                trigger_kind: "milestone_ready_for_integration",
                priority: OutboxPriority::Important,
                evidence_digest: "p5-stale-ready-replay",
                scope_json: "{}",
                summary_json: r#"{"versionLabel":"V1.1"}"#,
                root_requirement_id: Some("req-p5"),
                milestone_id: Some(&v11.milestone.id),
                topic: Some("topic-p5"),
                task_id: None,
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 1_500,
            })
            .await
            .unwrap();
        drain_outbox_events_core(None, &store1, "p5-a1", Some(repo), 20, &NoModelRunner)
            .await
            .unwrap();

        // Simulate full application RESTART by closing and reopening SQLite!
        store1.close().await;
        let store2 = LocalSnapshotStore::open_path(&database).await.unwrap();
        let snap_restarted = build_follow_up_snapshot(&store2, repo).await.unwrap();

        // 1. ZERO stale milestone ready/integration/authorize-V1.2 alerts (even NULL/old ID rows)!
        assert!(!snap_restarted.active_alerts.iter().any(|a| {
            matches!(
                a.trigger_kind.as_str(),
                "milestone_ready_for_integration"
                    | "milestone_integration_passed"
                    | "milestone_accepted"
            )
        }));
        // 2. Unresolved critical failure & unacknowledged user feedback STAY visible!
        assert!(
            snap_restarted
                .active_alerts
                .iter()
                .any(|a| a.trigger_kind == "step_failed")
        );
        let fb_alert = snap_restarted
            .active_alerts
            .iter()
            .find(|a| a.trigger_kind == "product_feedback")
            .unwrap();
        // 3. Historical dispatches are preserved (not deleted) AND marked in resolved_dispatch_reasons!
        let historical_ready = snap_restarted
            .topic_dispatches
            .iter()
            .find(|d| d.trigger_kind == "milestone_ready_for_integration")
            .unwrap();
        assert!(
            snap_restarted
                .resolved_dispatch_reasons
                .contains_key(&historical_ready.dispatch_key)
        );
        let historical_acc = snap_restarted
            .topic_dispatches
            .iter()
            .find(|d| d.trigger_kind == "milestone_accepted")
            .unwrap();
        assert_eq!(
            snap_restarted
                .resolved_dispatch_reasons
                .get(&historical_acc.dispatch_key)
                .map(String::as_str),
            Some("successor_authorized_or_none")
        );
        // 4. Main topic summaries never carry stale "authorize V1.2" or "ready for integration" prompts!
        for summary in &snap_restarted.topic_summaries {
            assert!(
                !summary
                    .decision_needed
                    .as_deref()
                    .unwrap_or("")
                    .contains("authorize V1.2")
            );
            assert!(
                !summary
                    .next_step
                    .contains("Run isolated milestone integration")
            );
        }

        // 5. Acknowledging feedback persists across a SECOND restart (never reappears!).
        assert!(
            store2
                .acknowledge_lead_assessment_alert(repo, &fb_alert.assessment_id)
                .await
                .unwrap()
        );
        store2.close().await;
        let store3 = LocalSnapshotStore::open_path(&database).await.unwrap();
        let snap_after_ack = build_follow_up_snapshot(&store3, repo).await.unwrap();
        assert!(
            !snap_after_ack
                .active_alerts
                .iter()
                .any(|a| a.trigger_kind == "product_feedback")
        );
        assert!(
            snap_after_ack
                .active_alerts
                .iter()
                .any(|a| a.trigger_kind == "step_failed")
        );
        store3.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn p5_a1_evidence_lost_invalidated_integration_surfaces_reverify_and_resolves_stale_ready_and_accepted()
     {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-p5-evidence-lost";
        enable_authorized_auto(&store, repo, false).await;

        let v11 = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: Some("ms-ev-v11".into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-ev".into(),
                version_label: "V1.1".into(),
                title: "V1.1 Evidence Test".into(),
                user_outcome: "CSV export".into(),
                scope: "export.rs".into(),
                exclusions: String::new(),
                predecessor_milestone_id: None,
                key_risks: String::new(),
                delivery_criteria: "ok".into(),
                base_commit: Some("abc".into()),
                commit_policy: "no_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: None,
                tasks: vec![MilestoneTaskInput {
                    task_key: "t1".into(),
                    title: "Export".into(),
                    goal: "Implement export".into(),
                    scope: "export.rs".into(),
                    exclusions: String::new(),
                    required: true,
                    order_index: 1,
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "ok".into(),
                    }],
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();
        let v12 = store
            .save_milestone_draft(&SaveMilestoneDraftInput {
                id: Some("ms-ev-v12".into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-ev".into(),
                version_label: "V1.2".into(),
                title: "V1.2 Follow-up".into(),
                user_outcome: "JSON export".into(),
                scope: "json.rs".into(),
                exclusions: String::new(),
                predecessor_milestone_id: Some(v11.milestone.id.clone()),
                key_risks: String::new(),
                delivery_criteria: "ok".into(),
                base_commit: Some("abc".into()),
                commit_policy: "no_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: None,
                tasks: vec![MilestoneTaskInput {
                    task_key: "t2".into(),
                    title: "JSON".into(),
                    goal: "Implement JSON".into(),
                    scope: "json.rs".into(),
                    exclusions: String::new(),
                    required: true,
                    order_index: 1,
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-02".into(),
                        text: "ok".into(),
                    }],
                }],
                dependencies: vec![],
            })
            .await
            .unwrap();

        // Authorize V1.1, record artifact, integrate, approve review, accept, then authorize V1.2.
        store
            .authorize_milestone(&snapshot_store::milestones::AuthorizeMilestoneInput {
                repo_key: repo.into(),
                milestone_id: v11.milestone.id.clone(),
                expected_graph_revision: v11.milestone.graph_revision,
                authorized_turn_id: None,
                level: "L3".into(),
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
                &v11.milestone.id,
                "t1",
                "task-ev-v11",
                1,
                None,
                None,
                None,
                Some("running"),
            )
            .await
            .unwrap();
        let art = store
            .record_milestone_task_artifact(
                &snapshot_store::milestones::RecordMilestoneArtifactInput {
                    repo_key: repo.into(),
                    milestone_id: v11.milestone.id.clone(),
                    task_key: "t1".into(),
                    task_id: "task-ev-v11".into(),
                    task_revision: 1,
                    plan_id: None,
                    plan_version: None,
                    base_commit: "abc".into(),
                    commit_oid: None,
                    source_fingerprint: "fp-ev-v11".into(),
                    source_worktree_path: None,
                    content_digest: "art-ev-v11".into(),
                    manifest_json: "[]".into(),
                    patch_text: "diff --git a/export.rs b/export.rs\n".into(),
                    dedup_sources: vec![],
                    expected_upstream_digests: BTreeMap::new(),
                },
            )
            .await
            .unwrap();
        let integ_id = "msi-ev-v11";
        store
            .save_milestone_integration(
                &snapshot_store::milestones::SaveMilestoneIntegrationInput {
                    id: integ_id.into(),
                    repo_key: repo.into(),
                    milestone_id: v11.milestone.id.clone(),
                    milestone_revision: v11.milestone.graph_revision,
                    candidate_digest: "dig-ev-v11".into(),
                    build_id: "build-ev-v11".into(),
                    base_commit: "abc".into(),
                    synthetic_commit_oid: None,
                    worktree_path: None,
                    worktree_identity: None,
                    included_artifact_ids: vec![art.id.clone()],
                    dedup_order: vec!["t1".into()],
                    conflict_paths: vec![],
                    test_status: "passed".into(),
                    test_exit_code: Some(0),
                    test_summary: Some("ok".into()),
                    status: "reviewing".into(),
                    failure_reason: None,
                },
            )
            .await
            .unwrap();
        store
            .record_milestone_integration_review(
                &snapshot_store::milestones::RecordIntegrationReviewInput {
                    repo_key: repo.into(),
                    milestone_id: v11.milestone.id.clone(),
                    integration_id: integ_id.into(),
                    candidate_digest: "dig-ev-v11".into(),
                    build_id: "build-ev-v11".into(),
                    review_verdict: "APPROVE".into(),
                    review_artifact_id: "rev-ev-v11".into(),
                    review_summary: "Approved.".into(),
                },
            )
            .await
            .unwrap();
        store
            .record_milestone_human_experience(
                &snapshot_store::milestones::RecordHumanExperienceInput {
                    repo_key: repo.into(),
                    milestone_id: v11.milestone.id.clone(),
                    status: "accepted".into(),
                    note: Some("Verified V1.1 before controlled evidence loss.".into()),
                    expected_integration_id: integ_id.into(),
                    expected_build_id: "build-ev-v11".into(),
                    expected_candidate_digest: "dig-ev-v11".into(),
                    expected_milestone_revision: v11.milestone.graph_revision,
                },
            )
            .await
            .unwrap();
        drain_outbox_events_core(None, &store, "p5-ev", Some(repo), 30, &NoModelRunner)
            .await
            .unwrap();
        store
            .authorize_milestone(&snapshot_store::milestones::AuthorizeMilestoneInput {
                repo_key: repo.into(),
                milestone_id: v12.milestone.id.clone(),
                expected_graph_revision: v12.milestone.graph_revision,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                base_commit: Some("abc".into()),
                commit_policy: Some("no_commit".into()),
                task_keys: None,
            })
            .await
            .unwrap();

        // Simulate real preview DB condition: controlled evidence missing on disk invalidates
        // V1.1's integration and reverts human_experience_status back to `pending` while required
        // tasks remain verified and V1.2 is authorized.
        store
            .invalidate_milestone_integration(
                repo,
                &v11.milestone.id,
                integ_id,
                "integration_evidence_lost::Required milestone integration evidence was lost: artifact_missing_on_disk",
            )
            .await
            .unwrap();

        let snap = build_follow_up_snapshot(&store, repo).await.unwrap();

        // 1. Old `milestone_ready_for_integration` MUST NOT prompt simple integration!
        assert!(
            !snap
                .active_alerts
                .iter()
                .any(|a| a.trigger_kind == "milestone_ready_for_integration")
        );
        // 2. Old `milestone_accepted` MUST NOT claim V1.1 is still accepted or ask to authorize V1.2!
        assert!(
            !snap
                .active_alerts
                .iter()
                .any(|a| a.trigger_kind == "milestone_accepted")
        );
        // 3. Authoritative active evidence-invalidated alert & summary MUST surface re-verification!
        let ev_alert = snap
            .active_alerts
            .iter()
            .find(|a| {
                a.milestone_id.as_deref() == Some(v11.milestone.id.as_str())
                    && a.trigger_kind == "milestone_integration_failed"
            })
            .expect("must surface active evidence-invalidated alert for V1.1");
        assert_eq!(ev_alert.severity, "critical");
        assert_eq!(ev_alert.alert_kind, "live_evidence_invalidated");
        assert!(!ev_alert.acknowledgeable);
        assert_eq!(ev_alert.version_label.as_deref(), Some("V1.1"));
        assert_eq!(
            ev_alert.evidence_reason_code.as_deref(),
            Some("artifact_missing_on_disk")
        );
        assert!(ev_alert.conclusion.contains("artifact_missing_on_disk"));
        assert!(ev_alert.next_step.contains("Milestone Planner"));

        let v11_summary = snap
            .topic_summaries
            .iter()
            .find(|s| s.milestone_id.as_deref() == Some(v11.milestone.id.as_str()))
            .expect("must include V1.1 summary");
        assert!(!v11_summary.historical);
        assert_eq!(v11_summary.trigger_kind, "milestone_integration_failed");
        assert!(!v11_summary.conclusion.contains("is accepted"));
        assert!(!v11_summary.next_step.contains("authorize V1.2"));

        // 4. Historical ready/accepted dispatches are marked resolved with no stale prompts.
        for d in &snap.topic_dispatches {
            if matches!(
                d.trigger_kind.as_str(),
                "milestone_ready_for_integration"
                    | "milestone_integration_passed"
                    | "milestone_accepted"
            ) {
                assert!(snap.resolved_dispatch_reasons.contains_key(&d.dispatch_key));
            }
        }
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn p5_a1_successor_v12_authorized_with_v13_draft_and_v110_token_boundary_and_multi_topic_alert_isolation()
     {
        // 1. Token boundary matcher must NEVER match V1.1 inside V1.10 or V1.1.2!
        assert!(!contains_exact_version_token("V1.10 is ready", "V1.1"));
        assert!(!contains_exact_version_token("V1.1.2 is ready", "V1.1"));
        assert!(contains_exact_version_token("V1.1 is ready", "V1.1"));
        assert!(contains_exact_version_token("Authorize V1.1.", "V1.1"));

        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let repo = "repo-p5-multi";
        enable_authorized_auto(&store, repo, false).await;

        let make_ms =
            |id: &str, ver: &str, pred: Option<String>, task_key: &str| SaveMilestoneDraftInput {
                id: Some(id.into()),
                repo_key: repo.into(),
                repository_id: None,
                parent_topic: "topic-chain".into(),
                version_label: ver.into(),
                title: format!("{ver} Release"),
                user_outcome: format!("{ver} outcome"),
                scope: "src/lib.rs".into(),
                exclusions: String::new(),
                predecessor_milestone_id: pred,
                key_risks: String::new(),
                delivery_criteria: "ok".into(),
                base_commit: Some("abc".into()),
                commit_policy: "no_commit".into(),
                requires_human_experience: true,
                expected_graph_revision: None,
                tasks: vec![MilestoneTaskInput {
                    task_key: task_key.into(),
                    title: format!("Task {ver}"),
                    goal: "Work".into(),
                    scope: "src/lib.rs".into(),
                    exclusions: String::new(),
                    required: true,
                    order_index: 1,
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "ok".into(),
                    }],
                }],
                dependencies: vec![],
            };

        let v11 = store
            .save_milestone_draft(&make_ms("ms-chain-v11", "V1.1", None, "t1"))
            .await
            .unwrap();
        let v12 = store
            .save_milestone_draft(&make_ms(
                "ms-chain-v12",
                "V1.2",
                Some(v11.milestone.id.clone()),
                "t2",
            ))
            .await
            .unwrap();
        let _v13_draft = store
            .save_milestone_draft(&make_ms(
                "ms-chain-v13",
                "V1.3",
                Some(v12.milestone.id.clone()),
                "t3",
            ))
            .await
            .unwrap();

        // Authorize V1.1, accept V1.1, AND authorize V1.2 (while V1.3 remains draft!).
        store
            .authorize_milestone(&snapshot_store::milestones::AuthorizeMilestoneInput {
                repo_key: repo.into(),
                milestone_id: v11.milestone.id.clone(),
                expected_graph_revision: v11.milestone.graph_revision,
                authorized_turn_id: None,
                level: "L3".into(),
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
                &v11.milestone.id,
                "t1",
                "task-chain-v11",
                1,
                None,
                None,
                None,
                Some("running"),
            )
            .await
            .unwrap();
        let art = store
            .record_milestone_task_artifact(
                &snapshot_store::milestones::RecordMilestoneArtifactInput {
                    repo_key: repo.into(),
                    milestone_id: v11.milestone.id.clone(),
                    task_key: "t1".into(),
                    task_id: "task-chain-v11".into(),
                    task_revision: 1,
                    plan_id: None,
                    plan_version: None,
                    base_commit: "abc".into(),
                    commit_oid: None,
                    source_fingerprint: "fp-chain-v11".into(),
                    source_worktree_path: None,
                    content_digest: "art-chain-v11".into(),
                    manifest_json: "[]".into(),
                    patch_text: "diff --git a/a.rs b/a.rs\n".into(),
                    dedup_sources: vec![],
                    expected_upstream_digests: BTreeMap::new(),
                },
            )
            .await
            .unwrap();
        let integ_id = "msi-chain-v11";
        store
            .save_milestone_integration(
                &snapshot_store::milestones::SaveMilestoneIntegrationInput {
                    id: integ_id.into(),
                    repo_key: repo.into(),
                    milestone_id: v11.milestone.id.clone(),
                    milestone_revision: v11.milestone.graph_revision,
                    candidate_digest: "dig-chain-v11".into(),
                    build_id: "build-chain-v11".into(),
                    base_commit: "abc".into(),
                    synthetic_commit_oid: None,
                    worktree_path: None,
                    worktree_identity: None,
                    included_artifact_ids: vec![art.id.clone()],
                    dedup_order: vec!["t1".into()],
                    conflict_paths: vec![],
                    test_status: "passed".into(),
                    test_exit_code: Some(0),
                    test_summary: Some("ok".into()),
                    status: "reviewing".into(),
                    failure_reason: None,
                },
            )
            .await
            .unwrap();
        store
            .record_milestone_integration_review(
                &snapshot_store::milestones::RecordIntegrationReviewInput {
                    repo_key: repo.into(),
                    milestone_id: v11.milestone.id.clone(),
                    integration_id: integ_id.into(),
                    candidate_digest: "dig-chain-v11".into(),
                    build_id: "build-chain-v11".into(),
                    review_verdict: "APPROVE".into(),
                    review_artifact_id: "rev-chain-v11".into(),
                    review_summary: "Approved.".into(),
                },
            )
            .await
            .unwrap();
        store
            .record_milestone_human_experience(
                &snapshot_store::milestones::RecordHumanExperienceInput {
                    repo_key: repo.into(),
                    milestone_id: v11.milestone.id.clone(),
                    status: "accepted".into(),
                    note: Some("Verified V1.1 with V1.2+V1.3 chain.".into()),
                    expected_integration_id: integ_id.into(),
                    expected_build_id: "build-chain-v11".into(),
                    expected_candidate_digest: "dig-chain-v11".into(),
                    expected_milestone_revision: v11.milestone.graph_revision,
                },
            )
            .await
            .unwrap();
        drain_outbox_events_core(None, &store, "p5-multi", Some(repo), 30, &NoModelRunner)
            .await
            .unwrap();
        store
            .authorize_milestone(&snapshot_store::milestones::AuthorizeMilestoneInput {
                repo_key: repo.into(),
                milestone_id: v12.milestone.id.clone(),
                expected_graph_revision: v12.milestone.graph_revision,
                authorized_turn_id: None,
                level: "L3".into(),
                policy_revision: 0,
                budget: 2,
                collaboration_json: None,
                base_commit: Some("abc".into()),
                commit_policy: Some("no_commit".into()),
                task_keys: None,
            })
            .await
            .unwrap();

        // Emit 9 noisy critical alerts on topic-noisy AND 1 valid alert on topic-quiet:
        // topic-noisy MUST NOT crowd out topic-quiet's alert!
        for i in 0_i64..9 {
            let obj = format!("task-noisy-{i}");
            let dig = format!("dig-noisy-{i}");
            store
                .emit_lead_outbox_event(&NewLeadOutboxEvent {
                    repo_key: repo,
                    repository_id: None,
                    object_type: "task",
                    object_id: &obj,
                    revision: 1,
                    trigger_kind: "step_failed",
                    priority: OutboxPriority::Critical,
                    evidence_digest: &dig,
                    scope_json: "{}",
                    summary_json: r#"{"error":"noisy failure"}"#,
                    root_requirement_id: Some("req-noisy"),
                    milestone_id: None,
                    topic: Some("topic-noisy"),
                    task_id: Some(&obj),
                    plan_id: None,
                    plan_version: None,
                    handled_by_rework: false,
                    occurred_at_ms: 5_000 + i,
                })
                .await
                .unwrap();
        }
        store
            .emit_lead_outbox_event(&NewLeadOutboxEvent {
                repo_key: repo,
                repository_id: None,
                object_type: "task",
                object_id: "task-quiet-1",
                revision: 1,
                trigger_kind: "step_failed",
                priority: OutboxPriority::Critical,
                evidence_digest: "dig-quiet-1",
                scope_json: "{}",
                summary_json: r#"{"error":"quiet topic failure"}"#,
                root_requirement_id: Some("req-quiet"),
                milestone_id: None,
                topic: Some("topic-quiet"),
                task_id: Some("task-quiet-1"),
                plan_id: None,
                plan_version: None,
                handled_by_rework: false,
                occurred_at_ms: 4_000,
            })
            .await
            .unwrap();
        drain_outbox_events_core(None, &store, "p5-multi", Some(repo), 30, &NoModelRunner)
            .await
            .unwrap();

        let snap = build_follow_up_snapshot(&store, repo).await.unwrap();
        // V1.2 is already authorized -> V1.1 accepted prompt MUST be resolved even though V1.3 is draft!
        assert!(
            !snap
                .active_alerts
                .iter()
                .any(|a| a.trigger_kind == "milestone_accepted")
        );
        // Quiet topic's alert MUST survive even though topic-noisy emitted 9 newer alerts!
        assert!(
            snap.active_alerts
                .iter()
                .any(|a| a.topic.as_deref() == Some("topic-quiet"))
        );
    }
}
