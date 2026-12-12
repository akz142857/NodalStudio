//! Delivery evidence for the current approved task revision and checkout.

use std::{collections::HashMap, path::Path};

use serde::{Deserialize, Serialize};
use snapshot_store::pipeline_store::{PipelinePlan, PipelineRun, PipelineRunState};
use tauri::{AppHandle, State};

use super::{
    AppState, ExecutionConfig, TEST_STEP_ID, checkout_identity, safe_store_error, task_binding,
    verify_project,
};
use crate::commands::agent_orchestrator_mcp::{
    OrchestratorArtifact, OrchestratorPlan, StepExecutionMode, WorkspaceFingerprint,
    compute_workspace_fingerprint, is_independent_verifier, plan_workspace_changed,
};

const MAX_REWORK_LOG_CHARS: usize = 2400;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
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
    artifact_id: Option<String>,
    error: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalProof {
    exit_code: Option<i32>,
    passed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HandoffStep {
    step_id: String,
    title: String,
    state: PipelineRunState,
    artifact_id: Option<String>,
    exit_code: Option<i32>,
    verdict: Option<String>,
    detail: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PipelineHandoff {
    #[serde(skip)]
    task_revision: u64,
    plan_id: String,
    plan_version: i64,
    phase: Phase,
    checkout: WorkspaceFingerprint,
    branch: Option<String>,
    head_sha: Option<String>,
    criteria: Vec<String>,
    steps: Vec<HandoffStep>,
    local_test_required: bool,
}

impl PipelineHandoff {
    pub(super) fn verifies_merge(
        &self,
        proof: &snapshot_store::pipeline_store::PipelineMerge,
    ) -> bool {
        i64::try_from(self.task_revision).ok() == Some(proof.task_revision)
            && self.phase == Phase::ReadyForPr
            && self.plan_id == proof.plan_id
            && self.plan_version == proof.plan_version
            && self.head_sha.as_ref() == Some(&proof.head_sha)
    }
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
    let start = text
        .char_indices()
        .rev()
        .nth(MAX_REWORK_LOG_CHARS)
        .map_or(0, |(offset, ch)| offset + ch.len_utf8());
    text[start..].trim().to_owned()
}

#[tauri::command]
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
        .list_pipeline_plans(&repo_key)
        .await
        .map_err(safe_store_error)?
        .into_iter()
        .find(|plan| plan.task_id == task_id)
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
    let worktree_path = submission.worktree_path.clone();
    let expected_head = checkout.head_commit.clone();
    let branch_head = tokio::task::spawn_blocking(move || {
        let repo = super::open_agent_checkout(Path::new(&worktree_path)).ok()?;
        matching_branch(&repo, expected_head.as_deref())
    })
    .await
    .map_err(|_| "worktree_changed::The task branch couldn't be inspected.")?;
    let runs = store
        .list_pipeline_runs(&repo_key)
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
    let steps = handoff_steps(store, &plan, &submission, &runs).await?;
    let (branch, head_sha) =
        branch_head.map_or((None, None), |(branch, sha)| (Some(branch), Some(sha)));
    Ok(Some(PipelineHandoff {
        task_revision: config.task_revision,
        plan_id: submission.plan_id,
        plan_version: submission.plan_version,
        phase,
        checkout,
        branch,
        head_sha,
        criteria: plan.acceptance_criteria,
        steps,
        local_test_required,
    }))
}

async fn handoff_steps(
    store: &crate::LocalSnapshotStore,
    plan: &OrchestratorPlan,
    submission: &PipelinePlan,
    runs: &HashMap<&str, &PipelineRun>,
) -> Result<Vec<HandoffStep>, String> {
    let mut steps = Vec::with_capacity(plan.steps.len());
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
            step_id: step.id.clone(),
            title: step.title.clone(),
            state: run.state,
            artifact_id,
            exit_code: result
                .as_ref()
                .and_then(|result| result.local_test)
                .and_then(|proof| proof.exit_code),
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
            updated_at_ms: 1,
            recovered_at_ms: None,
            result_json: Some(data.to_string()),
        }
    }

    #[test]
    fn delivery_requires_the_current_head_and_a_real_test_exit_code() {
        let (plan, submission) = fixture_plan();
        let mut checkout = WorkspaceFingerprint {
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
}
