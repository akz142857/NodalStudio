//! Runs approved task steps independently of the Lead's MCP connection.

use std::time::Duration;
use std::{
    collections::HashSet,
    future::Future,
    path::{Path, PathBuf},
};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use snapshot_store::pipeline_store::{
    PipelineClaimLimits, PipelineEvent, PipelineOutcome, PipelinePackagingConfig, PipelinePlan,
    PipelineProjectLimits, PipelineRun, PipelineRunState, PipelineStep, PipelineTestCommand,
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::{
    AgentOrchestratorState, AutonomyLevel, McpInner, OrchestratorContext, OrchestratorPlan,
    OrchestratorTurnConfig, PreparedStepDispatch, StepExecutionMode, WorkspaceFingerprint,
    build_plan_snapshot, compute_workspace_fingerprint, ensure_plan_loaded_from_store,
    execute_prepared_step, is_independent_verifier, persist_plan, plan_workspace_changed,
};
use crate::{
    AppState, LocalSnapshotStore,
    code_view::review::{ReviewState, open_agent_checkout},
    commands::{
        agent_cli_driver::{engine_name, ensure_remote_ai_allowed, supports_enforced_read_only},
        agent_tools::{AgentNativeToolKind, registered_tools},
        local_agent_sessions::{authorized_root, project_scope},
    },
    file_access::normalize_path,
    safe_store_error,
    terminal::TerminalState,
};

pub(crate) mod adapters;
pub(crate) mod adjudication;
mod autonomy;
mod collaboration;
pub(crate) mod criteria;
pub(crate) mod feedback;
pub(crate) mod follow_up;
pub(crate) mod handoff_git;
pub(crate) mod lead;
pub(crate) mod milestones;
mod packages;
pub(crate) mod reports;
#[cfg(all(debug_assertions, feature = "lead-desktop-qa"))]
pub(crate) mod stress;
pub(crate) use collaboration::Collaboration;
pub(crate) mod continuity;
pub(crate) mod delivery;
#[cfg(test)]
mod p3_acceptance_tests;
mod projection;
mod rework;
mod verification;
use snapshot_store::pipeline_store::{DEPENDENCY_STEP, PipelinePolicy, REPLAN_STEP};
pub(super) const BASELINE_ID: &str = "project-baseline";

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Options {
    priority: i8,
    #[serde(skip_serializing_if = "Option::is_none")]
    collaboration: Option<Collaboration>,
    // Only older tasks have an explicit correction limit.
    #[serde(skip_serializing_if = "Option::is_none")]
    budget: Option<u8>,
    confirm_each: bool,
    #[serde(flatten)]
    recovery: RecoveryOptions,
    verification: String,
}

#[derive(Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
struct RecoveryOptions {
    autonomous_recovery: bool,
    cross_engine_recovery: bool,
    online_dependencies: bool,
}
const CHANGE_EVENT: &str = "agent-pipeline-changed";
const POLL_INTERVAL: Duration = Duration::from_secs(1);
const LEASE_MS: i64 = 30_000;
const PROCESS_EXIT_GRACE: Duration = Duration::from_secs(2);
pub(super) const TEST_STEP_ID: &str = "project-tests";
const LOCAL_TEST_ENGINE: &str = "local_test";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct TaskBinding {
    #[serde(default)]
    title: String,
    #[serde(default)]
    goal: String,
    #[serde(default)]
    options: Options,
    #[serde(default)]
    acceptance_criteria: String,
    device_worktree_path: PathBuf,
    revision: u64,
    #[serde(default)]
    is_worktree_snapshot: bool,
    interaction_mode: Option<String>,
    external_ref: Option<Value>,
    stage: Option<String>,
}

impl TaskBinding {
    fn ensure_executable(&self) -> Result<(), String> {
        if self.interaction_mode.as_deref() == Some("review") {
            return Err(
                "read_only_task::A read-only review task cannot run a project pipeline.".into(),
            );
        }
        Ok(())
    }

    fn github_issue(&self) -> bool {
        self.stage.as_deref() != Some("done")
            && self.external_ref.as_ref().is_some_and(|reference| {
                reference["provider"] == "github" && reference["kind"] == "issue"
            })
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExecutionConfig {
    #[serde(default)]
    task_goal: Option<String>,
    project_path: String,
    task_revision: u64,
    planning_context_id: String,
    #[serde(default)]
    test_command: Option<PipelineTestCommand>,
    lead_tool: AgentNativeToolKind,
    #[serde(rename = "turnV2", alias = "turn")]
    turn: OrchestratorTurnConfig,
    #[serde(default)]
    policy: Option<PipelinePolicy>,
    // Old approvals allowed corrections only at L4. Never expand them on upgrade.
    #[serde(default)]
    approved_plan_rework: bool,
    #[serde(default)]
    options: Options,
    #[serde(default)]
    criteria: Vec<String>,
    #[serde(default)]
    pub(crate) criterion_rules: Vec<criteria::FrozenCriterionRule>,
    attached_database_source_id: Option<Uuid>,
    allow_dynamic_db_tools: bool,
    allow_full_schema_db_mcp: bool,
    selected_db_table_keys: Vec<String>,
}

impl Options {
    fn validate_team(
        &self,
        turn: &OrchestratorTurnConfig,
        plan: &OrchestratorPlan,
    ) -> Result<(), String> {
        if self.collaboration != turn.collaboration {
            return Err(
                "task_changed::The task's model assignments changed. Replan this task.".into(),
            );
        }
        if let Some(team) = &self.collaboration {
            team.validate(turn, &plan.steps)?;
        }
        Ok(())
    }
}

impl ExecutionConfig {
    fn validate_plan(&self, plan: &OrchestratorPlan) -> Result<(), String> {
        if plan.approved_snapshot.as_ref()
            != Some(&build_plan_snapshot(
                &plan.repo_key,
                &plan.worktree_path,
                &plan.acceptance_criteria,
                &plan.constraints,
                &plan.steps,
            ))
        {
            return Err("plan_changed::The approved plan no longer matches.".into());
        }
        self.options.validate_team(&self.turn, plan)
    }

    fn strict(&self) -> bool {
        self.policy
            .as_ref()
            .is_some_and(|p| matches!(p.rollout.as_str(), "verify" | "auto"))
            || !self.options.verification.is_empty()
    }
}

pub(crate) struct Execution {
    store: LocalSnapshotStore,
    submission: PipelinePlan,
    pub(super) project_path: String,
    task_revision: u64,
    collaboration: Option<Collaboration>,
    pub(super) fallback: Option<autonomy::Fallback>,
    recovery_revision: Option<i64>,
    pub(super) run_id: String,
    plan_step: Option<String>,
    lease: String,
    pub(crate) cancel: CancellationToken,
    pub(super) test_command: Option<PipelineTestCommand>,
}

pub(crate) struct ProcessLaunch<'a> {
    pub(super) execution: &'a Execution,
    #[cfg(unix)]
    pub(super) worker_role: Option<&'a str>,
    pub(super) before: &'a WorkspaceFingerprint,
    pub(super) model: Option<&'a str>,
    pub(crate) evidence: Option<&'a mut super::super::agent_cli_driver::NativeTurnEvidence>,
}

impl Execution {
    fn prepare_fallback(
        &self,
        step: &super::OrchestratorPlanStep,
        member: &mut super::OrchestratorRosterMember,
        context: &mut Option<Value>,
    ) -> Result<(), String> {
        if self.fallback.is_some() {
            if member.model != step.assignee_model {
                return Err(
                    "plan_changed::The fallback no longer matches the assigned model.".into(),
                );
            }
            member.provider_session_id = None;
            if let Some(context) = context {
                context["resumed"] = Value::Null;
            }
        }
        Ok(())
    }

    fn checked_step<'a>(
        &self,
        plan: &'a OrchestratorPlan,
        run: &PipelineRun,
    ) -> Result<&'a super::OrchestratorPlanStep, String> {
        let step = plan
            .steps
            .iter()
            .find(|step| step.id == run.step_id)
            .ok_or("plan_changed::The approved step could not be found.")?;
        let test_command = &self.test_command;
        if (run.engine == LOCAL_TEST_ENGINE) != test_command.is_some()
            || (test_command.is_some() && step.mode != StepExecutionMode::Verify)
        {
            return Err(
                "plan_changed::The configured test is not bound to this approved step.".into(),
            );
        }
        Ok(step)
    }

    async fn check_task(&self) -> Result<(), String> {
        let task = task_binding(&self.store, &self.submission, false).await?;
        if task.revision != self.task_revision || task.options.collaboration != self.collaboration {
            return Err("task_changed::This task was edited after approval.".into());
        }
        if let Some(revision) = self.recovery_revision {
            let policy = self
                .store
                .pipeline_policy(&self.submission.repo_key)
                .await
                .map_err(safe_store_error)?;
            let approved: ExecutionConfig = serde_json::from_str(&self.submission.execution_json)
                .map_err(|_| "Invalid recovery settings.")?;
            if task.options.recovery != approved.options.recovery
                || !task.options.recovery.autonomous_recovery
                || task.options.confirm_each
                || policy.revision != revision
                || policy.rollout != "auto"
                || policy.autonomy.as_deref().is_some_and(|a| a != "L4")
            {
                return Err("policy_changed::Automatic recovery is no longer authorized.".into());
            }
        }
        Ok(())
    }

    // The SQLite transition arbitrates pause vs. launch. Keep the plan unchanged
    // when an earlier pause invalidated the lease during CLI preparation.
    async fn commit_start(&self, state: &McpInner, baseline: &str) -> Result<(), String> {
        let mut plans = state.plans.write().await;
        let dispatch = if let Some(step_id) = self.plan_step.as_deref() {
            let plan = plans
                .get_mut(&self.submission.plan_id)
                .filter(|plan| {
                    i64::try_from(plan.version).ok() == Some(self.submission.plan_version)
                        && plan.steps.iter().any(|step| step.id == step_id)
                })
                .ok_or("plan_changed::The approved step has changed.")?;
            Some((plan, step_id))
        } else {
            None
        };
        if !self
            .store
            .start_pipeline_run(
                &self.run_id,
                &self.lease,
                baseline,
                super::MAX_PLAN_DISPATCHES,
            )
            .await
            .map_err(safe_store_error)?
        {
            return Err("claim_changed::The run claim is no longer active.".into());
        }
        if let Some((plan, step_id)) = dispatch {
            super::mark_dispatch_started(plan, Some(step_id), None);
            let snapshot = plan.clone();
            drop(plans);
            persist_plan(state, &snapshot).await;
        }
        Ok(())
    }

    pub(super) async fn begin_result(&self) -> Option<bool> {
        self.store
            .begin_pipeline_result(&self.run_id, &self.lease, LEASE_MS)
            .await
            .ok()
            .flatten()
    }
}

impl ProcessLaunch<'_> {
    async fn verify_task_checkout(&self, app: &AppHandle, checkout: &Path) -> Result<(), String> {
        let records = app
            .state::<crate::github::GitHubState>()
            .list_managed_worktrees(&self.execution.submission.repo_key)
            .await?;
        // The project queue accepts development tasks only, including review/test steps.
        crate::commands::agent_cli_driver::verify_managed_checkout(checkout, &records, false)
    }

    #[cfg(unix)]
    pub(crate) fn worker_run_id(&self) -> &str {
        &self.execution.run_id
    }

    #[cfg(unix)]
    pub(crate) fn worker_identity(&self) -> Option<(String, &str)> {
        let e = self.execution;
        let plan = &e.submission;
        if e.fallback.is_some()
            || e.plan_step.is_none()
            || e.test_command.is_some()
            || self.evidence.is_none()
        {
            return None;
        }
        let key = json!([
            plan.repo_key,
            plan.task_id,
            e.task_revision,
            plan.plan_id,
            plan.plan_version,
            plan.worktree_identity
        ]);
        Some((key.to_string(), self.worker_role?))
    }

    // A provider can finish successfully before the scheduler observes a
    // cancellation or detects a contract violation. Never reuse that live state.
    #[cfg(unix)]
    pub(crate) async fn confirmed_worker(&self, prior: &str, provider: &str) -> bool {
        let e = self.execution;
        let plan = &e.submission;
        let Ok(Some(row)) = e.store.get_pipeline_run(&plan.repo_key, prior).await else {
            return false;
        };
        if row.plan_id != plan.plan_id
            || row.plan_version != plan.plan_version
            || row.cancel_requested
            || row.state != PipelineRunState::Completed
            || row.process_id.is_some()
        {
            return false;
        }
        let Ok(result) = serde_json::from_str::<Value>(row.result_json.as_deref().unwrap_or(""))
        else {
            return false;
        };
        result["contractViolation"] == false
            && result["executionStatus"] == "completed"
            && result["targetRoleId"].as_str() == self.worker_role
            && result["providerSessionId"] == provider
    }

    #[cfg(unix)]
    pub(crate) async fn detach_idle(&self, pid: u32) -> bool {
        let e = self.execution;
        !e.cancel.is_cancelled()
            && matches!(
                e.store
                    .detach_idle_pipeline_process(&e.run_id, &e.lease, pid)
                    .await,
                Ok(true)
            )
    }

    // Only expose the isolated install to this version's configured Python tests.
    pub(crate) async fn python_dependency_path(&self) -> Option<PathBuf> {
        let path = Path::new(&self.execution.submission.worktree_path).join(".deps");
        if !path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            return None;
        }
        let runs = self
            .execution
            .store
            .pipeline_submission_runs(&self.execution.submission)
            .await
            .ok()?;
        let setup = runs.iter().find(|r| {
            r.step_id == DEPENDENCY_STEP
                && r.engine == LOCAL_TEST_ENGINE
                && r.state == PipelineRunState::Completed
        })?;
        let result: Value = serde_json::from_str(setup.result_json.as_deref()?).ok()?;
        (result["hashVerified"] == true && result["target"] == ".deps").then_some(path)
    }

    pub(crate) async fn cancelled(&self) {
        self.execution.cancel.cancelled().await;
    }

    pub(crate) async fn record_process(&self, process_id: Option<u32>) -> Result<(), String> {
        let process_id = process_id.ok_or("launch_failed::The process ID is unavailable.")?;
        let execution = self.execution;
        let identity = read_os_process_identity(i64::from(process_id)).await;
        if execution
            .store
            .set_pipeline_process_with_identity(
                &execution.run_id,
                &execution.lease,
                process_id,
                identity.as_deref(),
            )
            .await
            .map_err(safe_store_error)?
        {
            Ok(())
        } else {
            Err("claim_changed::The process could not be bound to its run claim.".into())
        }
    }

    /// Retries only operating-system spawn failures that have not started a child.
    /// Once the child exists, its outcome is handled by the caller and journaled.
    pub(crate) async fn spawn(
        &self,
        app: &AppHandle,
        checkout: &Path,
        command: &mut tokio::process::Command,
        label: &str,
    ) -> Result<tokio::process::Child, String> {
        let mut delays = [Duration::from_millis(100), Duration::from_millis(300)].into_iter();
        let execution = self.execution;
        loop {
            if execution.cancel.is_cancelled() {
                return Err("cancelled::The pipeline step was cancelled.".into());
            }
            let error = match command.spawn() {
                Ok(child) => return Ok(child),
                Err(error) => error,
            };
            let Some(delay) = delays.next().filter(|_| {
                matches!(
                    error.kind(),
                    std::io::ErrorKind::Interrupted | std::io::ErrorKind::WouldBlock
                )
            }) else {
                return Err(format!("launch_failed::Failed to start {label}: {error}"));
            };
            tokio::select! {
                () = self.cancelled() => return Err("cancelled::The pipeline step was cancelled.".into()),
                () = tokio::time::sleep(delay) => {}
            }
            self.recheck_launch(app, checkout).await?;
        }
    }

    // A retry or native handshake may take seconds. A lease held at process
    // startup does not authorize sending a prompt after a cancellation/change.
    pub(crate) async fn recheck_launch(
        &self,
        app: &AppHandle,
        checkout: &Path,
    ) -> Result<(), String> {
        let execution = self.execution;
        match execution
            .store
            .renew_pipeline_run(&execution.run_id, &execution.lease, LEASE_MS)
            .await
            .map_err(safe_store_error)?
        {
            Some(false) => {}
            Some(true) => return Err("cancelled::The pipeline step was cancelled.".into()),
            None => return Err("claim_changed::The run claim is no longer active.".into()),
        }
        execution.check_task().await?;
        self.verify_task_checkout(app, checkout).await?;
        let identity = checkout_identity(
            app,
            &execution.project_path,
            &execution.submission.repo_key,
            checkout,
        )
        .await?;
        let current = compute_workspace_fingerprint(&execution.submission.worktree_path).await;
        if identity != execution.submission.worktree_identity
            || current.fingerprint != self.before.fingerprint
        {
            return Err("worktree_changed::The worktree changed during launch preparation.".into());
        }
        if execution.test_command.is_none() {
            ensure_remote_ai_allowed(&execution.store, None).await?;
        }
        Ok(())
    }

    /// Called with the shared worktree activity gate held, immediately before spawning.
    pub(crate) async fn start(
        &self,
        app: &AppHandle,
        checkout: &Path,
        profile: Option<&str>,
    ) -> Result<(), String> {
        let execution = self.execution;
        if execution.cancel.is_cancelled() {
            return Err("cancelled::The pipeline step was cancelled.".into());
        }
        execution.check_task().await?;
        self.verify_task_checkout(app, checkout).await?;
        let identity = checkout_identity(
            app,
            &execution.project_path,
            &execution.submission.repo_key,
            checkout,
        )
        .await?;
        if identity != execution.submission.worktree_identity {
            return Err("worktree_changed::The approved checkout has been replaced.".into());
        }
        let terminals = app.state::<TerminalState>().snapshot_active_sessions();
        let terminal_checkout = checkout.to_path_buf();
        let occupied = tokio::task::spawn_blocking(move || {
            TerminalState::resolve_session_cwds(&terminals)
                .iter()
                .any(|cwd| normalize_path(cwd).starts_with(&terminal_checkout))
        })
        .await
        .map_err(|_| "worktree_busy::Could not verify existing worktree sessions.")?;
        if occupied {
            return Err("worktree_busy::A terminal session is using this worktree.".into());
        }
        let current = compute_workspace_fingerprint(&execution.submission.worktree_path).await;
        if current.head_commit.is_none()
            || current.fingerprint == "unavailable"
            || current.fingerprint != self.before.fingerprint
        {
            return Err("worktree_changed::The worktree changed during launch preparation.".into());
        }
        if execution.cancel.is_cancelled() {
            return Err("cancelled::The pipeline step was cancelled.".into());
        }
        // Tight pre-start live upstream re-verification immediately before committing
        // start_pipeline_run (closing the gap after earlier validate_launch async waits).
        if let Some((milestone, ms_task)) = execution
            .store
            .get_milestone_task_by_task_id(
                &execution.submission.repo_key,
                &execution.submission.task_id,
            )
            .await
            .map_err(safe_store_error)?
        {
            milestones::verify_upstream_artifacts_live(
                &execution.store,
                &execution.submission.repo_key,
                &milestone.id,
                &ms_task.task_key,
            )
            .await?;
        }
        let baseline = json!({ "checkout": current, "model": self.model, "cwd": checkout, "profile": profile });
        let orchestrator = app.state::<AgentOrchestratorState>();
        execution
            .commit_start(&orchestrator.inner, &baseline.to_string())
            .await?;
        emit_change(app, &execution.submission.repo_key);
        Ok(())
    }
}

fn emit_change(app: &AppHandle, repo_key: &str) {
    if let Some(state) = app.try_state::<AgentOrchestratorState>() {
        state.wake_follow_up();
    }
    let _ = app.emit(CHANGE_EVENT, repo_key);
}

// Only a committed transition can wake the scheduler. Claiming still runs
// through the transactional dependency, approval, worktree and quota checks.
fn queue_changed(app: &AppHandle, repo_key: &str) {
    if let Some(state) = app.try_state::<AgentOrchestratorState>() {
        state.wake_pipeline();
        let _ = app.emit("agent-capacity-available", ());
    }
    emit_change(app, repo_key);
}

pub(crate) fn verify_project(
    app: &AppHandle,
    project_path: &str,
    repo_key: &str,
) -> Result<PathBuf, String> {
    let review = app.state::<ReviewState>();
    let root = authorized_root(app, &review, project_path)?;
    if !review.matches_agent_project(app, &root, repo_key) {
        return Err("project_changed::Open the original Code project to continue.".into());
    }
    Ok(root)
}

pub(super) async fn checkout_identity(
    app: &AppHandle,
    project_path: &str,
    repo_key: &str,
    checkout: &Path,
) -> Result<String, String> {
    let app = app.clone();
    let project_path = project_path.to_owned();
    let repo_key = repo_key.to_owned();
    let checkout = checkout.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let root = verify_project(&app, &project_path, &repo_key)?;
        let scope = project_scope(&root)?;
        let tree = scope
            .match_cwd(&checkout)
            .filter(|tree| checkout == tree.path)
            .ok_or("worktree_changed::The task checkout is no longer part of this project.")?;
        if !open_agent_checkout(&checkout)?.is_worktree() {
            return Err(
                "worktree_required::The project queue requires a separate task worktree.".into(),
            );
        }
        Ok(tree.identity.clone())
    })
    .await
    .map_err(|_| "worktree_changed::The task worktree could not be checked.")?
}

async fn task_binding(
    store: &LocalSnapshotStore,
    submission: &PipelinePlan,
    include_resolved: bool,
) -> Result<TaskBinding, String> {
    let task: TaskBinding = store
        .agent_task_payload(&submission.repo_key, &submission.task_id, include_resolved)
        .await
        .map_err(safe_store_error)?
        .and_then(|payload| serde_json::from_str(&payload).ok())
        .ok_or("task_changed::The task or its checkout is unavailable.")?;
    if task.is_worktree_snapshot
        || normalize_path(&task.device_worktree_path) != Path::new(&submission.worktree_path)
    {
        return Err("worktree_changed::The task is bound to a different checkout.".into());
    }
    if !include_resolved {
        task.ensure_executable()?;
    }
    Ok(task)
}

pub(super) fn prepare_delivery_steps(
    command: Option<&PipelineTestCommand>,
    steps: &mut Vec<super::OrchestratorPlanStep>,
    previous: Option<&OrchestratorPlan>,
) -> Result<(), String> {
    let writes: Vec<_> = steps
        .iter()
        .filter(|step| step.mode == StepExecutionMode::Write)
        .map(|step| step.id.clone())
        .collect();
    let previous_writers =
        previous.map_or(&[][..], |plan| plan.workspace_writer_role_ids.as_slice());
    if writes.is_empty() && previous_writers.is_empty() {
        return Ok(());
    }
    let reviewer = steps.iter().position(|step| {
        if step.mode != StepExecutionMode::ReadOnly || !is_independent_verifier(&step.assignee_role_id, steps, previous_writers) {
            return false;
        }
        let mut seen = HashSet::new();
        let mut pending: Vec<_> = step.depends_on.iter().map(String::as_str).collect();
        while let Some(id) = pending.pop() {
            if seen.insert(id) && let Some(dependency) = steps.iter().find(|item| item.id == id) {
                pending.extend(dependency.depends_on.iter().map(String::as_str));
            }
        }
        writes.iter().all(|id| seen.contains(id.as_str()))
    })
    .ok_or("Add an independent read_only final review that depends on every write step, directly or through other steps.")?;
    if let Some(command) = command {
        let reviewer = &mut steps[reviewer];
        reviewer.depends_on.push(TEST_STEP_ID.to_string());
        let test_step = super::OrchestratorPlanStep {
            id: TEST_STEP_ID.to_string(),
            title: "Run configured project tests".into(),
            assignee_role_id: reviewer.assignee_role_id.clone(),
            assignee_label: reviewer.assignee_label.clone(),
            assignee_tool: reviewer.assignee_tool,
            assignee_model: None,
            mode: StepExecutionMode::Verify,
            depends_on: writes,
            goal: format!(
                "Execute the configured program and arguments in the task worktree. {}",
                serde_json::json!(command)
            ),
            state: "pending".into(),
            attempt: 0,
            consecutive_failures: 0,
            artifact_id: None,
            bound_diff_fingerprint: None,
            specialist_verdict: None,
            stale: false,
            contract_violation: false,
            cross_engine: false,
        };
        steps.push(test_step);
    }
    Ok(())
}

async fn resolve_policy(
    store: &LocalSnapshotStore,
    ctx: &OrchestratorContext,
    plan: &OrchestratorPlan,
    task: &TaskBinding,
) -> Result<(PipelinePolicy, Vec<String>), String> {
    let policy = store
        .pipeline_policy(&plan.repo_key)
        .await
        .map_err(safe_store_error)?;
    if ctx
        .config
        .background_policy_revision
        .is_some_and(|expected| expected != policy.revision)
        || task.options.priority.abs_diff(0) > 1
        || (!task.options.verification.is_empty()
            && policy.rollout == "off"
            && ctx.background_test_command.is_some())
        || task.options.budget.is_some_and(|limit| limit > 4)
        || task.options.verification.len() > 8192
        || (task.options.confirm_each && plan.autonomy_level != AutonomyLevel::L1)
        || policy
            .autonomy
            .as_deref()
            .is_some_and(|level| format!("{:?}", plan.autonomy_level).as_str() > level)
        || store
            .pipeline_test_command(&plan.repo_key)
            .await
            .map_err(safe_store_error)?
            != ctx.background_test_command
    {
        return Err(
            "policy_changed::Check the task and project policy before planning again.".into(),
        );
    }
    let mut criteria: Vec<String> = task
        .acceptance_criteria
        .lines()
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .map(str::to_owned)
        .collect();
    if criteria.is_empty() {
        criteria.clone_from(&plan.acceptance_criteria);
    }
    if !task.options.verification.trim().is_empty() {
        criteria.push(task.options.verification.clone());
    }
    Ok((policy, criteria))
}

fn validate_approved_plan(
    ctx: &OrchestratorContext,
    plan: &OrchestratorPlan,
) -> Result<(), String> {
    if !ctx.lead_tool.supports_pipeline()
        || !supports_enforced_read_only(ctx.lead_tool)
        || !plan.approved
        || plan.approved_version != Some(plan.version)
        || plan.approved_snapshot.as_ref()
            != Some(&build_plan_snapshot(
                &plan.repo_key,
                &plan.worktree_path,
                &plan.acceptance_criteria,
                &plan.constraints,
                &plan.steps,
            ))
    {
        return Err(
            "approval_required::A supported Lead and the current approved plan are required."
                .into(),
        );
    }
    Ok(())
}

async fn pin_approved_plan_context(
    store: &LocalSnapshotStore,
    project_path: &str,
    checkout: &Path,
    repo_key: &str,
    task_id: &str,
    config: &ExecutionConfig,
) -> Result<(), String> {
    let root_path = Path::new(project_path);
    let scope = project_scope(root_path).or_else(|_| project_scope(checkout))?;
    crate::commands::project_context::pin_approved_task_context(
        store,
        &scope.repository_id,
        Some(repo_key),
        root_path,
        task_id,
        i64::try_from(config.task_revision).unwrap_or(0),
        &config.turn.context_files,
    )
    .await
}

#[allow(clippy::too_many_lines)]
pub(super) async fn queue_approved_plan(
    state: &McpInner,
    ctx: &OrchestratorContext,
    plan: &OrchestratorPlan,
) -> Result<(), String> {
    let app = state
        .app_handle
        .read()
        .await
        .clone()
        .ok_or("The desktop app is unavailable.")?;
    let store = state
        .store
        .read()
        .await
        .clone()
        .ok_or("The local queue is unavailable.")?;
    let project_path = ctx
        .config
        .background_project_path
        .as_ref()
        .ok_or("No project was selected.")?;
    let task_id = plan.task_id.clone().ok_or("A project task is required.")?;
    let plan_version = i64::try_from(plan.version).map_err(|_| "The plan version is invalid.")?;
    validate_approved_plan(ctx, plan)?;
    let checkout = normalize_path(Path::new(&plan.worktree_path));
    let identity = checkout_identity(&app, project_path, &plan.repo_key, &checkout).await?;
    if ctx.background_worktree_identity.as_deref() != Some(&identity) {
        return Err("worktree_changed::The task worktree was replaced while planning.".into());
    }
    let mut submission = PipelinePlan {
        plan_id: plan.id.clone(),
        plan_version,
        repo_key: plan.repo_key.clone(),
        task_id,
        worktree_path: checkout
            .to_str()
            .ok_or("The task worktree path is invalid.")?
            .to_owned(),
        worktree_identity: identity,
        execution_json: String::new(),
        paused: false,
    };
    let task = task_binding(&store, &submission, false).await?;
    if ctx.config.background_task_revision != Some(task.revision) {
        return Err("task_changed::This task was edited while its plan was being approved.".into());
    }
    task.options.validate_team(&ctx.config, plan)?;
    let mut turn = ctx.config.clone();
    for member in &mut turn.roster {
        // This submission opens new specialist sessions. A later handoff must verify a native binding.
        member.provider_session_id = None;
    }
    let (policy, criteria) = resolve_policy(&store, ctx, plan, &task).await?;
    let criterion_rules = criteria::parse_acceptance_criteria_rules(&criteria);
    let task_rev_i64 = i64::try_from(task.revision).unwrap_or(0);
    let existing_for_rev = store
        .list_acceptance_criteria_for_task(
            &submission.repo_key,
            &submission.task_id,
            Some(task_rev_i64),
        )
        .await
        .map_err(safe_store_error)?;
    if !existing_for_rev.is_empty() {
        let max_prev_ver = existing_for_rev
            .iter()
            .map(|r| r.plan_version)
            .max()
            .unwrap_or(0);
        let prior_rules: Vec<_> = existing_for_rev
            .iter()
            .filter(|r| r.plan_version == max_prev_ver)
            .map(criteria::FrozenCriterionRule::from_stored)
            .collect();
        criteria::validate_criteria_not_downgraded(&prior_rules, &criterion_rules)?;
    }
    let frozen_at_ms = Utc::now().timestamp_millis();
    let stored_criteria: Vec<_> = criterion_rules
        .iter()
        .map(|rule| {
            rule.to_stored(
                &submission.repo_key,
                &submission.task_id,
                task_rev_i64,
                &submission.plan_id,
                submission.plan_version,
                frozen_at_ms,
            )
        })
        .collect();
    store
        .freeze_acceptance_criteria(&stored_criteria)
        .await
        .map_err(safe_store_error)?;
    let config = ExecutionConfig {
        task_goal: Some(task.goal),
        approved_plan_rework: rework::inherits_default(&policy, &turn)
            || policy.rollout == "auto"
                && match plan.autonomy_level {
                    AutonomyLevel::L1 => false,
                    AutonomyLevel::L2 => plan.approved_by_human,
                    AutonomyLevel::L3 | AutonomyLevel::L4 => true,
                },
        policy: Some(policy),
        options: task.options,
        criteria,
        criterion_rules,
        project_path: project_path.clone(),
        task_revision: task.revision,
        planning_context_id: ctx.context_id.clone(),
        test_command: ctx.background_test_command.clone(),
        lead_tool: ctx.lead_tool,
        turn,
        attached_database_source_id: ctx.attached_database_source_id,
        allow_dynamic_db_tools: ctx.allow_dynamic_db_tools,
        allow_full_schema_db_mcp: ctx.allow_full_schema_db_mcp,
        selected_db_table_keys: ctx.selected_db_table_keys.clone(),
    };
    submission.execution_json = serde_json::to_string(&config)
        .map_err(|_| "The queue configuration could not be saved.")?;
    let steps = approved_steps(plan, &config)?;
    pin_approved_plan_context(
        &store,
        project_path,
        &checkout,
        &submission.repo_key,
        &submission.task_id,
        &config,
    )
    .await?;
    store
        .enqueue_pipeline(&submission, &steps)
        .await
        .map_err(safe_store_error)?;
    bind_milestone_plan_if_linked(&store, &submission, config.task_revision).await;
    queue_changed(&app, &plan.repo_key);
    Ok(())
}

async fn bind_milestone_plan_if_linked(
    store: &LocalSnapshotStore,
    submission: &PipelinePlan,
    task_revision: u64,
) {
    if let Ok(Some((milestone, ms_task))) = store
        .get_milestone_task_by_task_id(&submission.repo_key, &submission.task_id)
        .await
    {
        let _ = store
            .bind_milestone_task_execution(
                &submission.repo_key,
                &milestone.id,
                &ms_task.task_key,
                &submission.task_id,
                i64::try_from(task_revision).unwrap_or(1),
                None,
                Some(&submission.plan_id),
                Some(submission.plan_version),
                None,
            )
            .await;
    }
}

fn approved_steps(
    plan: &OrchestratorPlan,
    config: &ExecutionConfig,
) -> Result<Vec<PipelineStep>, String> {
    let mut steps = pipeline_steps(plan, config.test_command.is_some())?;
    if config.policy.as_ref().is_some_and(|p| p.rollout != "off")
        && config.test_command.is_some()
        && steps
            .iter()
            .any(|s| s.id == TEST_STEP_ID && s.state != PipelineRunState::Completed)
    {
        for step in &mut steps {
            if step.state != PipelineRunState::Completed {
                step.dependencies.push(BASELINE_ID.into());
            }
        }
        steps.insert(
            0,
            PipelineStep {
                id: BASELINE_ID.into(),
                engine: LOCAL_TEST_ENGINE.into(),
                writes: true,
                dependencies: vec![],
                state: if plan.autonomy_level == AutonomyLevel::L1 {
                    PipelineRunState::AwaitingApproval
                } else {
                    PipelineRunState::Queued
                },
            },
        );
    }
    Ok(steps)
}

fn pipeline_steps(
    plan: &OrchestratorPlan,
    has_test_command: bool,
) -> Result<Vec<PipelineStep>, String> {
    plan.steps
        .iter()
        .map(|step| {
            let tool = step
                .assignee_tool
                .filter(|tool| tool.supports_pipeline())
                .ok_or(
                    "engine_unavailable::Choose an engine with pipeline support for this step.",
                )?;
            let state = if step.state == "completed" && !step.stale && !step.contract_violation {
                PipelineRunState::Completed
            } else if plan.autonomy_level == AutonomyLevel::L1 {
                PipelineRunState::AwaitingApproval
            } else {
                PipelineRunState::Queued
            };
            let local_test = has_test_command && step.id == TEST_STEP_ID;
            Ok(PipelineStep {
                id: step.id.clone(),
                engine: if local_test {
                    LOCAL_TEST_ENGINE
                } else {
                    engine_name(tool)
                }
                .to_string(),
                writes: local_test || step.mode == StepExecutionMode::Write,
                dependencies: step.depends_on.clone(),
                state,
            })
        })
        .collect()
}

pub(crate) fn start_scheduler(app: AppHandle) {
    let state = app.state::<AgentOrchestratorState>();
    let inner = state.inner.clone();
    let shutdown = state.pipeline_shutdown.clone();
    let ready = state.pipeline_ready.clone();
    let store = app.state::<AppState>().store.clone();
    tauri::async_runtime::spawn(async move {
        *inner.app_handle.write().await = Some(app.clone());
        *inner.store.write().await = Some(store.clone());
        // Startup restart recovery in strict order: interrupt expired claims first,
        // then reconcile any stuck milestone subtasks whose runs are no longer active.
        if let Ok(count) = store.interrupt_expired_pipeline_runs().await {
            let reconciled = store
                .reconcile_all_milestones_after_restart()
                .await
                .unwrap_or(0);
            if count > 0 || reconciled > 0 {
                emit_change(&app, "");
            }
        }
        let mut clock = tokio::time::interval(POLL_INTERVAL);
        clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                () = shutdown.cancelled() => break,
                _ = clock.tick() => {}
                () = ready.notified() => {}
            }
            let lifecycle = inner.lifecycle.read().await;
            if lifecycle.is_cancelled() {
                continue;
            }
            if let Ok(count) = store.interrupt_expired_pipeline_runs().await
                && count > 0
            {
                let _ = store.reconcile_all_milestones_after_restart().await;
                emit_change(&app, "");
            }
            for engine in registered_tools()
                .filter(|tool| tool.supports_pipeline())
                .map(engine_name)
                .chain([LOCAL_TEST_ENGINE])
            {
                let limits = PipelineClaimLimits {
                    project: 2,
                    engine: 2,
                    lease_ms: LEASE_MS,
                };
                match store.claim_pipeline_run(engine, limits).await {
                    Ok(Some(run)) => {
                        // Look for more independent work (also on the same engine)
                        // without waiting for the next fallback poll.
                        ready.notify_one();
                        let app = app.clone();
                        let inner = inner.clone();
                        let store = store.clone();
                        let shutdown = shutdown.clone();
                        let generation = lifecycle.clone();
                        tokio::spawn(async move {
                            crate::commands::agent_cli_driver::latency::trace(
                                engine,
                                "worker",
                                Box::pin(run_claim(app, inner, store, run, shutdown, generation)),
                            )
                            .await;
                        });
                    }
                    Ok(None) => {}
                    Err(error) => eprintln!("[agent-pipeline] {}", safe_store_error(error)),
                }
            }
        }
    });
}

async fn run_claim(
    app: AppHandle,
    state: McpInner,
    store: LocalSnapshotStore,
    run: PipelineRun,
    shutdown: CancellationToken,
    generation: CancellationToken,
) {
    let _guard = state.lifecycle.read().await;
    if generation.is_cancelled() || shutdown.is_cancelled() {
        return;
    }
    let Some(lease) = run.lease_token.as_deref() else {
        return;
    };
    let result = store
        .get_pipeline_plan(&run.plan_id, run.plan_version)
        .await;
    let Ok(Some(submission)) = result else { return };
    emit_change(&app, &submission.repo_key);
    let cancel = generation.child_token();
    let result = Box::pin(run_step(
        &app,
        &state,
        &store,
        &submission,
        &run,
        lease,
        cancel.clone(),
    ));
    let monitor = async {
        tokio::select! {
            () = shutdown.cancelled() => {}
            () = monitor_claim(&store, &run.id, lease) => {}
        }
    };
    let result = drive_claim(result, monitor, &cancel).await;
    let (mut outcome, mut details) = summarize_result(result);
    if let Ok(Some(active)) = store.get_pipeline_run(&submission.repo_key, &run.id).await
        && let Some(pid) = active.process_id
        && !wait_for_process_exit(pid, active.process_identity.as_deref(), PROCESS_EXIT_GRACE).await
    {
        outcome = PipelineOutcome::Interrupted;
        details["recoveryReason"] =
            json!("A process from this run is still active. Inspect the worktree before resuming.");
    }
    let correction = if matches!(outcome, PipelineOutcome::Failed) {
        rework::prepare(&store, &submission, &run, &details).await
    } else {
        None
    };
    let recovery = if correction.is_some() || matches!(outcome, PipelineOutcome::Blocked) {
        autonomy::action(&store, &submission, &run, &details, correction.is_some()).await
    } else {
        None
    };
    match store
        .finish_pipeline_run_with_recovery(
            &run.id,
            lease,
            outcome,
            &details.to_string(),
            correction.as_ref(),
            recovery,
        )
        .await
    {
        Ok(true) => {
            reconcile_milestone_after_run(
                &store,
                &submission,
                outcome,
                correction.is_some(),
                &details,
            )
            .await;
            refresh_in_app_reports_after_run(&store, &submission, &run, outcome).await;
        }
        Ok(false) => {}
        Err(error) => {
            eprintln!("[agent-pipeline] {}", safe_store_error(error));
        }
    }
    queue_changed(&app, &submission.repo_key);
}

async fn capture_completed_milestone_handoff(
    store: &LocalSnapshotStore,
    submission: &PipelinePlan,
    milestone: &snapshot_store::milestones::MilestoneRecord,
    ms_task: &snapshot_store::milestones::MilestoneTaskRecord,
) {
    let Ok(runs) = store.pipeline_submission_runs(submission).await else {
        return;
    };
    let mut latest_by_step: std::collections::BTreeMap<&str, &PipelineRun> =
        std::collections::BTreeMap::new();
    for r in &runs {
        latest_by_step
            .entry(r.step_id.as_str())
            .and_modify(|cur| {
                if r.attempt > cur.attempt {
                    *cur = r;
                }
            })
            .or_insert(r);
    }
    let all_completed = !latest_by_step.is_empty()
        && latest_by_step
            .values()
            .all(|r| r.state == PipelineRunState::Completed);
    if !all_completed {
        return;
    }
    match delivery::verify_submission_for_milestone_handoff(store, submission).await {
        Ok(verified) => {
            let base_commit = ms_task
                .synthetic_base_commit
                .as_deref()
                .or(milestone.base_commit.as_deref());
            // Never implicitly bless all dirty files: only explicitly declared
            // files in the approved task scope that were observed in the verified
            // checkout are permitted as new untracked files.
            let approved_scope = milestones::explicit_allowed_new_files_for_task(ms_task);
            let allowed_new: std::collections::BTreeSet<String> = approved_scope
                .intersection(&verified.observed_dirty_files)
                .cloned()
                .collect();
            let binding = milestones::VerifiedHandoffBinding {
                verified_fingerprint: verified.verified_fingerprint,
                task_id: verified.task_id,
                task_revision: verified.task_revision,
                plan_id: verified.plan_id,
                plan_version: verified.plan_version,
                worktree_path: PathBuf::from(&verified.worktree_path),
            };
            if let Err(err) = milestones::capture_verified_milestone_artifact_core(
                store,
                &submission.repo_key,
                &milestone.id,
                &ms_task.task_key,
                &binding,
                base_commit,
                Some(allowed_new),
            )
            .await
            {
                let _ = store
                    .set_milestone_task_state(
                        &submission.repo_key,
                        &milestone.id,
                        &ms_task.task_key,
                        "failed",
                        Some(&format!("Handoff artifact capture rejected: {err}")),
                    )
                    .await;
            }
        }
        Err(err) => {
            let _ = store
                .set_milestone_task_state(
                    &submission.repo_key,
                    &milestone.id,
                    &ms_task.task_key,
                    "failed",
                    Some(&format!("Delivery verification incomplete: {err}")),
                )
                .await;
        }
    }
}

async fn reconcile_milestone_after_run(
    store: &LocalSnapshotStore,
    submission: &PipelinePlan,
    outcome: PipelineOutcome,
    has_rework: bool,
    details: &Value,
) {
    let Ok(Some((milestone, ms_task))) = store
        .get_milestone_task_by_task_id(&submission.repo_key, &submission.task_id)
        .await
    else {
        return;
    };
    match outcome {
        PipelineOutcome::Completed => {
            capture_completed_milestone_handoff(store, submission, &milestone, &ms_task).await;
        }
        PipelineOutcome::Cancelled => {
            let _ = store
                .invalidate_milestone_task(
                    &submission.repo_key,
                    &submission.task_id,
                    "pipeline_run_cancelled",
                )
                .await;
        }
        PipelineOutcome::Interrupted => {
            let _ = store
                .reconcile_milestones_after_restart(&submission.repo_key)
                .await;
        }
        PipelineOutcome::Failed | PipelineOutcome::Blocked if !has_rework => {
            let reason = details["error"]
                .as_str()
                .unwrap_or("Pipeline step failed or blocked.");
            let _ = store
                .set_milestone_task_state(
                    &submission.repo_key,
                    &milestone.id,
                    &ms_task.task_key,
                    "failed",
                    Some(reason),
                )
                .await;
        }
        _ => {}
    }
}

/// Automatically creates or refreshes in-app reports on execution, review, and delivery transitions.
/// Idempotent by content digest: never writes to the repository and never creates duplicate
/// revisions when nothing changed, while preserving every prior revision.
async fn refresh_in_app_reports_after_run(
    store: &LocalSnapshotStore,
    submission: &PipelinePlan,
    run: &PipelineRun,
    outcome: PipelineOutcome,
) {
    let project_path = serde_json::from_str::<ExecutionConfig>(&submission.execution_json)
        .map_or_else(|_| submission.worktree_path.clone(), |cfg| cfg.project_path);
    let project_root = Path::new(&project_path);
    let vault_root = adapters::default_vault_root();
    let milestone_id = store
        .get_milestone_task_by_task_id(&submission.repo_key, &submission.task_id)
        .await
        .ok()
        .flatten()
        .map(|(ms, _)| ms.id);

    if run.writes && matches!(outcome, PipelineOutcome::Completed) {
        let _ = reports::generate_delivery_report_idempotent_core(
            store,
            &vault_root,
            project_root,
            &submission.repo_key,
            "dev_report",
            &submission.task_id,
            None,
            milestone_id.as_deref(),
        )
        .await;
    }

    if !run.writes
        && matches!(
            outcome,
            PipelineOutcome::Completed | PipelineOutcome::Failed | PipelineOutcome::Blocked
        )
    {
        let _ = reports::generate_delivery_report_idempotent_core(
            store,
            &vault_root,
            project_root,
            &submission.repo_key,
            "review_report",
            &submission.task_id,
            None,
            milestone_id.as_deref(),
        )
        .await;
    }

    let all_terminal = store
        .pipeline_submission_runs(submission)
        .await
        .ok()
        .is_some_and(|runs| {
            let mut latest: std::collections::BTreeMap<&str, &PipelineRun> =
                std::collections::BTreeMap::new();
            for item in &runs {
                latest
                    .entry(item.step_id.as_str())
                    .and_modify(|cur| {
                        if item.attempt > cur.attempt {
                            *cur = item;
                        }
                    })
                    .or_insert(item);
            }
            !latest.is_empty()
                && latest.values().all(|item| {
                    matches!(
                        item.state,
                        PipelineRunState::Completed
                            | PipelineRunState::Failed
                            | PipelineRunState::Blocked
                    )
                })
        });

    if all_terminal || (!run.writes && matches!(outcome, PipelineOutcome::Completed)) {
        let _ = reports::generate_delivery_report_idempotent_core(
            store,
            &vault_root,
            project_root,
            &submission.repo_key,
            "delivery_report",
            &submission.task_id,
            None,
            milestone_id.as_deref(),
        )
        .await;
    }
}

async fn monitor_claim(store: &LocalSnapshotStore, run_id: &str, lease: &str) {
    let mut heartbeat = tokio::time::interval(POLL_INTERVAL);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        heartbeat.tick().await;
        if !matches!(
            store.renew_pipeline_run(run_id, lease, LEASE_MS).await,
            Ok(Some(false))
        ) {
            return;
        }
    }
}

async fn drive_claim<T>(
    step: impl Future<Output = T>,
    monitor: impl Future<Output = ()>,
    cancel: &CancellationToken,
) -> T {
    // A step can hold the only SQLite connection while it is waiting to be
    // polled again. Continue polling it while the heartbeat acquires a connection.
    let mut step = std::pin::pin!(step);
    tokio::select! {
        outcome = &mut step => outcome,
        () = monitor => {
            cancel.cancel();
            step.await
        }
    }
}

async fn load_queued_plan(
    state: &McpInner,
    store: &LocalSnapshotStore,
    submission: &PipelinePlan,
) -> Result<OrchestratorPlan, String> {
    const PLAN_CHANGED: &str = "plan_changed::The approved plan version no longer exists.";
    // The scheduler can claim a revision approved by another desktop process.
    // Resolve the queue entry against the persisted approval before using its plan.
    let row = store
        .get_orchestrator_plan(&submission.plan_id)
        .await
        .map_err(safe_store_error)?
        .ok_or(PLAN_CHANGED)?;
    let persisted: OrchestratorPlan =
        serde_json::from_str(&row.payload_json).map_err(|_| PLAN_CHANGED)?;
    if !persisted.background
        || !persisted.approved
        || persisted.approved_version != Some(persisted.version)
        || i64::try_from(persisted.version).ok() != Some(submission.plan_version)
        || persisted.repo_key != submission.repo_key
        || persisted.task_id.as_deref() != Some(submission.task_id.as_str())
    {
        return Err(PLAN_CHANGED.into());
    }
    let mut plans = state.plans.write().await;
    if let Some(current) = plans.get(&submission.plan_id) {
        if current.version > persisted.version {
            return Err(PLAN_CHANGED.into());
        }
        if current.version == persisted.version && current.updated_at >= persisted.updated_at {
            return Ok(current.clone());
        }
    }
    plans.insert(submission.plan_id.clone(), persisted.clone());
    Ok(persisted)
}

async fn run_baseline(
    app: &AppHandle,
    plan: &OrchestratorPlan,
    config: &ExecutionConfig,
    execution: &Execution,
    run: &PipelineRun,
) -> Result<Value, String> {
    let submission = &execution.submission;
    let store = &execution.store;
    let before = compute_workspace_fingerprint(&submission.worktree_path).await;
    if run.engine != LOCAL_TEST_ENGINE
        || plan_workspace_changed(plan, &before)
        || config.policy.as_ref().is_none_or(|p| p.rollout == "off")
        || store
            .pipeline_policy(&submission.repo_key)
            .await
            .map_err(safe_store_error)?
            .rollout
            == "off"
    {
        return Err(
            "baseline_unavailable::The approved starting checkout or policy has changed.".into(),
        );
    }
    let command = execution
        .test_command
        .as_ref()
        .ok_or("Missing baseline command")?;
    let (output, capture) = Box::pin(
        crate::commands::agent_cli_driver::pipeline_test::run_configured_test_captured(
            app,
            &run.id,
            &submission.worktree_path,
            command,
            ProcessLaunch {
                #[cfg(unix)]
                worker_role: None,
                execution,
                before: &before,
                model: None,
                evidence: None,
            },
            Duration::from_secs(super::DEFAULT_STEP_EXECUTION_TIMEOUT_SECS),
        ),
    )
    .await?;
    let after = compute_workspace_fingerprint(&submission.worktree_path).await;
    if execution.begin_result().await != Some(false) {
        capture.cleanup();
        return Err("cancelled::Baseline stopped.".into());
    }
    if after.fingerprint != before.fingerprint
        || after.head_commit != before.head_commit
        || after.fingerprint == "unavailable"
    {
        capture.cleanup();
        return Err("contract_violation::Project tests changed the initial workspace.".into());
    }
    let check = execution
        .sample_controlled(
            &output.content,
            output.exit_code,
            &after,
            true,
            Some(&capture),
        )
        .await;
    capture.cleanup();
    let status = if config.strict()
        && !matches!(
            check["classification"].as_str(),
            Some("passed" | "baseline_failure")
        ) {
        "blocked"
    } else {
        "completed"
    };
    Ok(
        json!({"status":status,"mode":"baseline","verification":check,"afterFingerprint":after.fingerprint,
            "headCommit":after.head_commit,"exitCode":output.exit_code}),
    )
}

fn worker_criteria(
    plan: &OrchestratorPlan,
    step: &super::OrchestratorPlanStep,
    strict: bool,
    criteria: &[String],
) -> Vec<String> {
    // Strict reviewers already have the numbered criteria in their goal.
    if strict
        && step.mode == StepExecutionMode::ReadOnly
        && !criteria.is_empty()
        && criteria == plan.acceptance_criteria
    {
        Vec::new()
    } else {
        plan.acceptance_criteria.clone()
    }
}

fn worker_goal(
    plan: &OrchestratorPlan,
    step: &super::OrchestratorPlanStep,
    run: &PipelineRun,
    strict: bool,
    criteria: &[String],
    paired: bool,
) -> String {
    let mut goal = if step.goal.is_empty() {
        plan.user_request.clone()
    } else {
        step.goal.clone()
    };
    if step.mode == StepExecutionMode::ReadOnly && strict {
        let rules = criteria::parse_acceptance_criteria_rules(criteria);
        goal.push_str("\nIndependently reproduce the following task checks. Do not change files or weaken tests. For each verified criterion output one line EVIDENCE <criterionId>: <method and observable result> (or EVIDENCE <number>: ...). For a reproduced failure output FAILED <criterionId>: <expected and actual result> and request changes. Never approve missing evidence or claim unexecuted test/runtime/real-device/human checks from file reads alone. Report unrelated project failures separately.\n");
        for rule in &rules {
            use std::fmt::Write;
            let _ = writeln!(
                goal,
                "{} [{}] (method: {}, build: {}): {}",
                rule.display_order,
                rule.criterion_id,
                rule.method.as_str(),
                rule.applicable_build.as_str(),
                rule.statement
            );
        }
    }
    if run.attempt > 1 && step.mode == StepExecutionMode::Write && step.state != "blocked" {
        goal.push_str("\nReproduce the specific failure first. Inspect prior attempts and explain what failed. Try a different approach and verify it. If blocked, describe the missing information instead of repeating the same change. Preserve all test assertions, unrelated behavior and the original scope.");
    }
    if paired && step.mode == StepExecutionMode::Write {
        goal.push_str("\nEnd your report with one HANDOFF: line for the next specialist. Give changed paths, observable behavior, checks and remaining uncertainty. Use plain text without commands, secrets, source code or user data.");
    }
    goal
}

async fn validate_launch(
    store: &LocalSnapshotStore,
    submission: &PipelinePlan,
    config: &ExecutionConfig,
    run: &PipelineRun,
) -> Result<(), String> {
    let level = config.turn.autonomy_level;
    let automatic = run.attempt > 1 && (config.approved_plan_rework || level == AutonomyLevel::L4);
    if config.test_command.is_some()
        && store
            .pipeline_test_command(&submission.repo_key)
            .await
            .map_err(safe_store_error)?
            != config.test_command
    {
        return Err("policy_changed::Project test authorization changed. Replan this task.".into());
    }
    if automatic && config.policy.as_ref().is_some_and(|p| p.rollout == "auto") {
        let current = store
            .pipeline_policy(&submission.repo_key)
            .await
            .map_err(safe_store_error)?;
        if current.rollout != "auto"
            || current
                .autonomy
                .as_deref()
                .is_some_and(|limit| format!("{level:?}").as_str() > limit)
        {
            return Err("policy_changed::Automatic dispatch has been disabled.".into());
        }
    }
    if let Some((milestone, ms_task)) = store
        .get_milestone_task_by_task_id(&submission.repo_key, &submission.task_id)
        .await
        .map_err(safe_store_error)?
    {
        if milestone.paused
            || milestone.cancelled
            || milestone.frozen
            || milestone.authorized_revision.is_none()
        {
            return Err(
                "milestone_paused::Milestone is paused, cancelled, frozen, or unauthorized.".into(),
            );
        }
        if matches!(
            ms_task.state.as_str(),
            "cancelled" | "frozen" | "invalidated"
        ) {
            return Err(format!(
                "dependency_invalidated::Milestone task '{}' is '{}' and cannot launch.",
                ms_task.task_key, ms_task.state
            ));
        }
        // Re-verify upstream artifacts exist AND match live source worktrees on disk right before launch.
        let _ = milestones::verify_upstream_artifacts_live(
            store,
            &submission.repo_key,
            &milestone.id,
            &ms_task.task_key,
        )
        .await?;
        let _ = store
            .set_milestone_task_state(
                &submission.repo_key,
                &milestone.id,
                &ms_task.task_key,
                "running",
                None,
            )
            .await;
    }
    Ok(())
}

async fn prepare_execution(
    config: &ExecutionConfig,
    plan: &OrchestratorPlan,
    store: &LocalSnapshotStore,
    submission: &PipelinePlan,
    run: &PipelineRun,
    lease: &str,
    cancel: CancellationToken,
) -> Result<Execution, String> {
    let helper = autonomy::is_helper(run);
    let fallback = autonomy::authorized_fallback(config, plan, store, run).await?;
    let recovery_revision = if helper || fallback.is_some() {
        if !config.recovery_enabled() || plan.autonomy_level != AutonomyLevel::L4 {
            return Err("approval_required::Automatic recovery is disabled.".into());
        }
        config.policy.as_ref().map(|p| p.revision)
    } else {
        None
    };
    Ok(Execution {
        fallback,
        recovery_revision,
        store: store.clone(),
        submission: submission.clone(),
        project_path: config.project_path.clone(),
        task_revision: config.task_revision,
        collaboration: config.options.collaboration.clone(),
        run_id: run.id.clone(),
        plan_step: (!autonomy::is_helper(run) && run.step_id != BASELINE_ID)
            .then(|| run.step_id.clone()),
        lease: lease.to_owned(),
        cancel,
        test_command: config
            .test_command
            .clone()
            .filter(|_| matches!(run.step_id.as_str(), TEST_STEP_ID | BASELINE_ID)),
    })
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
async fn run_step(
    app: &AppHandle,
    state: &McpInner,
    store: &LocalSnapshotStore,
    submission: &PipelinePlan,
    run: &PipelineRun,
    lease: &str,
    cancel: CancellationToken,
) -> Result<Value, String> {
    let config: ExecutionConfig = serde_json::from_str(&submission.execution_json)
        .map_err(|_| "The saved execution configuration is invalid.")?;
    wait_for_planning_turn(state, &config.planning_context_id, &cancel).await?;
    let plan = load_queued_plan(state, store, submission).await?;
    config.validate_plan(&plan)?;
    validate_launch(store, submission, &config, run).await?;
    let execution = prepare_execution(
        &config,
        &plan,
        store,
        submission,
        run,
        lease,
        cancel.clone(),
    )
    .await?;
    if autonomy::is_helper(run) {
        execution.check_task().await?;
        return Box::pin(autonomy::run(app, &plan, &config, &execution, run)).await;
    }
    if run.step_id == BASELINE_ID {
        return run_baseline(app, &plan, &config, &execution, run).await;
    }
    let step = execution.checked_step(&plan, run)?;
    let test_command = &execution.test_command;
    if test_command.is_none() {
        prepare_remote_context(app, store, &config).await?;
    }
    let strict = config.strict();
    let mut ctx = OrchestratorContext {
        context_id: run.id.clone(),
        worktree_path: plan.worktree_path.clone(),
        background_worktree_identity: Some(submission.worktree_identity.clone()),
        background_test_command: None,
        lead_tool: config.lead_tool,
        config: config.turn,
        attached_database_source_id: config.attached_database_source_id,
        allow_dynamic_db_tools: config.allow_dynamic_db_tools,
        allow_full_schema_db_mcp: config.allow_full_schema_db_mcp,
        selected_db_table_keys: config.selected_db_table_keys,
        cancel_token: cancel.clone(),
    };
    ctx.config.autonomy_level = plan.autonomy_level;
    let (mut member, target_tool) = checked_worker(&ctx, step, run, &execution)?;
    let mut goal = worker_goal(
        &plan,
        step,
        run,
        strict,
        &config.criteria,
        config.options.collaboration.is_some(),
    );
    if execution.fallback.is_some() && step.state == "blocked" {
        goal.push_str("\nThe previous provider failed before any tool or workspace action. This is a fresh session. Do not count the failed launch as an implementation attempt.");
    }
    let mut context = if test_command.is_none() {
        Some(
            continuity::attach_prior_execution(
                store,
                submission,
                run,
                &mut member,
                &mut goal,
                config.options.collaboration.as_ref().map(|_| &plan),
            )
            .await?,
        )
    } else {
        None
    };
    execution.prepare_fallback(step, &mut member, &mut context)?;
    let resolved_project_context = if test_command.is_none() {
        let context_purpose = match step.mode {
            StepExecutionMode::Write if run.attempt > 1 => {
                crate::commands::project_context::ContextPurpose::Rework
            }
            StepExecutionMode::Write => {
                crate::commands::project_context::ContextPurpose::Implementation
            }
            StepExecutionMode::ReadOnly | StepExecutionMode::Verify => {
                crate::commands::project_context::ContextPurpose::CodeReview
            }
        };
        let actual_tool = execution
            .fallback
            .as_ref()
            .and_then(|f| f.engine)
            .unwrap_or(target_tool);
        let actual_engine = engine_name(actual_tool);
        let root_path = Path::new(&config.project_path);
        let scope =
            project_scope(root_path).or_else(|_| project_scope(Path::new(&plan.worktree_path)))?;
        let _ = crate::commands::project_context::ensure_engine_sharing_allowed(
            store,
            &scope.repository_id,
            actual_engine,
            ctx.attached_database_source_id,
        )
        .await?;
        let session_binding_key = member
            .provider_session_id
            .as_deref()
            .filter(|sid| !sid.is_empty())
            .map(|sid| format!("provider:{actual_engine}:{sid}"));
        let task_rev_i64 = i64::try_from(config.task_revision).unwrap_or(0);
        let resolved = crate::commands::project_context::resolve_project_context_core(
            store,
            &scope.repository_id,
            root_path,
            &crate::commands::project_context::ResolveProjectContextInput {
                project_root: config.project_path.clone(),
                repo_key: Some(submission.repo_key.clone()),
                topic: None,
                task_id: Some(submission.task_id.clone()),
                task_revision: Some(task_rev_i64),
                paths: ctx.config.context_files.clone(),
                purpose: context_purpose,
                engine: actual_engine.to_owned(),
                budget_bytes: None,
                local_session_id: session_binding_key,
                current_instruction: Some(goal.clone()),
                required_constraints: plan.constraints.clone(),
            },
        )
        .await?;
        if resolved.has_critical_gaps {
            return Err(
                "context_blocked::Project context has unresolved critical gaps (decisions needing review, budget overflow, or sharing policy restriction)."
                    .into(),
            );
        }
        // Verify the stable task material fingerprint pinned at approval time (catching drift
        // between approval and first dispatch or mid-flight) while allowing same-revision
        // implementation -> review -> rework transitions across engines.
        crate::commands::project_context::pin_or_verify_task_context(
            store,
            &submission.task_id,
            task_rev_i64,
            &resolved,
        )
        .await?;
        if member.provider_session_id.is_some() && !resolved.session_reusable {
            member.provider_session_id = None;
            if let Some(ctx_val) = context.as_mut() {
                ctx_val["resumed"] = Value::Null;
                ctx_val["sessionInvalidatedReason"] = json!(resolved.session_invalidation_reason);
            }
        }
        if let Some(ctx_val) = context.as_mut() {
            ctx_val["projectContextDigest"] = json!(resolved.context_digest);
            ctx_val["projectContextDecisionIds"] = json!(
                resolved
                    .decisions
                    .iter()
                    .map(|d| d.id.as_str())
                    .collect::<Vec<_>>()
            );
        }
        Some(resolved)
    } else {
        None
    };
    let mut result = execute_prepared_step(
        state,
        &ctx,
        PreparedStepDispatch {
            member: &member,
            target_tool,
            mode: step.mode,
            title: step.title.clone(),
            goal,
            plan_id: Some(plan.id.clone()),
            step_id: Some(step.id.clone()),
            plan_version: Some(plan.version),
            acceptance_criteria: worker_criteria(&plan, step, strict, &config.criteria),
            constraints: plan.constraints.clone(),
            focus_paths: ctx.config.context_files.clone(),
            project_context: resolved_project_context
                .as_ref()
                .map(|item| item.rendered_prompt_block.clone())
                .filter(|block| !block.is_empty()),
            compare_engine: ctx.lead_tool,
            pipeline: Some(&execution),
        },
    )
    .await?;
    if let Some(resolved) = resolved_project_context.as_ref()
        && let Some(provider_sid) = result["providerSessionId"]
            .as_str()
            .filter(|sid| !sid.is_empty())
    {
        let binding_key = format!("provider:{}:{provider_sid}", resolved.engine);
        crate::commands::project_context::record_session_context_binding(
            store,
            &binding_key,
            &ctx.config.context_files,
            resolved,
        )
        .await?;
    }
    if let Some(context) = context {
        merge_step_context(&mut result, context);
    }
    Ok(result)
}

fn merge_step_context(result: &mut Value, mut context: Value) {
    if let Some(db_graph) = result
        .get("context")
        .and_then(|existing| existing.get("dbGraph"))
        .cloned()
        && let Some(obj) = context.as_object_mut()
    {
        obj.insert("dbGraph".to_string(), db_graph);
    }
    result["context"] = context;
}

fn checked_worker(
    ctx: &OrchestratorContext,
    step: &super::OrchestratorPlanStep,
    run: &PipelineRun,
    execution: &Execution,
) -> Result<(super::OrchestratorRosterMember, AgentNativeToolKind), String> {
    let alternate = execution.fallback.as_ref().and_then(|f| f.engine);
    let local_test = execution.test_command.is_some();
    let mut member = ctx
        .config
        .roster
        .iter()
        .find(|role| role.id == step.assignee_role_id)
        .cloned()
        .ok_or("plan_changed::The step's approved role is missing.")?;
    let target_tool = member
        .native_tool
        .filter(|tool| {
            (engine_name(alternate.unwrap_or(*tool)) == run.engine || local_test)
                && tool.supports_pipeline()
        })
        .ok_or("plan_changed::The step's approved engine has changed.")?;
    if member.is_lead
        || member.id == ctx.config.lead_role_id
        || (step.mode == StepExecutionMode::Write
            && member.default_read_only
            && !member.can_edit_workspace)
        || (step.mode != StepExecutionMode::Write && !supports_enforced_read_only(target_tool))
        || (ctx.config.autonomy_level == AutonomyLevel::L1 && run.decision_id.is_none())
    {
        return Err(
            "approval_required::The role or step approval cannot authorize this run.".into(),
        );
    }
    if !local_test
        && alternate.is_none()
        && let Some(team) = execution.collaboration.as_ref()
    {
        team.verify_launch_identity(
            step.mode == StepExecutionMode::Write,
            target_tool,
            member.model.as_deref(),
        )?;
    }
    member.cli_sandbox = Some(
        if step.mode == StepExecutionMode::Write {
            "workspace_write"
        } else {
            "plan_readonly"
        }
        .into(),
    );
    Ok((member, target_tool))
}

async fn prepare_remote_context(
    app: &AppHandle,
    store: &LocalSnapshotStore,
    config: &ExecutionConfig,
) -> Result<(), String> {
    ensure_remote_ai_allowed(store, None).await?;
    if config.allow_dynamic_db_tools && config.attached_database_source_id.is_some() {
        app.state::<AgentOrchestratorState>()
            .ensure_started(Some(app.clone()))
            .await?;
    }
    Ok(())
}

async fn wait_for_planning_turn(
    state: &McpInner,
    context_id: &str,
    cancel: &CancellationToken,
) -> Result<(), String> {
    let planning_turn = state
        .contexts
        .read()
        .await
        .get(context_id)
        .map(|ctx| ctx.cancel_token.clone());
    if let Some(planning_turn) = planning_turn {
        tokio::select! {
            () = cancel.cancelled() => return Err("cancelled::The pipeline step was cancelled.".into()),
            () = planning_turn.cancelled() => {}
        }
    }
    Ok(())
}

fn summarize_result(result: Result<Value, String>) -> (PipelineOutcome, Value) {
    let mut details = match result {
        Ok(details) => details,
        Err(error) => {
            let outcome = if error.starts_with("cancelled::") {
                PipelineOutcome::Cancelled
            } else {
                PipelineOutcome::Blocked
            };
            return (outcome, json!({ "error": error }));
        }
    };
    let error = details["error"].as_str().unwrap_or_default();
    let outcome = if error.starts_with("cancelled::") {
        PipelineOutcome::Cancelled
    } else if details["status"] == "blocked" {
        PipelineOutcome::Blocked
    } else if details["status"] == "completed"
        && match details["mode"].as_str() {
            Some("write" | "baseline" | "recovery") => true,
            Some("read_only") => details["specialistVerdict"] == "APPROVE",
            Some("verify") => {
                details["specialistVerdict"] == "PASS"
                    || details["verification"]["classification"] == "existing"
            }
            _ => false,
        }
    {
        PipelineOutcome::Completed
    } else {
        PipelineOutcome::Failed
    };
    if let Some(object) = details.as_object_mut() {
        object.remove("reportContent");
        object.remove("dirtyFilesDelta");
    }
    (outcome, details)
}

#[derive(Serialize)]
struct BoardRun {
    #[serde(flatten)]
    run: PipelineRun,
    model: Option<String>,
}

// Only expose the model sent at launch, never the checkout or profile in start_json.
fn launch_model(start: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Launch {
        model: String,
    }
    let launch = serde_json::from_str::<Launch>(start).ok()?;
    crate::commands::agent_cli_driver::validate_cli_model_id(&launch.model)
        .ok()
        .map(str::to_owned)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectPipeline {
    lead_requests: Vec<snapshot_store::lead_requests::LeadRequest>,
    milestones: Vec<snapshot_store::milestones::MilestoneGraph>,
    policy: PipelinePolicy,
    limits: PipelineProjectLimits,
    test_command: Option<PipelineTestCommand>,
    packaging: Option<PipelinePackagingConfig>,
    plans: Vec<snapshot_store::pipeline_store::PipelineBoardPlan>,
    runs: Vec<BoardRun>,
    events: Vec<PipelineEvent>,
    follow_up: follow_up::LeadFollowUpSnapshot,
}

#[tauri::command]
pub(crate) async fn get_agent_pipeline(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    after: i64,
) -> Result<ProjectPipeline, String> {
    verify_project(&app, &project_path, &repo_key)?;
    let store = &app_state.store;
    let (plans, raw_runs, events) = store
        .pipeline_snapshot(&repo_key, after)
        .await
        .map_err(safe_store_error)?;
    let policy = store
        .pipeline_policy(&repo_key)
        .await
        .map_err(safe_store_error)?;
    let lead_requests = lead::requests(store, &repo_key).await?;
    let milestones = milestones::list_live_milestones_for_ui(store, &repo_key).await?;
    let follow_up = follow_up::build_follow_up_snapshot_with_inputs(
        store,
        &repo_key,
        follow_up::FollowUpSnapshotInputs {
            milestones: &milestones,
            plans: &plans,
            runs: &raw_runs,
            lead_requests: &lead_requests,
        },
    )
    .await?;
    let runs = raw_runs
        .into_iter()
        .map(|mut run| {
            let model = run.start_json.as_deref().and_then(launch_model);
            run.result_json = run.result_json.as_deref().and_then(projection::for_board);
            BoardRun { run, model }
        })
        .collect();
    let snapshot = ProjectPipeline {
        lead_requests,
        milestones,
        packaging: store
            .pipeline_packaging(&repo_key)
            .await
            .map_err(safe_store_error)?,
        test_command: store
            .pipeline_test_command(&repo_key)
            .await
            .map_err(safe_store_error)?,
        limits: store
            .pipeline_project_limits(&repo_key)
            .await
            .map_err(safe_store_error)?,
        plans,
        runs,
        events,
        policy,
        follow_up,
    };
    if store
        .pipeline_policy(&repo_key)
        .await
        .map_err(safe_store_error)?
        .revision
        != snapshot.policy.revision
    {
        return Err("policy_changed::Refresh project settings.".into());
    }
    Ok(snapshot)
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum PipelineAction {
    SetPolicy {
        policy: PipelinePolicy,
    },
    CancelTask {
        plan_id: String,
        plan_version: i64,
    },
    ConfirmMerge {
        proof: snapshot_store::pipeline_store::PipelineMerge,
    },
    Pause {
        plan_id: String,
        plan_version: i64,
        paused: bool,
    },
    Cancel {
        run_id: String,
    },
    Decide {
        decision_id: String,
        approved: bool,
    },
    Recover {
        run_id: String,
        fingerprint: String,
        retry: bool,
    },
    RepairReview {
        run_id: String,
        fingerprint: String,
    },
    Configure {
        revision: i64,
        limits: PipelineProjectLimits,
    },
    SetTestCommand {
        revision: i64,
        command: Option<PipelineTestCommand>,
    },
    SetPackaging {
        revision: i64,
        config: Option<PipelinePackagingConfig>,
    },
}

#[tauri::command]
pub(crate) async fn update_agent_pipeline(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    action: PipelineAction,
) -> Result<bool, String> {
    verify_project(&app, &project_path, &repo_key)?;
    let store = &app_state.store;
    let changed = match action {
        PipelineAction::SetPolicy { policy } => store
            .set_pipeline_policy(&repo_key, &policy)
            .await
            .map(|()| true),
        PipelineAction::CancelTask {
            plan_id,
            plan_version,
        } => {
            store
                .cancel_pipeline_task(&repo_key, &plan_id, plan_version)
                .await
        }
        PipelineAction::ConfirmMerge { proof } => {
            let current = delivery::get_agent_pipeline_handoff(
                app.clone(),
                app_state.clone(),
                project_path,
                repo_key.clone(),
                proof.task_id.clone(),
            )
            .await?;
            if !current.is_some_and(|handoff| handoff.verifies_merge(&proof)) {
                return Ok(false);
            }
            store.complete_pipeline_merge(&repo_key, &proof).await
        }
        PipelineAction::Pause {
            plan_id,
            plan_version,
            paused,
        } => {
            store
                .set_pipeline_paused(&repo_key, &plan_id, plan_version, paused)
                .await
        }
        PipelineAction::Cancel { run_id } => store.cancel_pipeline_run(&repo_key, &run_id).await,
        PipelineAction::Decide {
            decision_id,
            approved,
        } => {
            store
                .resolve_pipeline_decision(&repo_key, &decision_id, approved)
                .await
        }
        PipelineAction::Recover {
            run_id,
            fingerprint,
            retry,
        } => {
            return recover_run(&app, &project_path, &repo_key, &run_id, &fingerprint, retry).await;
        }
        PipelineAction::RepairReview {
            run_id,
            fingerprint,
        } => {
            return rework::resume(&app, &project_path, &repo_key, &run_id, &fingerprint).await;
        }
        PipelineAction::Configure { limits, revision } => store
            .set_pipeline_project_limits_at(&repo_key, limits, Some(revision))
            .await
            .map(|()| true),
        PipelineAction::SetTestCommand { command, revision } => store
            .set_pipeline_test_command_at(&repo_key, command.as_ref(), Some(revision))
            .await
            .map(|()| true),
        PipelineAction::SetPackaging { config, revision } => store
            .set_pipeline_packaging_at(&repo_key, config.as_ref(), Some(revision))
            .await
            .map(|()| true),
    }
    .map_err(safe_store_error)?;
    if changed {
        queue_changed(&app, &repo_key);
    }
    Ok(changed)
}

#[cfg(target_os = "linux")]
async fn read_os_process_identity(pid: i64) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    let stat = tokio::fs::read_to_string(format!("/proc/{pid}/stat"))
        .await
        .ok()?;
    let close_paren = stat.rfind(')')?;
    let after_comm = stat.get(close_paren + 2..)?;
    let starttime = after_comm.split_whitespace().nth(19)?;
    let comm = tokio::fs::read_to_string(format!("/proc/{pid}/comm"))
        .await
        .ok()
        .map(|s| s.trim().to_owned())
        .unwrap_or_default();
    Some(format!("linux:{starttime}:{comm}"))
}

#[cfg(all(unix, not(target_os = "linux")))]
async fn read_os_process_identity(pid: i64) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    let output = tokio::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "lstart=,comm="])
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let info = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    (!info.is_empty()).then(|| format!("unix:{info}"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProcessLiveness {
    Exited,
    Alive,
    Unknown,
}

#[cfg(any(windows, test))]
fn evaluate_windows_probe(
    stdout: &str,
    success: bool,
    expected_identity: Option<&str>,
) -> ProcessLiveness {
    if !success {
        return ProcessLiveness::Unknown;
    }
    let trimmed = stdout.trim();
    if trimmed == "MISSING" {
        return ProcessLiveness::Exited;
    }
    let Some(rest) = trimmed.strip_prefix("ALIVE|") else {
        return ProcessLiveness::Unknown;
    };
    if rest.is_empty() {
        return ProcessLiveness::Unknown;
    }
    let actual = format!("win:{rest}");
    match expected_identity {
        Some(expected) if actual != expected => ProcessLiveness::Exited,
        _ => ProcessLiveness::Alive,
    }
}

#[cfg(any(unix, test))]
fn evaluate_unix_liveness(
    main_gone: bool,
    group_gone: bool,
    expected_identity: Option<&str>,
    actual_identity: Option<&str>,
) -> ProcessLiveness {
    if main_gone && group_gone {
        return ProcessLiveness::Exited;
    }
    if main_gone {
        return ProcessLiveness::Alive;
    }
    match expected_identity {
        Some(expected) => match actual_identity {
            Some(actual) if actual != expected => {
                // Only treat a reused PID as exited if the original process group is also gone.
                if group_gone {
                    ProcessLiveness::Exited
                } else {
                    ProcessLiveness::Unknown
                }
            }
            Some(_) => ProcessLiveness::Alive,
            None => ProcessLiveness::Unknown,
        },
        None => ProcessLiveness::Alive,
    }
}

#[cfg(windows)]
async fn read_os_process_identity(pid: i64) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    let script = format!(
        "$ErrorActionPreference='Stop'; $p = Get-CimInstance Win32_Process -Filter 'ProcessId = {pid}'; if ($p) {{ Write-Output \"ALIVE|$($p.CreationDate)|$($p.Name)\" }} else {{ Write-Output 'MISSING' }}"
    );
    let output = tokio::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout
        .trim()
        .strip_prefix("ALIVE|")
        .filter(|rest| !rest.is_empty())
        .map(|rest| format!("win:{rest}"))
}

#[cfg(not(any(unix, windows)))]
#[allow(clippy::unused_async)]
async fn read_os_process_identity(_pid: i64) -> Option<String> {
    None
}

#[cfg(unix)]
async fn check_process_liveness(pid: i64, expected_identity: Option<&str>) -> ProcessLiveness {
    use rustix::{
        io::Errno,
        process::{Pid, test_kill_process, test_kill_process_group},
    };
    let Some(raw_pid) = i32::try_from(pid).ok().and_then(Pid::from_raw) else {
        return ProcessLiveness::Unknown;
    };
    let main_gone = test_kill_process(raw_pid) == Err(Errno::SRCH);
    let group_gone = test_kill_process_group(raw_pid) == Err(Errno::SRCH);
    if main_gone {
        return evaluate_unix_liveness(main_gone, group_gone, expected_identity, None);
    }
    let actual_identity = if expected_identity.is_some() {
        read_os_process_identity(pid).await
    } else {
        None
    };
    evaluate_unix_liveness(
        main_gone,
        group_gone,
        expected_identity,
        actual_identity.as_deref(),
    )
}

#[cfg(windows)]
async fn check_process_liveness(pid: i64, expected_identity: Option<&str>) -> ProcessLiveness {
    if pid <= 0 {
        return ProcessLiveness::Unknown;
    }
    let script = format!(
        "$ErrorActionPreference='Stop'; $p = Get-CimInstance Win32_Process -Filter 'ProcessId = {pid}'; if ($p) {{ Write-Output \"ALIVE|$($p.CreationDate)|$($p.Name)\" }} else {{ Write-Output 'MISSING' }}"
    );
    let Ok(output) = tokio::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .kill_on_drop(true)
        .output()
        .await
    else {
        return ProcessLiveness::Unknown;
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    evaluate_windows_probe(&stdout, output.status.success(), expected_identity)
}

#[cfg(not(any(unix, windows)))]
#[allow(clippy::unused_async)]
async fn check_process_liveness(_pid: i64, _expected_identity: Option<&str>) -> ProcessLiveness {
    ProcessLiveness::Unknown
}

async fn process_has_exited(pid: i64, expected_identity: Option<&str>) -> bool {
    check_process_liveness(pid, expected_identity).await == ProcessLiveness::Exited
}

async fn wait_for_process_exit(pid: i64, expected_identity: Option<&str>, grace: Duration) -> bool {
    // Native CLIs can reap their main process before helpers in its group finish shutting down.
    tokio::time::timeout(grace, async {
        while !process_has_exited(pid, expected_identity).await {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .is_ok()
}

fn checkout_changed_since_launch(start_json: Option<&str>, current: &WorkspaceFingerprint) -> bool {
    start_json
        .and_then(|start| serde_json::from_str::<Value>(start).ok())
        .is_none_or(|baseline| {
            baseline["checkout"]["fingerprint"].as_str() != Some(current.fingerprint.as_str())
        })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecoveryPreview {
    workspace: WorkspaceFingerprint,
    requires_reapproval: bool,
}

async fn verify_recoverable_run(
    app: &AppHandle,
    project_path: &str,
    repo_key: &str,
    run_id: &str,
) -> Result<(PipelineRun, RecoveryPreview), String> {
    let store = &app.state::<AppState>().store;
    let run = store
        .get_pipeline_run(repo_key, run_id)
        .await
        .map_err(safe_store_error)?
        .filter(|run| {
            run.recovered_at_ms.is_none()
                && (run.state == PipelineRunState::Interrupted
                    || (run.state == PipelineRunState::Cancelled && run.cancel_requested)
                    || (run.state == PipelineRunState::Failed
                        && !run.writes
                        && run
                            .result_json
                            .as_deref()
                            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                            .is_some_and(|r| {
                                r["specialistVerdict"] == "REQUEST_CHANGES"
                                    && r["contractViolation"] == false
                                    && r["executionStatus"] == "completed"
                            })))
        })
        .ok_or("The run is no longer awaiting recovery.")?;
    match run.process_id {
        Some(pid) if process_has_exited(pid, run.process_identity.as_deref()).await => {}
        None if run.started_at_ms.is_none() || run.state == PipelineRunState::Cancelled => {}
        _ => return Err("The previous CLI process could not be confirmed stopped.".into()),
    }
    let submission = store
        .get_pipeline_plan(&run.plan_id, run.plan_version)
        .await
        .map_err(safe_store_error)?
        .ok_or("The submitted plan is unavailable.")?;
    let identity = checkout_identity(
        app,
        project_path,
        repo_key,
        Path::new(&submission.worktree_path),
    )
    .await?;
    if identity != submission.worktree_identity {
        return Err("The task worktree has been replaced.".into());
    }
    let config: ExecutionConfig = serde_json::from_str(&submission.execution_json)
        .map_err(|_| "The saved execution configuration is invalid.")?;
    let task = task_binding(store, &submission, true).await?;
    let current = compute_workspace_fingerprint(&submission.worktree_path).await;
    if current.head_commit.is_none() || current.fingerprint == "unavailable" {
        return Err("The worktree baseline is unavailable.".into());
    }
    let row = store
        .get_orchestrator_plan(&run.plan_id)
        .await
        .map_err(safe_store_error)?;
    let plan: Option<OrchestratorPlan> =
        row.and_then(|row| serde_json::from_str(&row.payload_json).ok());
    // A failed write may already have updated the plan's latest fingerprint.
    // Recovery must compare against the same checkout that this attempt started from.
    let interrupted_write_changed = run.writes
        && run.started_at_ms.is_some()
        && checkout_changed_since_launch(run.start_json.as_deref(), &current);
    let requires_reapproval = task.ensure_executable().is_err()
        || task.stage.as_deref() == Some("done")
        || task.revision != config.task_revision
        || interrupted_write_changed
        || (run.state == PipelineRunState::Failed
            && checkout_changed_since_launch(run.start_json.as_deref(), &current))
        || plan.as_ref().is_none_or(|plan| {
            i64::try_from(plan.version).ok() != Some(run.plan_version)
                || !plan.approved
                || plan.approved_version != Some(plan.version)
                || plan_workspace_changed(plan, &current)
        });
    Ok((
        run,
        RecoveryPreview {
            workspace: current,
            requires_reapproval,
        },
    ))
}

#[tauri::command]
pub(crate) async fn inspect_agent_pipeline_recovery(
    app: AppHandle,
    project_path: String,
    repo_key: String,
    run_id: String,
) -> Result<RecoveryPreview, String> {
    verify_project(&app, &project_path, &repo_key)?;
    Ok(
        verify_recoverable_run(&app, &project_path, &repo_key, &run_id)
            .await?
            .1,
    )
}

async fn recover_run(
    app: &AppHandle,
    project_path: &str,
    repo_key: &str,
    run_id: &str,
    fingerprint: &str,
    retry: bool,
) -> Result<bool, String> {
    let orchestrator = app.state::<AgentOrchestratorState>();
    let lifecycle = orchestrator.inner.lifecycle.read().await;
    if lifecycle.is_cancelled() {
        return Err("The local task store is being reset.".into());
    }
    let _gate = crate::code_view::managed_worktree::WORKTREE_ACTIVITY_GATE
        .lock()
        .await;
    let (run, preview) = verify_recoverable_run(app, project_path, repo_key, run_id).await?;
    if preview.workspace.fingerprint != fingerprint || (retry && preview.requires_reapproval) {
        return Err(
            "The worktree or plan changed. Inspect the current state before continuing.".into(),
        );
    }
    let state = &orchestrator.inner;
    let store = &app.state::<AppState>().store;
    if retry {
        // A corrective attempt may have reopened a completed step in SQLite
        // while this process still has the pre-correction plan cached.
        let submission = store
            .get_pipeline_plan(&run.plan_id, run.plan_version)
            .await
            .map_err(safe_store_error)?
            .ok_or("The submitted plan is unavailable.")?;
        load_queued_plan(state, store, &submission).await?;
    } else {
        let _ = ensure_plan_loaded_from_store(state, &run.plan_id).await;
    }
    let mut current = state.plans.write().await;
    if !store
        .recover_pipeline_run(repo_key, run_id, retry)
        .await
        .map_err(safe_store_error)?
    {
        return Ok(false);
    }
    let updated = current
        .get_mut(&run.plan_id)
        .filter(|plan| i64::try_from(plan.version).ok() == Some(run.plan_version))
        .map(|plan| {
            if let Some(step) = plan.steps.iter_mut().find(|step| step.id == run.step_id)
                && (matches!(step.state.as_str(), "running" | "cancelled")
                    || (retry && !run.writes && step.state == "failed"))
            {
                step.state = if retry { "pending" } else { "blocked" }.to_string();
            }
            if !retry {
                plan.status = "needs_changes".to_string();
            }
            plan.updated_at = Utc::now().to_rfc3339();
            plan.clone()
        });
    drop(current);
    if let Some(plan) = updated {
        persist_plan(state, &plan).await;
    }
    queue_changed(app, repo_key);
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_matches_cli_adapters_and_persisted_capacity_keys() {
        let mut limits = serde_json::to_value(PipelineProjectLimits::default()).unwrap();
        let keys = limits.as_object_mut().unwrap();
        assert!(keys.remove("project").is_some());
        for tool in registered_tools() {
            assert_eq!(serde_json::to_value(tool).unwrap(), engine_name(tool));
            assert_eq!(tool.supports_read_only(), supports_enforced_read_only(tool));
            assert_eq!(
                keys.remove(engine_name(tool)).is_some(),
                tool.supports_pipeline()
            );
        }
        assert!(keys.is_empty());
    }

    #[test]
    fn board_model_only_uses_explicit_valid_launch_ids() {
        assert_eq!(
            launch_model(r#"{"model":"gpt-6.2-sol","profile":"private"}"#).as_deref(),
            Some("gpt-6.2-sol")
        );
        for value in [
            r#"{"model":null}"#,
            "{}",
            "invalid",
            r#"{"model":"bad id"}"#,
        ] {
            assert_eq!(launch_model(value), None);
        }
    }

    #[test]
    fn read_only_task_cannot_be_queued_or_launched() {
        let mut task: TaskBinding = serde_json::from_value(json!({
            "deviceWorktreePath": "/review", "revision": 1, "interactionMode": "review"
        }))
        .unwrap();
        assert!(task.ensure_executable().is_err());
        task.interaction_mode = Some("develop".into());
        assert!(task.ensure_executable().is_ok());
    }

    #[tokio::test]
    async fn a_queued_revision_refreshes_a_worker_with_an_older_cached_plan() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let state = McpInner::default();
        let mut plan: OrchestratorPlan = serde_json::from_value(json!({
            "id": "plan",
            "repoKey": "repo",
            "taskId": "task",
            "worktreePath": "/fixture/checkout",
            "background": true,
            "version": 1,
            "approvedVersion": 1,
            "title": "Plan",
            "userRequest": "Fix the checkout",
            "acceptanceCriteria": [],
            "autonomyLevel": "L2",
            "approved": true,
            "status": "in_progress",
            "steps": [],
            "createdAt": "2026-12-11T00:00:00Z",
            "updatedAt": "2026-12-11T00:00:00Z"
        }))
        .unwrap();
        state
            .plans
            .write()
            .await
            .insert(plan.id.clone(), plan.clone());
        plan.version = 2;
        plan.approved_version = Some(2);
        plan.updated_at = "2026-12-11T00:01:00Z".into();
        store
            .upsert_orchestrator_plan(
                &plan.id,
                &plan.repo_key,
                &plan.worktree_path,
                &plan.status,
                &serde_json::to_string(&plan).unwrap(),
                &plan.created_at,
                &plan.updated_at,
            )
            .await
            .unwrap();
        let mut submission = PipelinePlan {
            plan_id: plan.id.clone(),
            plan_version: 2,
            repo_key: plan.repo_key,
            task_id: "task".into(),
            worktree_path: plan.worktree_path,
            worktree_identity: "fixture".into(),
            execution_json: String::new(),
            paused: false,
        };
        let loaded = load_queued_plan(&state, &store, &submission).await.unwrap();
        assert_eq!(loaded.version, 2);
        assert_eq!(state.plans.read().await[&submission.plan_id].version, 2);
        submission.plan_version = 1;
        assert!(load_queued_plan(&state, &store, &submission).await.is_err());
    }

    #[tokio::test]
    async fn waiting_for_lease_renewal_does_not_stall_a_step_holding_the_connection() {
        let connection = tokio::sync::Mutex::new(());
        let (acquired, step_acquired) = tokio::sync::oneshot::channel();
        let (renewing, monitor_started) = tokio::sync::oneshot::channel();
        let step = async {
            let _connection = connection.lock().await;
            acquired.send(()).unwrap();
            monitor_started.await.unwrap();
            7
        };
        let monitor = async {
            step_acquired.await.unwrap();
            renewing.send(()).unwrap();
            let _connection = connection.lock().await;
            std::future::pending::<()>().await;
        };
        let cancel = CancellationToken::new();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), drive_claim(step, monitor, &cancel))
                .await
                .unwrap(),
            7
        );
        assert!(!cancel.is_cancelled());
    }

    #[tokio::test]
    async fn a_queued_step_waits_for_its_planner_but_keeps_an_independent_cancel_token() {
        let state = McpInner::default();
        let lead = CancellationToken::new();
        state.contexts.write().await.insert("lead-turn".into(), OrchestratorContext {
            context_id: "lead-turn".into(),
            worktree_path: "/fixture/checkout".into(),
            background_worktree_identity: Some("fixture".into()),
            background_test_command: None,
            lead_tool: AgentNativeToolKind::Codex,
            config: serde_json::from_value(json!({
                "repoKey": "repo", "leadSessionId": "lead", "leadRoleId": "lead", "leadLabel": "Lead"
            })).unwrap(),
            attached_database_source_id: None,
            allow_dynamic_db_tools: false,
            allow_full_schema_db_mcp: false,
            selected_db_table_keys: Vec::new(),
            cancel_token: lead.clone(),
        });
        let background = CancellationToken::new();
        let wait = wait_for_planning_turn(&state, "lead-turn", &background);
        tokio::pin!(wait);
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut wait)
                .await
                .is_err()
        );
        lead.cancel();
        wait.await.unwrap();
        assert!(!background.is_cancelled());
        wait_for_planning_turn(&state, "restored-without-live-lead", &background)
            .await
            .unwrap();
    }

    #[test]
    fn queue_dependencies_require_an_affirmative_review_or_test_verdict() {
        for (mode, verdict, completed) in [
            ("read_only", Some("APPROVE"), true),
            ("read_only", Some("REQUEST_CHANGES"), false),
            ("read_only", None, false),
            ("verify", Some("PASS"), true),
            ("verify", Some("FAIL"), false),
            ("write", None, true),
        ] {
            let (outcome, details) = summarize_result(Ok(json!({
                "status": "completed", "mode": mode, "specialistVerdict": verdict,
                "artifactId": "evidence", "reportContent": "stored in the artifact"
            })));
            assert_eq!(matches!(outcome, PipelineOutcome::Completed), completed);
            assert_eq!(details["artifactId"], "evidence");
            assert!(details.get("reportContent").is_none());
        }
    }

    #[test]
    fn a_provider_failure_blocks_execution_without_a_verification_verdict() {
        for failure in ["rate_limit", "connection"] {
            let (outcome, details) = summarize_result(Ok(json!({
                "status": "blocked", "mode": "read_only", "executionStatus": "failed",
                "error": "cli_failed::Engine failure", "providerFailure": failure,
            })));
            assert!(matches!(outcome, PipelineOutcome::Blocked));
            assert_eq!(details["providerFailure"], failure);
            assert_eq!(details["specialistVerdict"], Value::Null);
        }
        let (outcome, _) = summarize_result(Ok(json!({
            "status": "failed", "mode": "verify", "executionStatus": "completed",
            "specialistVerdict": "FAIL", "localTest": { "exitCode": 7, "passed": false },
        })));
        assert!(matches!(outcome, PipelineOutcome::Failed));
    }

    #[test]
    fn interrupted_write_recovery_requires_the_original_launch_fingerprint() {
        let mut current = WorkspaceFingerprint {
            issue: None,
            head_commit: Some("reviewed-head".into()),
            fingerprint: "original".into(),
            dirty_files: Vec::new(),
        };
        let recorded = json!({ "checkout": current }).to_string();
        assert!(!checkout_changed_since_launch(Some(&recorded), &current));
        current.fingerprint = "partial-write".into();
        assert!(checkout_changed_since_launch(Some(&recorded), &current));
        assert!(checkout_changed_since_launch(None, &current));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn recovery_waits_for_the_owned_native_process_group_to_exit() {
        let mut child = tokio::process::Command::new("/bin/sleep")
            .arg("60")
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let pid = i64::from(child.id().unwrap());
        let identity = read_os_process_identity(pid).await;
        assert!(identity.is_some());
        assert!(!process_has_exited(pid, identity.as_deref()).await);
        // While the original process group is still alive, a mismatched stored identity MUST stay
        // Unknown and block recovery rather than treating the writer as exited.
        assert_eq!(
            check_process_liveness(pid, Some("unix:Thu Jan  1 00:00:00 1970 /bin/other")).await,
            ProcessLiveness::Unknown
        );
        assert!(!process_has_exited(pid, Some("unix:Thu Jan  1 00:00:00 1970 /bin/other")).await);
        child.kill().await.unwrap();
        assert_eq!(
            check_process_liveness(pid, identity.as_deref()).await,
            ProcessLiveness::Exited
        );
        assert!(process_has_exited(pid, identity.as_deref()).await);

        // Simulate OS PID reuse after the original process group is gone: a child inheriting the
        // parent's PGID has no live process group matching its own PID (`group_gone == true`).
        let mut reused = tokio::process::Command::new("/bin/sleep")
            .arg("60")
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let reused_pid = i64::from(reused.id().unwrap());
        let reused_identity = read_os_process_identity(reused_pid).await;
        assert!(reused_identity.is_some());
        assert_eq!(
            check_process_liveness(reused_pid, reused_identity.as_deref()).await,
            ProcessLiveness::Alive
        );
        assert_eq!(
            check_process_liveness(reused_pid, Some("unix:Thu Jan  1 00:00:00 1970 /bin/other"))
                .await,
            ProcessLiveness::Exited
        );
        assert!(
            process_has_exited(reused_pid, Some("unix:Thu Jan  1 00:00:00 1970 /bin/other")).await
        );
        reused.kill().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_native_process_group_can_finish_shutting_down_before_recovery() {
        let mut child = tokio::process::Command::new("/bin/sh")
            .args(["-c", "/bin/sleep 1 </dev/null >/dev/null 2>&1 &"])
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let pid = i64::from(child.id().unwrap());
        assert!(child.wait().await.unwrap().success());
        assert!(wait_for_process_exit(pid, None, PROCESS_EXIT_GRACE).await);
    }

    #[test]
    fn collaboration_launch_identity_blocks_antigravity_reviewer_and_model_mismatch() {
        let invalid: Collaboration = serde_json::from_value(json!({
            "developer": { "engine": "codex", "model": null },
            "reviewer": { "engine": "antigravity", "model": null }
        }))
        .unwrap();
        assert!(invalid.validate_assignment_only().is_err());
        assert!(
            invalid
                .verify_launch_identity(false, AgentNativeToolKind::Antigravity, None)
                .is_err()
        );

        let valid: Collaboration = serde_json::from_value(json!({
            "developer": { "engine": "antigravity", "model": null },
            "reviewer": { "engine": "codex", "model": "gpt-5.4" }
        }))
        .unwrap();
        assert!(valid.validate_assignment_only().is_ok());
        assert!(
            valid
                .verify_launch_identity(true, AgentNativeToolKind::Antigravity, None)
                .is_ok()
        );
        assert!(
            valid
                .verify_launch_identity(false, AgentNativeToolKind::Codex, Some("gpt-5.4"))
                .is_ok()
        );
        assert!(
            valid
                .verify_launch_identity(false, AgentNativeToolKind::Codex, Some("o3"))
                .is_err()
        );
        assert!(
            valid
                .verify_launch_identity(false, AgentNativeToolKind::ClaudeCode, Some("gpt-5.4"))
                .is_err()
        );
    }

    #[test]
    fn three_state_os_liveness_blocks_restart_on_probe_failure_or_live_process_group() {
        // Windows: PowerShell / CIM failure or empty output must be Unknown, NEVER Exited.
        assert_eq!(
            evaluate_windows_probe("", false, Some("win:2026|codex.exe")),
            ProcessLiveness::Unknown
        );
        assert_eq!(
            evaluate_windows_probe("", true, Some("win:2026|codex.exe")),
            ProcessLiveness::Unknown
        );
        assert_eq!(
            evaluate_windows_probe("unexpected error output", true, Some("win:2026|codex.exe")),
            ProcessLiveness::Unknown
        );
        assert_eq!(
            evaluate_windows_probe("MISSING\r\n", true, Some("win:2026|codex.exe")),
            ProcessLiveness::Exited
        );
        assert_eq!(
            evaluate_windows_probe("ALIVE|2026|codex.exe\r\n", true, Some("win:2026|codex.exe")),
            ProcessLiveness::Alive
        );
        assert_eq!(
            evaluate_windows_probe("ALIVE|2027|other.exe\r\n", true, Some("win:2026|codex.exe")),
            ProcessLiveness::Exited
        );

        // Unix: main+group both gone -> Exited; residual group -> Alive.
        assert_eq!(
            evaluate_unix_liveness(true, true, Some("unix:1"), None),
            ProcessLiveness::Exited
        );
        assert_eq!(
            evaluate_unix_liveness(true, false, Some("unix:1"), None),
            ProcessLiveness::Alive
        );
        // Unix: PID reused while original process group still alive -> Unknown (blocks restart).
        assert_eq!(
            evaluate_unix_liveness(false, false, Some("unix:old"), Some("unix:new")),
            ProcessLiveness::Unknown
        );
        // Unix: PID reused AND process group gone -> Exited.
        assert_eq!(
            evaluate_unix_liveness(false, true, Some("unix:old"), Some("unix:new")),
            ProcessLiveness::Exited
        );
        // Unix: OS identity read failed -> Unknown (blocks restart).
        assert_eq!(
            evaluate_unix_liveness(false, true, Some("unix:old"), None),
            ProcessLiveness::Unknown
        );
    }

    #[test]
    fn merging_continuity_context_preserves_db_graph_through_board_projection() {
        let mut step_result = json!({
            "status": "completed",
            "mode": "read_only",
            "specialistVerdict": "APPROVE",
            "context": {
                "dbGraph": {
                    "tools": [
                        { "name": "nodal_db_schema_diff_impact", "calls": 1 },
                        { "name": "nodal_db_table_code_refs", "calls": 2 }
                    ],
                    "tableCount": 3
                }
            }
        });
        let prior = json!({
            "stepId": "impl",
            "brief": "handoff",
            "engine": "codex",
            "planVersion": 2,
            "attempt": 1,
            "runId": "run-prev",
            "private": "should-be-stripped"
        });
        let continuity_context = json!({
            "resumed": prior,
            "sources": [prior],
            "projectContextDigest": "digest-123"
        });

        merge_step_context(&mut step_result, continuity_context);

        let projected_raw = projection::for_board(&step_result.to_string())
            .expect("board projection should succeed");
        assert!(!projected_raw.contains("should-be-stripped"));
        assert!(!projected_raw.contains("digest-123"));
        let projected: Value = serde_json::from_str(&projected_raw).unwrap();
        assert_eq!(projected["context"]["resumed"]["runId"], "run-prev");
        assert_eq!(projected["context"]["sources"][0]["stepId"], "impl");
        assert_eq!(projected["context"]["sources"][0]["brief"], "handoff");
        assert_eq!(
            projected["context"]["dbGraph"],
            json!({
                "tools": [
                    { "name": "nodal_db_schema_diff_impact", "calls": 1 },
                    { "name": "nodal_db_table_code_refs", "calls": 2 }
                ],
                "tableCount": 3
            })
        );
    }
}
