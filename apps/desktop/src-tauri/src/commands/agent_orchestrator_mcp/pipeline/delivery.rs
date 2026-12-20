//! Delivery evidence for the current approved task revision and checkout.

use std::{collections::HashMap, path::Path};

use serde::{Deserialize, Serialize};
use snapshot_store::pipeline_store::{PipelinePlan, PipelineRun, PipelineRunState};
use tauri::{AppHandle, State};

use super::{
    AppState, ExecutionConfig, TEST_STEP_ID,
    adapters::default_vault_root,
    adjudication::{UnifiedDeliveryVerdict, VerdictStatus, compute_delivery_verdict},
    checkout_identity, safe_store_error, task_binding, verify_project,
};
use crate::commands::agent_orchestrator_mcp::{
    OrchestratorArtifact, OrchestratorPlan, StepExecutionMode, WorkspaceFingerprint,
    compute_workspace_fingerprint, is_independent_verifier, plan_workspace_changed,
};

const MAX_REWORK_LOG_CHARS: usize = 2400;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Phase {
    Waiting,
    Blocked,
    Cancelled,
    NeedsChanges,
    Stale,
    Verified,
    ReadyForPr,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StepResult {
    head_commit: Option<String>,
    after_fingerprint: Option<String>,
    specialist_verdict: Option<String>,
    local_test: Option<LocalProof>,
    #[serde(default)]
    verification: serde_json::Value,
    artifact_id: Option<String>,
    error: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalProof {
    exit_code: Option<i32>,
    passed: bool,
}

// Only the independent reviewer's numbered observations map to task
// criteria. Project-wide tests and human approvals cannot establish coverage.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CriterionReview {
    head_commit: Option<String>,
    fingerprint: Option<String>,
    passed: Vec<usize>,
    failed: Vec<usize>,
}

fn criterion_review(
    proof: &StepResult,
    state: PipelineRunState,
    current_step: bool,
) -> Option<CriterionReview> {
    let v = &proof.verification;
    let indices =
        |key: &str| serde_json::from_value::<Vec<usize>>(v[key].clone()).unwrap_or_default();
    let mut passed = Vec::new();
    let mut failed = Vec::new();
    match (state, proof.specialist_verdict.as_deref()) {
        (PipelineRunState::Completed, Some("APPROVE"))
            if current_step
                && v["classification"] == "reviewed"
                && indices("rejected").is_empty() =>
        {
            passed = indices("covered");
        }
        // Partial observations affect individual rows only. verify_current still
        // requires an independent, completed review covering the entire goal.
        (PipelineRunState::Blocked, Some("APPROVE"))
            if current_step
                && v["observed"] == true
                && v["classification"] == "missing_evidence"
                && indices("rejected").is_empty() =>
        {
            passed = indices("covered");
        }
        (PipelineRunState::Failed, Some("REQUEST_CHANGES"))
            if current_step && v["observed"] == true =>
        {
            failed = indices("rejected");
            if !failed.is_empty() {
                passed = indices("covered");
                passed.retain(|index| !failed.contains(index));
            }
        }
        _ => return None,
    }
    (!passed.is_empty() || !failed.is_empty()).then(|| CriterionReview {
        head_commit: proof.head_commit.clone(),
        fingerprint: proof.after_fingerprint.clone(),
        passed,
        failed,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HandoffStep {
    run_id: String,
    step_id: String,
    title: String,
    state: PipelineRunState,
    artifact_id: Option<String>,
    exit_code: Option<i32>,
    verdict: Option<String>,
    detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    review: Option<CriterionReview>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PipelineHandoff {
    task_revision: u64,
    task_id: String,
    repo_key: String,
    worktree_path: String,
    task_goal: Option<String>,
    plan_id: String,
    plan_version: i64,
    phase: Phase,
    checkout: WorkspaceFingerprint,
    branch: Option<String>,
    head_sha: Option<String>,
    criteria: Vec<String>,
    steps: Vec<HandoffStep>,
    local_test_required: bool,
    policy: Option<snapshot_store::pipeline_store::PipelinePolicy>,
    autonomy: super::AutonomyLevel,
    test_command: Option<snapshot_store::pipeline_store::PipelineTestCommand>,
    project_status: String,
    goal_verified: bool,
    task_cancelled: bool,
    starts: i64,
    corrections: i64,
    verdict: UnifiedDeliveryVerdict,
}

impl PipelineHandoff {
    pub(super) fn verifies_merge(
        &self,
        proof: &snapshot_store::pipeline_store::PipelineMerge,
    ) -> bool {
        i64::try_from(self.task_revision).ok() == Some(proof.task_revision)
            && self.phase == Phase::ReadyForPr
            && self.verdict.can_create_pr
            && self.verdict.overall_status == VerdictStatus::Passed
            && !self.verdict.legacy_record_needs_reverification
            && self.plan_id == proof.plan_id
            && self.plan_version == proof.plan_version
            && self.head_sha.as_ref() == Some(&proof.head_sha)
    }
}

pub(super) async fn inspect_branch_state(
    submission: &PipelinePlan,
    checkout: &WorkspaceFingerprint,
) -> Result<Option<(String, String)>, String> {
    inspect_branch(submission, checkout).await
}

pub(super) fn latest_runs_map<'a>(
    runs: &'a [PipelineRun],
    submission: &PipelinePlan,
) -> HashMap<&'a str, &'a PipelineRun> {
    latest_runs(runs, submission)
}

pub(super) fn assess_delivery_state(
    plan: &OrchestratorPlan,
    submission: &PipelinePlan,
    runs: &HashMap<&str, &PipelineRun>,
    checkout: &WorkspaceFingerprint,
    task_changed: bool,
    local_test_required: bool,
    can_publish_branch: bool,
) -> Phase {
    assess_delivery(
        plan,
        submission,
        runs,
        checkout,
        task_changed,
        local_test_required,
        can_publish_branch,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn verify_current_state(
    plan: &OrchestratorPlan,
    submission: &PipelinePlan,
    config: &ExecutionConfig,
    checkout: &WorkspaceFingerprint,
    runs: &HashMap<&str, &PipelineRun>,
    revision: u64,
    phase: Phase,
    task_cancelled: bool,
) -> (Phase, bool, String) {
    verify_current(
        plan,
        submission,
        config,
        checkout,
        runs,
        revision,
        phase,
        task_cancelled,
    )
}

fn latest_runs<'a>(
    runs: &'a [PipelineRun],
    submission: &PipelinePlan,
) -> HashMap<&'a str, &'a PipelineRun> {
    let mut latest: HashMap<_, &PipelineRun> = HashMap::new();
    for run in runs.iter().filter(|run| {
        run.plan_id == submission.plan_id && run.plan_version == submission.plan_version
    }) {
        let current = latest.entry(run.step_id.as_str()).or_insert(run);
        if current.attempt < run.attempt {
            *current = run;
        }
    }
    latest
}

fn result(run: &PipelineRun) -> Option<StepResult> {
    serde_json::from_str(run.result_json.as_deref()?).ok()
}

fn bound_to_checkout(result: &StepResult, checkout: &WorkspaceFingerprint) -> bool {
    checkout.head_commit.is_some()
        && result.head_commit == checkout.head_commit
        && result.after_fingerprint.as_deref() == Some(checkout.fingerprint.as_str())
}

async fn inspect_branch(
    submission: &PipelinePlan,
    checkout: &WorkspaceFingerprint,
) -> Result<Option<(String, String)>, String> {
    let worktree_path = submission.worktree_path.clone();
    let expected_head = checkout.head_commit.clone();
    tokio::task::spawn_blocking(move || {
        let repo = super::open_agent_checkout(Path::new(&worktree_path)).ok()?;
        matching_branch(&repo, expected_head.as_deref())
    })
    .await
    .map_err(|_| "worktree_changed::The task branch couldn't be inspected.".to_owned())
}

fn matching_branch(
    repo: &git2::Repository,
    checkout_head: Option<&str>,
) -> Option<(String, String)> {
    // Fingerprints and existing run evidence use Git's abbreviated HEAD. Resolve
    // it unambiguously before comparing the object ID or sending it to GitHub.
    let verified = repo
        .find_object_by_prefix(checkout_head?, Some(git2::ObjectType::Commit))
        .ok()?;
    let head = repo.head().ok()?;
    if !head.is_branch() || head.target()? != verified.id() {
        return None;
    }
    Some((head.shorthand().ok()?.to_owned(), verified.id().to_string()))
}

fn assess_delivery(
    plan: &OrchestratorPlan,
    submission: &PipelinePlan,
    runs: &HashMap<&str, &PipelineRun>,
    checkout: &WorkspaceFingerprint,
    task_changed: bool,
    local_test_required: bool,
    can_publish_branch: bool,
) -> Phase {
    if task_changed
        || !plan.approved
        || plan.approved_version != Some(plan.version)
        || i64::try_from(plan.version).ok() != Some(submission.plan_version)
    {
        return Phase::Stale;
    }
    if runs
        .values()
        .any(|run| run.state == PipelineRunState::Failed)
    {
        return Phase::NeedsChanges;
    }
    if runs
        .values()
        .any(|run| run.state == PipelineRunState::Blocked)
    {
        return Phase::Blocked;
    }
    if runs
        .values()
        .any(|run| run.state == PipelineRunState::Cancelled)
    {
        return Phase::Cancelled;
    }
    if plan.steps.is_empty()
        || plan.steps.iter().any(|step| {
            runs.get(step.id.as_str())
                .is_none_or(|run| run.state != PipelineRunState::Completed)
        })
    {
        return Phase::Waiting;
    }
    if checkout.fingerprint == "unavailable"
        || plan_workspace_changed(plan, checkout)
        || checkout.head_commit.is_none()
    {
        return Phase::Stale;
    }
    let mut review_current = false;
    let mut local_test_current = false;
    for step in &plan.steps {
        let report = runs.get(step.id.as_str()).and_then(|run| result(run));
        if step.mode == StepExecutionMode::ReadOnly
            && is_independent_verifier(
                &step.assignee_role_id,
                &plan.steps,
                &plan.workspace_writer_role_ids,
            )
            && report.as_ref().is_some_and(|report| {
                report.specialist_verdict.as_deref() == Some("APPROVE")
                    && bound_to_checkout(report, checkout)
            })
        {
            review_current = true;
        }
        if step.id == TEST_STEP_ID
            && report.as_ref().is_some_and(|report| {
                bound_to_checkout(report, checkout)
                    && report
                        .local_test
                        .is_some_and(|proof| proof.passed && proof.exit_code == Some(0))
            })
        {
            local_test_current = true;
        }
    }
    let has_writes = !plan.workspace_writer_role_ids.is_empty()
        || plan
            .steps
            .iter()
            .any(|step| step.mode == StepExecutionMode::Write);
    if runs
        .get(TEST_STEP_ID)
        .and_then(|r| result(r))
        .is_some_and(|r| r.verification["classification"] == "existing")
    {
        return Phase::Blocked;
    }
    if (has_writes && !review_current) || (local_test_required && !local_test_current) {
        return Phase::Stale;
    }
    if can_publish_branch && checkout.dirty_files.is_empty() {
        Phase::ReadyForPr
    } else {
        Phase::Verified
    }
}

pub(super) fn tail(text: &str) -> String {
    // Redact before taking a suffix. Cutting first can remove a credential's key.
    let text = crate::commands::agent_handoffs::redact(text);
    let start = text
        .char_indices()
        .rev()
        .nth(MAX_REWORK_LOG_CHARS)
        .map_or(0, |(offset, ch)| offset + ch.len_utf8());
    text[start..].trim().to_owned()
}

#[tauri::command]
#[allow(clippy::too_many_lines)]
pub(crate) async fn get_agent_pipeline_handoff(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    task_id: String,
) -> Result<Option<PipelineHandoff>, String> {
    verify_project(&app, &project_path, &repo_key)?;
    let store = &app_state.store;
    let Some(submission) = store
        .latest_pipeline_plan_for_task(&repo_key, &task_id)
        .await
        .map_err(safe_store_error)?
    else {
        return Ok(None);
    };
    let identity = checkout_identity(
        &app,
        &project_path,
        &repo_key,
        Path::new(&submission.worktree_path),
    )
    .await?;
    if identity != submission.worktree_identity {
        return Err("worktree_changed::The task worktree has been replaced.".into());
    }
    let task = task_binding(store, &submission, true).await?;
    let config: ExecutionConfig = serde_json::from_str(&submission.execution_json)
        .map_err(|_| "The saved execution configuration is invalid.")?;
    let Some(plan) = store
        .get_orchestrator_plan(&submission.plan_id)
        .await
        .map_err(safe_store_error)?
        .and_then(|row| serde_json::from_str::<OrchestratorPlan>(&row.payload_json).ok())
    else {
        return Ok(None);
    };
    let checkout = compute_workspace_fingerprint(&submission.worktree_path).await;
    let branch_head = inspect_branch(&submission, &checkout).await?;
    let runs = store
        .pipeline_submission_runs(&submission)
        .await
        .map_err(safe_store_error)?;
    let runs = latest_runs(&runs, &submission);
    let local_test_required =
        config.test_command.is_some() && plan.steps.iter().any(|step| step.id == TEST_STEP_ID);
    let phase = assess_delivery(
        &plan,
        &submission,
        &runs,
        &checkout,
        task.revision != config.task_revision,
        local_test_required,
        task.github_issue() && branch_head.is_some(),
    );
    let (starts, corrections, task_cancelled) = store
        .pipeline_usage(&submission)
        .await
        .map_err(safe_store_error)?;
    let (phase, goal_verified, project_status) = verify_current(
        &plan,
        &submission,
        &config,
        &checkout,
        &runs,
        task.revision,
        phase,
        task_cancelled,
    );
    let verdict = compute_delivery_verdict(
        store,
        &default_vault_root(),
        &plan,
        &submission,
        &config,
        &checkout,
        &runs,
        task.revision,
        phase,
        goal_verified,
        &project_status,
        task_cancelled,
    )
    .await;
    let steps = handoff_steps(store, &plan, &submission, &runs).await?;
    let (branch, head_sha) =
        branch_head.map_or((None, None), |(branch, sha)| (Some(branch), Some(sha)));
    Ok(Some(PipelineHandoff {
        task_revision: config.task_revision,
        repo_key: submission.repo_key.clone(),
        task_id: submission.task_id.clone(),
        worktree_path: submission.worktree_path.clone(),
        task_goal: config.task_goal.clone(),
        plan_id: submission.plan_id,
        plan_version: submission.plan_version,
        phase,
        checkout,
        branch,
        head_sha,
        criteria: if config.strict() {
            config.criteria
        } else {
            plan.acceptance_criteria
        },
        policy: config.policy,
        autonomy: plan.autonomy_level,
        test_command: config.test_command,
        project_status,
        goal_verified,
        task_cancelled,
        starts,
        corrections,
        steps,
        local_test_required,
        verdict,
    }))
}

fn failed_project_classification(
    step: &super::super::OrchestratorPlanStep,
    runs: &HashMap<&str, &PipelineRun>,
    checkout: &WorkspaceFingerprint,
    fresh: bool,
) -> Option<&'static str> {
    let run = runs.get(step.id.as_str())?;
    let proof = result(run)?;
    let failed_or_blocked = matches!(
        (run.state, step.state.as_str()),
        (PipelineRunState::Failed, "failed") | (PipelineRunState::Blocked, "blocked")
    );
    if !(fresh
        && failed_or_blocked
        && !step.stale
        && !step.contract_violation
        && step.artifact_id.is_some()
        && proof.artifact_id == step.artifact_id
        && bound_to_checkout(&proof, checkout))
    {
        return None;
    }
    // Only surface explicit non-passing failure classifications; a failed/blocked run
    // can never grant "passed".
    match proof.verification["classification"].as_str()? {
        "regression" => Some("regression"),
        "mixed" => Some("mixed"),
        "existing" => Some("existing"),
        "unstable" => Some("unstable"),
        "baseline_failure" => Some("baseline_failure"),
        "environment" => Some("environment"),
        "incomplete" => Some("incomplete"),
        "uncertain" => Some("uncertain"),
        _ => None,
    }
}

fn expected_engineering_criteria(config: &ExecutionConfig) -> usize {
    if config.criterion_rules.is_empty() {
        config.criteria.len()
    } else {
        config
            .criterion_rules
            .iter()
            .filter(|r| {
                r.required_evidence_types.is_empty()
                    || r.required_evidence_types
                        .iter()
                        .any(|t| t != "human_experience")
            })
            .count()
    }
}

#[allow(clippy::too_many_arguments)]
fn verify_current(
    plan: &OrchestratorPlan,
    submission: &PipelinePlan,
    config: &ExecutionConfig,
    checkout: &WorkspaceFingerprint,
    runs: &HashMap<&str, &PipelineRun>,
    revision: u64,
    mut phase: Phase,
    task_cancelled: bool,
) -> (Phase, bool, String) {
    let local_test_required =
        config.test_command.is_some() && plan.steps.iter().any(|s| s.id == TEST_STEP_ID);
    let fresh = revision == config.task_revision
        && plan.approved
        && plan.approved_version == Some(plan.version)
        && i64::try_from(plan.version).ok() == Some(submission.plan_version)
        && plan.approved_snapshot.as_ref()
            == Some(&super::build_plan_snapshot(
                &plan.repo_key,
                &plan.worktree_path,
                &plan.acceptance_criteria,
                &plan.constraints,
                &plan.steps,
            ))
        && checkout.fingerprint != "unavailable"
        && !plan_workspace_changed(plan, checkout);
    let current = |step: &super::super::OrchestratorPlanStep| {
        let run = runs.get(step.id.as_str())?;
        let proof = result(run)?;
        (fresh
            && run.state == PipelineRunState::Completed
            && step.state == "completed"
            && !step.stale
            && !step.contract_violation
            && step.artifact_id.is_some()
            && proof.artifact_id == step.artifact_id
            && bound_to_checkout(&proof, checkout))
        .then_some(proof)
    };
    let expected_engineering = expected_engineering_criteria(config);
    let goal_verified = !task_cancelled
        && plan.steps.iter().any(|step| {
            step.mode == StepExecutionMode::ReadOnly
                && is_independent_verifier(
                    &step.assignee_role_id,
                    &plan.steps,
                    &plan.workspace_writer_role_ids,
                )
                && current(step).is_some_and(|proof| {
                    proof.specialist_verdict.as_deref() == Some("APPROVE")
                        && (!config.strict()
                            || (proof.verification["classification"] == "reviewed"
                                && proof.verification["covered"].as_array().is_some_and(|v| {
                                    (expected_engineering == 0 || !v.is_empty())
                                        && v.len() >= expected_engineering
                                })))
                })
        });
    let project_step = plan.steps.iter().find(|s| s.id == TEST_STEP_ID);
    let project = project_step.and_then(current);
    let project_status = if local_test_required {
        project
            .as_ref()
            .and_then(|check| check.verification["classification"].as_str())
            .or_else(|| {
                project_step
                    .and_then(|step| failed_project_classification(step, runs, checkout, fresh))
            })
            .unwrap_or("unknown")
            .to_owned()
    } else {
        "unconfigured".to_owned()
    };
    if task_cancelled {
        phase = Phase::Cancelled;
    } else if matches!(phase, Phase::Verified | Phase::ReadyForPr) {
        if !fresh
            || plan.steps.iter().any(|s| {
                s.mode == StepExecutionMode::Verify
                    && current(s).is_none_or(|r| r.specialist_verdict.as_deref() != Some("PASS"))
            })
        {
            phase = Phase::Stale;
        } else if config.strict()
            && (!goal_verified || (local_test_required && project_status != "passed"))
        {
            phase = Phase::Blocked;
        }
    }
    (phase, goal_verified, project_status)
}

#[derive(Debug, Clone)]
pub(super) struct VerifiedSubmissionHandoff {
    pub observed_dirty_files: std::collections::BTreeSet<String>,
    pub verified_fingerprint: String,
    pub task_id: String,
    pub task_revision: i64,
    pub plan_id: String,
    pub plan_version: i64,
    pub worktree_path: String,
}

/// Strictly verifies a completed pipeline submission using P0's `assess_delivery` +
/// `verify_current` gates (requiring independent read-only review `APPROVE`, matching live
/// checkout fingerprint, non-cancelled task revision, and passing project tests whenever
/// configured) before allowing a milestone handoff artifact to be captured.
///
/// NOTE: `observed_dirty_files` is strictly informational (what the reviewer saw); callers MUST
/// NEVER treat all dirty files as implicitly authorized untracked files — new untracked files
/// must still be explicitly declared in the approved task scope or confirmation allowlist.
pub(super) async fn verify_submission_for_milestone_handoff(
    store: &crate::LocalSnapshotStore,
    submission: &PipelinePlan,
) -> Result<VerifiedSubmissionHandoff, String> {
    let task = task_binding(store, submission, true).await?;
    let config: ExecutionConfig = serde_json::from_str(&submission.execution_json)
        .map_err(|_| "invalid_execution_config::The saved execution configuration is invalid.")?;
    let plan = store
        .get_orchestrator_plan(&submission.plan_id)
        .await
        .map_err(safe_store_error)?
        .and_then(|row| serde_json::from_str::<OrchestratorPlan>(&row.payload_json).ok())
        .ok_or_else(|| "plan_missing::Approved orchestrator plan was not found.".to_owned())?;
    let checkout = compute_workspace_fingerprint(&submission.worktree_path).await;
    if checkout.issue.is_some() || checkout.fingerprint == "unavailable" {
        return Err("checkout_unavailable::Worktree fingerprint could not be verified.".into());
    }
    let runs_all = store
        .pipeline_submission_runs(submission)
        .await
        .map_err(safe_store_error)?;
    let runs = latest_runs(&runs_all, submission);
    let local_test_required =
        config.test_command.is_some() && plan.steps.iter().any(|step| step.id == TEST_STEP_ID);
    let phase = assess_delivery(
        &plan,
        submission,
        &runs,
        &checkout,
        task.revision != config.task_revision,
        local_test_required,
        false,
    );
    let (_, _, task_cancelled) = store
        .pipeline_usage(submission)
        .await
        .map_err(safe_store_error)?;
    let (phase, goal_verified, project_status) = verify_current(
        &plan,
        submission,
        &config,
        &checkout,
        &runs,
        task.revision,
        phase,
        task_cancelled,
    );
    if task_cancelled || !matches!(phase, Phase::Verified | Phase::ReadyForPr) || !goal_verified {
        return Err(format!(
            "verification_incomplete::Task is not ready for handoff (phase={phase:?}, goal_verified={goal_verified}, project_status={project_status})."
        ));
    }
    if local_test_required && project_status != "passed" {
        return Err(format!(
            "tests_not_passed::Configured project tests did not pass (status={project_status})."
        ));
    }
    let verdict = compute_delivery_verdict(
        store,
        &default_vault_root(),
        &plan,
        submission,
        &config,
        &checkout,
        &runs,
        task.revision,
        phase,
        goal_verified,
        &project_status,
        task_cancelled,
    )
    .await;
    if !verdict.criteria.is_empty() && !verdict.can_advance_milestone {
        return Err(format!(
            "p3_verdict_blocked::Milestone handoff blocked by unified delivery adjudication ({:?}): {}",
            verdict.overall_status,
            verdict.blocking_reasons.join("; ")
        ));
    }
    let verified_fingerprint = checkout.fingerprint;
    let observed_dirty_files = checkout.dirty_files.into_iter().collect();
    let task_revision = i64::try_from(config.task_revision)
        .map_err(|_| "invalid_task_revision::Task revision overflows i64.".to_owned())?;
    Ok(VerifiedSubmissionHandoff {
        observed_dirty_files,
        verified_fingerprint,
        task_id: submission.task_id.clone(),
        task_revision,
        plan_id: submission.plan_id.clone(),
        plan_version: submission.plan_version,
        worktree_path: submission.worktree_path.clone(),
    })
}

async fn handoff_steps(
    store: &crate::LocalSnapshotStore,
    plan: &OrchestratorPlan,
    submission: &PipelinePlan,
    runs: &HashMap<&str, &PipelineRun>,
) -> Result<Vec<HandoffStep>, String> {
    let mut steps = Vec::with_capacity(plan.steps.len() + 1);
    for (id, title) in [
        (super::BASELINE_ID, "Project baseline"),
        (super::DEPENDENCY_STEP, "Restore project dependencies"),
        (super::REPLAN_STEP, "Lead correction plan"),
    ] {
        let Some(run) = runs.get(id) else { continue };
        steps.insert(
            0,
            HandoffStep {
                run_id: run.id.clone(),
                step_id: run.step_id.clone(),
                title: title.into(),
                state: run.state,
                artifact_id: None,
                exit_code: None,
                verdict: None,
                detail: run
                    .result_json
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
                    .and_then(|v| {
                        v["strategy"]
                            .as_str()
                            .or_else(|| v["error"].as_str())
                            .map(tail)
                    }),
                review: None,
            },
        );
    }

    for step in &plan.steps {
        let Some(run) = runs.get(step.id.as_str()) else {
            continue;
        };
        let result = result(run);
        let artifact_id = result
            .as_ref()
            .and_then(|result| result.artifact_id.clone());
        let mut detail = result
            .as_ref()
            .and_then(|result| result.error.as_ref())
            .map(|error| tail(error));
        if run.state == PipelineRunState::Failed
            && let Some(id) = artifact_id.as_ref()
            && let Some(row) = store
                .get_orchestrator_artifact(id)
                .await
                .map_err(safe_store_error)?
            && let Ok(artifact) = serde_json::from_str::<OrchestratorArtifact>(&row.payload_json)
            && artifact.plan_id.as_deref() == Some(&submission.plan_id)
            && artifact.step_id.as_deref() == Some(&step.id)
        {
            detail = Some(tail(&artifact.content));
        }
        steps.push(HandoffStep {
            run_id: run.id.clone(),
            step_id: step.id.clone(),
            title: step.title.clone(),
            state: run.state,
            artifact_id: artifact_id.clone(),
            exit_code: result
                .as_ref()
                .and_then(|result| result.local_test)
                .and_then(|proof| proof.exit_code),
            review: result
                .as_ref()
                .filter(|_| {
                    step.mode == StepExecutionMode::ReadOnly
                        && !step.contract_violation
                        && is_independent_verifier(
                            &step.assignee_role_id,
                            &plan.steps,
                            &plan.workspace_writer_role_ids,
                        )
                        && artifact_id.is_some()
                        && step.artifact_id == artifact_id
                })
                .and_then(|proof| {
                    let matches_state = matches!(
                        (run.state, step.state.as_str()),
                        (PipelineRunState::Completed, "completed")
                            | (PipelineRunState::Blocked, "blocked")
                            | (PipelineRunState::Failed, "failed")
                    );
                    criterion_review(proof, run.state, !step.stale && matches_state)
                }),
            verdict: result.and_then(|result| result.specialist_verdict),
            detail,
        });
    }
    Ok(steps)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn criterion_proofs_require_numbered_observations_and_matching_verdicts() {
        let mut proof: StepResult = serde_json::from_value(json!({
            "specialistVerdict":"APPROVE","verification":{"classification":"reviewed","covered":[1,2]}
        })).unwrap();
        assert!(criterion_review(&proof, PipelineRunState::Completed, false).is_none());
        assert_eq!(
            criterion_review(&proof, PipelineRunState::Completed, true)
                .unwrap()
                .passed,
            vec![1, 2]
        );
        proof.verification = json!({"classification":"passed"});
        assert!(criterion_review(&proof, PipelineRunState::Completed, true).is_none());
        proof.verification = json!({"classification":"missing_evidence","observed":true,"rejected":[],"covered":[1]});
        assert_eq!(
            criterion_review(&proof, PipelineRunState::Blocked, true)
                .unwrap()
                .passed,
            vec![1]
        );
        assert!(criterion_review(&proof, PipelineRunState::Blocked, false).is_none());
        proof.verification["observed"] = json!(false);
        assert!(criterion_review(&proof, PipelineRunState::Blocked, true).is_none());
        proof.specialist_verdict = Some("REQUEST_CHANGES".into());
        proof.verification = json!({"observed":true,"rejected":[2],"covered":[1,2]});
        assert!(criterion_review(&proof, PipelineRunState::Failed, false).is_none());
        let rejected = criterion_review(&proof, PipelineRunState::Failed, true).unwrap();
        assert_eq!(rejected.passed, vec![1]);
        assert_eq!(rejected.failed, vec![2]);
    }

    #[test]
    fn diagnostics_are_redacted_before_truncation() {
        let text = format!("password={} end", "secret".repeat(600));
        assert_eq!(tail(&text), "[REDACTED] end");
    }

    #[test]
    fn publish_branch_resolves_the_verified_head_to_a_full_sha() {
        let dir = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(dir.path()).unwrap();
        repo.set_head("refs/heads/draft").unwrap();
        let actor = git2::Signature::now("Pipeline fixture", "qa@localhost").unwrap();
        let tree = repo
            .find_tree(repo.index().unwrap().write_tree().unwrap())
            .unwrap();
        let first = repo
            .commit(Some("HEAD"), &actor, &actor, "Initial checkout", &tree, &[])
            .unwrap();
        let first_full = first.to_string();
        assert_eq!(
            matching_branch(&repo, Some(&first_full[..7])),
            Some(("draft".to_owned(), first_full.clone()))
        );
        let commit = repo.find_commit(first).unwrap();
        let changed = repo
            .commit(
                Some("HEAD"),
                &actor,
                &actor,
                "Updated checkout",
                &tree,
                &[&commit],
            )
            .unwrap();
        assert!(matching_branch(&repo, Some(&first_full[..7])).is_none());
        repo.set_head_detached(changed).unwrap();
        assert!(matching_branch(&repo, Some(&changed.to_string())).is_none());
    }

    fn fixture_plan() -> (OrchestratorPlan, PipelinePlan) {
        let plan = serde_json::from_value(json!({
            "id": "plan", "repoKey": "repo", "taskId": "task", "version": 1, "approved": true,
            "approvedVersion": 1, "title": "Task", "userRequest": "Implement it",
            "acceptanceCriteria": ["Test the change"], "autonomyLevel": "L2", "status": "in_progress",
            "createdAt": "2026-12-11", "updatedAt": "2026-12-11", "lastWriteFingerprint": "verified",
            "steps": [
                {"id":"write","title":"Implement","assigneeRoleId":"writer","assigneeLabel":"Writer","mode":"write","goal":"Write","state":"completed"},
                {"id":TEST_STEP_ID,"title":"Test","assigneeRoleId":"reviewer","assigneeLabel":"Tester","mode":"verify","goal":"Test","state":"completed"},
                {"id":"review","title":"Review","assigneeRoleId":"reviewer","assigneeLabel":"Reviewer","mode":"read_only","goal":"Review","state":"completed"}
            ]
        })).unwrap();
        let submission = PipelinePlan {
            plan_id: "plan".into(),
            plan_version: 1,
            repo_key: "repo".into(),
            task_id: "task".into(),
            worktree_path: "/worktrees/task".into(),
            worktree_identity: "fixture".into(),
            execution_json: "{}".into(),
            paused: false,
        };
        (plan, submission)
    }

    fn completed(step: &str, data: &Value) -> PipelineRun {
        PipelineRun {
            id: format!("run-{step}"),
            plan_id: "plan".into(),
            plan_version: 1,
            step_id: step.into(),
            attempt: 1,
            engine: "codex".into(),
            writes: false,
            state: PipelineRunState::Completed,
            lease_token: None,
            lease_until_ms: None,
            decision_id: None,
            cancel_requested: false,
            started_at_ms: Some(1),
            start_json: None,
            process_id: None,
            process_identity: None,
            updated_at_ms: 1,
            recovered_at_ms: None,
            result_json: Some(data.to_string()),
        }
    }

    #[test]
    fn delivery_requires_the_current_head_and_a_real_test_exit_code() {
        let (plan, submission) = fixture_plan();
        let mut checkout = WorkspaceFingerprint {
            issue: None,
            head_commit: Some("first-head".into()),
            fingerprint: "verified".into(),
            dirty_files: vec![],
        };
        let mut runs = vec![
            completed("write", &json!({})),
            completed(
                TEST_STEP_ID,
                &json!({
                    "headCommit":"first-head", "afterFingerprint":"verified", "specialistVerdict":"PASS",
                    "localTest":{"exitCode":0,"passed":true},
                }),
            ),
            completed(
                "review",
                &json!({"headCommit":"first-head", "afterFingerprint":"verified", "specialistVerdict":"APPROVE"}),
            ),
        ];
        let phase = |runs: &[PipelineRun], checkout: &WorkspaceFingerprint| {
            assess_delivery(
                &plan,
                &submission,
                &latest_runs(runs, &submission),
                checkout,
                false,
                true,
                true,
            )
        };
        assert_eq!(phase(&runs, &checkout), Phase::ReadyForPr);
        let mut existing = runs.clone();
        existing[1].result_json=Some(json!({"headCommit":"first-head","afterFingerprint":"verified",
            "specialistVerdict":"FAIL","verification":{"classification":"existing"},"localTest":{"passed":false,"exitCode":1}}).to_string());
        assert_eq!(phase(&existing, &checkout), Phase::Blocked);
        let mut wrong_version = plan.clone();
        wrong_version.approved_version = Some(0);
        assert_eq!(
            assess_delivery(
                &wrong_version,
                &submission,
                &latest_runs(&runs, &submission),
                &checkout,
                false,
                true,
                true
            ),
            Phase::Stale
        );
        checkout.head_commit = Some("new-head".into());
        assert_eq!(phase(&runs, &checkout), Phase::Stale);
        checkout.head_commit = Some("first-head".into());
        runs[1].result_json = Some(json!({
            "headCommit":"first-head", "afterFingerprint":"verified", "specialistVerdict":"PASS",
            "localTest":{"exitCode":7,"passed":true},
        }).to_string());
        assert_eq!(phase(&runs, &checkout), Phase::Stale);
        let mut failed_retry = runs[1].clone();
        failed_retry.attempt = 2;
        failed_retry.state = PipelineRunState::Failed;
        runs.push(failed_retry);
        assert_eq!(phase(&runs, &checkout), Phase::NeedsChanges);
        runs.last_mut().unwrap().state = PipelineRunState::Blocked;
        assert_eq!(phase(&runs, &checkout), Phase::Blocked);
        runs.last_mut().unwrap().state = PipelineRunState::Cancelled;
        assert_eq!(phase(&runs, &checkout), Phase::Cancelled);
    }

    #[test]
    fn review_depends_on_the_user_configured_test_after_all_writes() {
        let (mut plan, _) = fixture_plan();
        plan.steps.retain(|step| step.id != TEST_STEP_ID);
        let command = snapshot_store::pipeline_store::PipelineTestCommand {
            program: "pnpm".into(),
            args: vec!["test".into(), "argument with spaces".into()],
        };
        assert!(
            super::super::prepare_delivery_steps(Some(&command), &mut plan.steps, None).is_err()
        );
        plan.steps[1].depends_on.push("write".into());
        super::super::prepare_delivery_steps(Some(&command), &mut plan.steps, None).unwrap();
        let test = plan
            .steps
            .iter()
            .find(|step| step.id == TEST_STEP_ID)
            .unwrap();
        assert_eq!(test.depends_on, ["write"]);
        assert!(test.goal.contains("\"argument with spaces\""));
        assert!(plan.steps[1].depends_on.iter().any(|id| id == TEST_STEP_ID));
    }

    fn fixture_execution_config() -> ExecutionConfig {
        serde_json::from_value(json!({
            "projectPath": "/worktrees/task", "taskRevision": 1, "planningContextId": "ctx",
            "leadTool": "codex",
            "testCommand": { "program": "python3", "args": ["-m", "unittest"] },
            "turn": {
                "repoKey": "repo", "taskId": "task", "leadSessionId": "ctx",
                "leadRoleId": "lead", "leadLabel": "Lead", "autonomyLevel": "L2", "roster": []
            },
            "attachedDatabaseSourceId": null,
            "allowDynamicDbTools": false,
            "allowFullSchemaDbMcp": false,
            "selectedDbTableKeys": []
        }))
        .unwrap()
    }

    #[test]
    fn failed_project_test_reports_explicit_regression_without_granting_pass_or_stale_evidence() {
        let (mut plan, submission) = fixture_plan();
        plan.worktree_path = "/worktrees/task".into();
        plan.steps[1].state = "failed".into();
        plan.steps[1].artifact_id = Some("art-test".into());
        plan.steps[2].state = "pending".into();
        plan.approved_snapshot = Some(super::super::build_plan_snapshot(
            &plan.repo_key,
            &plan.worktree_path,
            &plan.acceptance_criteria,
            &plan.constraints,
            &plan.steps,
        ));
        let config = fixture_execution_config();
        let checkout = WorkspaceFingerprint {
            issue: None,
            head_commit: Some("first-head".into()),
            fingerprint: "verified".into(),
            dirty_files: vec![],
        };
        let mut failed_test = completed(
            TEST_STEP_ID,
            &json!({
                "headCommit": "first-head", "afterFingerprint": "verified", "artifactId": "art-test",
                "specialistVerdict": "FAIL", "localTest": { "exitCode": 1, "passed": false },
                "verification": { "classification": "regression" }
            }),
        );
        failed_test.state = PipelineRunState::Failed;
        let runs = vec![completed("write", &json!({})), failed_test.clone()];
        let latest = latest_runs(&runs, &submission);
        let initial_phase =
            assess_delivery(&plan, &submission, &latest, &checkout, false, true, false);
        let (phase, goal_verified, project_status) = verify_current(
            &plan,
            &submission,
            &config,
            &checkout,
            &latest,
            1,
            initial_phase,
            false,
        );
        assert_eq!(phase, Phase::NeedsChanges);
        assert!(!goal_verified);
        assert_eq!(project_status, "regression");

        // A failed test run claiming "passed" MUST NEVER surface as "passed" or Verified.
        let mut forged_pass = failed_test;
        forged_pass.result_json = Some(
            json!({
                "headCommit": "first-head", "afterFingerprint": "verified", "artifactId": "art-test",
                "specialistVerdict": "FAIL", "localTest": { "exitCode": 1, "passed": false },
                "verification": { "classification": "passed" }
            })
            .to_string(),
        );
        let forged_runs = vec![completed("write", &json!({})), forged_pass];
        let forged_latest = latest_runs(&forged_runs, &submission);
        let (forged_phase, forged_goal, forged_status) = verify_current(
            &plan,
            &submission,
            &config,
            &checkout,
            &forged_latest,
            1,
            Phase::NeedsChanges,
            false,
        );
        assert_eq!(forged_phase, Phase::NeedsChanges);
        assert!(!forged_goal);
        assert_eq!(forged_status, "unknown");

        // Stale checkout fingerprint MUST reject failed classification as "unknown".
        let stale_checkout = WorkspaceFingerprint {
            fingerprint: "changed".into(),
            ..checkout
        };
        let (_, _, stale_status) = verify_current(
            &plan,
            &submission,
            &config,
            &stale_checkout,
            &latest,
            1,
            Phase::NeedsChanges,
            false,
        );
        assert_eq!(stale_status, "unknown");
    }
}
