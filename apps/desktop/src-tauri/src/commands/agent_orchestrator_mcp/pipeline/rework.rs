//! Automatic correction stays inside the approved task and its existing DAG.
use super::{
    AutonomyLevel, ExecutionConfig, LocalSnapshotStore, OrchestratorPlan, PipelinePlan,
    PipelineRun, StepExecutionMode, Value, build_plan_snapshot, task_binding,
};
use chrono::Utc;
use snapshot_store::pipeline_store::PipelineRework;
use std::collections::HashSet;
use tauri::Manager;

pub(super) fn inherits_default(
    policy: &super::PipelinePolicy,
    turn: &super::OrchestratorTurnConfig,
) -> bool {
    policy.default_lead_rework()
        && turn.lead_run_id.is_some()
        && matches!(turn.autonomy_level, AutonomyLevel::L3 | AutonomyLevel::L4)
}

/// A previously rejected task must never restart just because the app upgraded.
pub(super) async fn resume(
    app: &super::AppHandle,
    project: &str,
    repo: &str,
    id: &str,
    fingerprint: &str,
) -> Result<bool, String> {
    let orchestrator = app.state::<super::AgentOrchestratorState>();
    let lifecycle = orchestrator.inner.lifecycle.read().await;
    if lifecycle.is_cancelled() {
        return Ok(false);
    }
    let _gate = crate::code_view::managed_worktree::WORKTREE_ACTIVITY_GATE
        .lock()
        .await;
    let (run, preview) = super::verify_recoverable_run(app, project, repo, id).await?;
    if preview.requires_reapproval
        || preview.workspace.fingerprint != fingerprint
        || run.state != super::PipelineRunState::Failed
        || run.writes
    {
        return Ok(false);
    }
    let store = &app.state::<super::AppState>().store;
    let submission = store
        .get_pipeline_plan(&run.plan_id, run.plan_version)
        .await
        .map_err(super::safe_store_error)?
        .ok_or("Missing submission")?;
    let result: Value = serde_json::from_str(run.result_json.as_deref().unwrap_or_default())
        .map_err(|_| "Missing review")?;
    if result["afterFingerprint"] != fingerprint || result["specialistVerdict"] != "REQUEST_CHANGES"
    {
        return Ok(false);
    }
    let Some(fix) = prepare_inner(store, &submission, &run, &result, true).await else {
        return Ok(false);
    };
    let changed = store
        .resume_lead_rework(&submission, &run, &fix)
        .await
        .map_err(super::safe_store_error)?;
    if changed {
        super::emit_change(app, repo);
    }
    Ok(changed)
}

pub(super) async fn prepare(
    store: &LocalSnapshotStore,
    submission: &PipelinePlan,
    run: &PipelineRun,
    result: &Value,
) -> Option<PipelineRework> {
    prepare_inner(store, submission, run, result, false).await
}

async fn prepare_inner(
    store: &LocalSnapshotStore,
    submission: &PipelinePlan,
    run: &PipelineRun,
    result: &Value,
    requested: bool,
) -> Option<PipelineRework> {
    // Never treat an engine error, missing verdict or read-only violation as a code defect.
    if result["executionStatus"] != "completed"
        || result["contractViolation"] != false
        || result["status"] != "failed"
        || result["mutatedWorkspace"] != false
        || !matches!(
            result["specialistVerdict"].as_str(),
            Some("FAIL" | "REQUEST_CHANGES")
        )
    {
        return None;
    }
    let row = store.get_orchestrator_plan(&run.plan_id).await.ok()??;
    let mut plan: OrchestratorPlan = serde_json::from_str(&row.payload_json).ok()?;
    if plan.autonomy_level == AutonomyLevel::L1
        || (plan.autonomy_level == AutonomyLevel::L2 && !plan.approved_by_human)
        || !plan.background
        || !plan.approved
        || plan.approved_version != Some(plan.version)
        || i64::try_from(plan.version).ok()? != run.plan_version
        || plan.repo_key != submission.repo_key
        || plan.id != run.plan_id
        || plan.task_id.as_deref()? != submission.task_id
        || plan.approved_snapshot.as_ref()?
            != &build_plan_snapshot(
                &plan.repo_key,
                &plan.worktree_path,
                &plan.acceptance_criteria,
                &plan.constraints,
                &plan.steps,
            )
    {
        return None;
    }
    let config: ExecutionConfig = serde_json::from_str(&submission.execution_json).ok()?;
    if config.turn.autonomy_level != plan.autonomy_level || config.options.confirm_each {
        return None;
    }
    if let Some(policy) = &config.policy {
        let current = store.pipeline_policy(&submission.repo_key).await.ok()?;
        let inherited = inherits_default(policy, &config.turn)
            && current.default_lead_rework()
            && submission.task_id.starts_with("lead-")
            && !run.writes
            && run.engine != super::LOCAL_TEST_ENGINE
            && result["mode"] == "read_only"
            && result["beforeFingerprint"] == result["afterFingerprint"];
        let authorized = if inherited {
            config.approved_plan_rework || requested
        } else {
            policy.rollout == "auto"
                && current.rollout == "auto"
                && (config.approved_plan_rework || plan.autonomy_level == AutonomyLevel::L4)
        };
        if !authorized
            || (run.step_id == super::TEST_STEP_ID
                && !matches!(
                    result["verification"]["classification"].as_str(),
                    Some("regression" | "mixed")
                ))
        {
            return None;
        }
    } else if plan.autonomy_level != AutonomyLevel::L4 || requested {
        return None;
    }
    let task = task_binding(store, submission, false).await.ok()?;
    if task.stage.as_deref() == Some("done") || task.revision != config.task_revision {
        return None;
    }
    let failed = plan.steps.iter().find(|step| step.id == run.step_id)?;
    if failed.mode == StepExecutionMode::Write
        || failed.state != "failed"
        || failed.artifact_id.as_deref()? != result["artifactId"].as_str()?
        || failed.bound_diff_fingerprint.as_deref()? != result["afterFingerprint"].as_str()?
    {
        return None;
    }
    let writer_step = correction_target(&plan)?;
    // Reopen just the last implementation and invalidate every verification.
    // Keep dispatch counters, roles, constraints and approval snapshot intact.
    for step in &mut plan.steps {
        if step.id == writer_step || step.mode != StepExecutionMode::Write {
            // A completed rejection is a verdict about this checkout, not an
            // engine failure. The store commits this reset only for fresh evidence.
            if step.id == run.step_id && config.options.budget.is_none() {
                step.consecutive_failures = 0;
            }
            step.state = "pending".into();
            step.stale = false;
            step.artifact_id = None;
            step.bound_diff_fingerprint = None;
            step.specialist_verdict = None;
        }
    }
    plan.updated_at = Utc::now().to_rfc3339();
    Some(PipelineRework {
        expected_plan: row.payload_json,
        updated_plan: serde_json::to_string(&plan).ok()?,
        writer_step,
    })
}

// A unique final writer must precede every check. If there is no unambiguous
// assignee, leave the evidence for the Lead instead of guessing a new scope.
fn correction_target(plan: &OrchestratorPlan) -> Option<String> {
    let writers: HashSet<_> = plan
        .steps
        .iter()
        .filter(|s| s.mode == StepExecutionMode::Write)
        .map(|s| s.id.as_str())
        .collect();
    let mut final_writers = writers.clone();
    for step in plan
        .steps
        .iter()
        .filter(|s| s.mode == StepExecutionMode::Write)
    {
        if step.state != "completed" || step.stale || step.contract_violation {
            return None;
        }
        for dep in &step.depends_on {
            if !writers.contains(dep.as_str()) {
                return None;
            }
            final_writers.remove(dep.as_str());
        }
    }
    if final_writers.len() != 1 {
        return None;
    }
    let writer = *final_writers.iter().next()?;
    let mut covered = HashSet::from([writer]);
    loop {
        let before = covered.len();
        for step in &plan.steps {
            if step
                .depends_on
                .iter()
                .any(|id| covered.contains(id.as_str()))
            {
                covered.insert(step.id.as_str());
            }
        }
        if before == covered.len() {
            break;
        }
    }
    plan.steps
        .iter()
        .all(|s| s.mode == StepExecutionMode::Write || covered.contains(s.id.as_str()))
        .then(|| writer.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    use super::super::{
        McpInner, PipelineClaimLimits, PipelineOutcome, PipelineRunState, PipelineStep,
        load_queued_plan,
    };

    fn fixture_plan() -> OrchestratorPlan {
        serde_json::from_value(json!({
            "id":"p","repoKey":"r","version":1,"title":"Calculator","userRequest":"Fix totals",
            "acceptanceCriteria":[],"autonomyLevel":"L4","approved":true,"status":"in_progress",
            "createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z",
            "steps":[
                {"id":"build","title":"Code","assigneeRoleId":"a","assigneeLabel":"Dev","mode":"write","goal":"Fix","state":"completed"},
                {"id":"test","title":"Test","assigneeRoleId":"b","assigneeLabel":"Test","mode":"verify","goal":"Check","state":"completed","dependsOn":["build"]},
                {"id":"check","title":"Review","assigneeRoleId":"b","assigneeLabel":"Review","mode":"read_only","goal":"Check","state":"failed","dependsOn":["test"]}
            ]
        })).unwrap()
    }

    async fn queue_review(
        store: &LocalSnapshotStore,
        worktree_path: &str,
        level: AutonomyLevel,
    ) -> (OrchestratorPlan, PipelinePlan) {
        let mut plan = fixture_plan();
        plan.autonomy_level = level;
        plan.approved_by_human = level == AutonomyLevel::L2;
        let mut policy = store.pipeline_policy("r").await.unwrap();
        policy.autonomy = Some(format!("{level:?}"));
        policy.rollout = "auto".into();
        store.set_pipeline_policy("r", &policy).await.unwrap();
        plan.background = true;
        plan.worktree_path = worktree_path.into();
        plan.task_id = Some("task".into());
        plan.approved_version = Some(1);
        plan.steps[2].artifact_id = Some("proof".into());
        plan.steps[2].consecutive_failures = 3;
        plan.steps[2].attempt = 3;
        plan.steps[2].bound_diff_fingerprint = Some("fp".into());
        plan.approved_snapshot = Some(build_plan_snapshot(
            &plan.repo_key,
            &plan.worktree_path,
            &plan.acceptance_criteria,
            &plan.constraints,
            &plan.steps,
        ));
        store
            .upsert_orchestrator_plan(
                "p",
                "r",
                worktree_path,
                &plan.status,
                &serde_json::to_string(&plan).unwrap(),
                &plan.created_at,
                &plan.updated_at,
            )
            .await
            .unwrap();
        let submission = PipelinePlan {
            plan_id: plan.id.clone(),
            plan_version: 1,
            repo_key: plan.repo_key.clone(),
            task_id: "task".into(),
            worktree_path: plan.worktree_path.clone(),
            worktree_identity: "tree".into(),
            paused: false,
            execution_json: json!({
                "projectPath":worktree_path,"taskRevision":1,"planningContextId":"c","leadTool":"codex",
                "options":super::super::Options::default(),
                "approvedPlanRework":true,"policy":store.pipeline_policy("r").await.unwrap(),
                "turnV2":{"repoKey":"r","leadSessionId":"s","leadRoleId":"lead","leadLabel":"Lead","autonomyLevel":level},
                "allowDynamicDbTools":false,"allowFullSchemaDbMcp":false,"selectedDbTableKeys":[]
            }).to_string(),
        };
        let steps: Vec<_> = plan
            .steps
            .iter()
            .map(|step| PipelineStep {
                id: step.id.clone(),
                engine: "codex".into(),
                writes: step.mode == StepExecutionMode::Write,
                dependencies: step.depends_on.clone(),
                state: if step.state == "completed" {
                    PipelineRunState::Completed
                } else {
                    PipelineRunState::Queued
                },
            })
            .collect();
        assert!(store.enqueue_pipeline(&submission, &steps).await.unwrap());
        (plan, submission)
    }

    #[tokio::test]
    async fn review_rejection_reopens_the_approved_writer_and_all_checks() {
        for level in [AutonomyLevel::L2, AutonomyLevel::L3, AutonomyLevel::L4] {
            check_review_rework(level).await;
        }
    }

    async fn check_review_rework(level: AutonomyLevel) {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let worktree = tempfile::tempdir().unwrap();
        let worktree_path = crate::file_access::normalize_path(worktree.path());
        let worktree_path = worktree_path.to_str().unwrap();
        let (plan, submission) = queue_review(&store, worktree_path, level).await;
        let claim = || {
            store.claim_pipeline_run(
                "codex",
                PipelineClaimLimits {
                    project: 2,
                    engine: 1,
                    lease_ms: 60_000,
                },
            )
        };
        let run = claim().await.unwrap().unwrap();
        assert_eq!(run.step_id, "check");
        let lease = run.lease_token.as_deref().unwrap();
        assert!(
            store
                .start_pipeline_run(&run.id, lease, "{}", 16)
                .await
                .unwrap()
        );
        let result = json!({"executionStatus":"completed","status":"failed","contractViolation":false,
            "mutatedWorkspace":false,"specialistVerdict":"REQUEST_CHANGES","artifactId":"proof",
            "afterFingerprint":"fp","mode":"read_only"});
        let task = |revision: u64| {
            serde_json::from_value(json!({
                "entityType":"agent_task","scopeKey":"r","recordKey":"task","status":"open",
                "payloadJson":json!({"deviceWorktreePath":worktree_path,"revision":revision}).to_string()
            }))
            .unwrap()
        };
        store.upsert_workspace_record(&task(2)).await.unwrap();
        assert!(prepare(&store, &submission, &run, &result).await.is_none());
        store.upsert_workspace_record(&task(1)).await.unwrap();
        let mut violation = result.clone();
        violation["contractViolation"] = json!(true);
        assert!(
            prepare(&store, &submission, &run, &violation)
                .await
                .is_none()
        );
        let fix = prepare(&store, &submission, &run, &result).await.unwrap();
        assert!(
            store
                .finish_pipeline_run_with_rework(
                    &run.id,
                    lease,
                    PipelineOutcome::Failed,
                    &result.to_string(),
                    Some(&fix)
                )
                .await
                .unwrap()
        );
        let next = claim().await.unwrap().unwrap();
        assert_eq!(next.step_id, "build");
        assert_eq!(next.attempt, 2);
        let state = McpInner::default();
        state
            .plans
            .write()
            .await
            .insert(plan.id.clone(), plan.clone());
        let loaded = load_queued_plan(&state, &store, &submission).await.unwrap();
        assert_eq!(loaded.autonomy_level, level);
        assert_eq!(loaded.approved_by_human, plan.approved_by_human);
        assert_eq!(loaded.approved_snapshot, plan.approved_snapshot);
        assert_eq!(loaded.steps[2].consecutive_failures, 0);
        assert_eq!(loaded.steps[2].attempt, 3);
        assert!(
            loaded
                .steps
                .iter()
                .all(|s| s.state == "pending" && s.artifact_id.is_none())
        );
    }

    #[test]
    fn only_unconfigured_lead_tasks_at_l3_or_l4_inherit_review_corrections() {
        let mut policy = super::super::PipelinePolicy {
            revision: 0,
            autonomy: None,
            rollout: "observe".into(),
        };
        let mut turn:super::super::OrchestratorTurnConfig=serde_json::from_value(json!({
            "repoKey":"r","leadSessionId":"s","leadRoleId":"lead","leadLabel":"Lead","autonomyLevel":"L3"
        })).unwrap();
        assert!(!inherits_default(&policy, &turn));
        turn.lead_run_id = Some("receipt".into());
        assert!(inherits_default(&policy, &turn));
        turn.autonomy_level = AutonomyLevel::L1;
        assert!(!inherits_default(&policy, &turn));
        turn.autonomy_level = AutonomyLevel::L2;
        assert!(!inherits_default(&policy, &turn));
        turn.autonomy_level = AutonomyLevel::L4;
        assert!(inherits_default(&policy, &turn));
        policy.revision = 1;
        assert!(!inherits_default(&policy, &turn));
    }

    #[test]
    fn corrections_need_one_final_writer_before_all_checks() {
        let mut plan = fixture_plan();
        assert_eq!(correction_target(&plan).as_deref(), Some("build"));
        plan.steps[0].stale = true;
        assert!(correction_target(&plan).is_none());
        plan.steps[0].stale = false;
        plan.steps[2].depends_on.clear();
        assert!(correction_target(&plan).is_none());
        let mut other = plan.steps[0].clone();
        other.id = "other".into();
        plan.steps[2].depends_on = vec!["other".into()];
        plan.steps.push(other);
        assert!(correction_target(&plan).is_none());
    }
}
