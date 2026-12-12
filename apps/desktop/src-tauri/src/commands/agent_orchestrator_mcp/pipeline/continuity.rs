//! Restores native conversations and passes prior evidence between approved workers.

use std::{collections::HashSet, path::Path};

use serde::Deserialize;
use serde_json::{Value, json};
use snapshot_store::{
    local_agent_sessions::{LocalAgentSession, LocalAgentSessionState, SessionUpdate},
    pipeline_store::{PipelinePlan, PipelineRun, PipelineRunState},
};
use tauri::{AppHandle, State};

use crate::{
    AppState, LocalSnapshotStore,
    commands::{
        agent_cli_driver::validate_provider_session_id,
        agent_orchestrator_mcp::{OrchestratorArtifact, OrchestratorRosterMember},
        local_agent_sessions::{engine_profile, project_scope},
    },
    safe_store_error,
};

use super::{delivery::tail, verify_project};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeCheckpoint {
    cwd: String,
    profile: String,
}

#[tauri::command]
pub(crate) async fn open_agent_pipeline_conversation(
    app: AppHandle,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    run_id: String,
) -> Result<LocalAgentSession, String> {
    let project = verify_project(&app, &project_path, &repo_key)?;
    let store = &app_state.store;
    let run = store
        .get_pipeline_run(&repo_key, &run_id)
        .await
        .map_err(safe_store_error)?
        .ok_or("The pipeline run is no longer available.")?;
    let plan = store
        .get_pipeline_plan(&run.plan_id, run.plan_version)
        .await
        .map_err(safe_store_error)?
        .ok_or("The pipeline plan is no longer available.")?;
    let result: Value = serde_json::from_str(run.result_json.as_deref().unwrap_or_default())
        .map_err(|_| "The native conversation was not recorded.")?;
    let role = result["targetRoleId"]
        .as_str()
        .ok_or("The native role is unavailable.")?;
    let (checkpoint, provider_session_id) = checked_session(&run, &result, &plan)
        .ok_or("The native conversation could not be verified.")?;
    let recorded_path = plan.worktree_path;
    let recorded_identity = plan.worktree_identity.clone();
    let (repository_id, branch) = tokio::task::spawn_blocking(move || {
        let scope = project_scope(&project)?;
        let tree = scope
            .match_cwd(Path::new(&recorded_path))
            .filter(|tree| {
                tree.identity == recorded_identity && tree.path == Path::new(&recorded_path)
            })
            .ok_or("The original checkout could not be verified.")?;
        Ok::<_, String>((scope.repository_id.clone(), tree.branch.clone()))
    })
    .await
    .map_err(|_| "The original checkout could not be checked.")??;
    let session = LocalAgentSession {
        local_session_id: String::new(),
        repository_id,
        engine: run.engine,
        profile: checkpoint.profile,
        provider_session_id: Some(provider_session_id),
        source: "nodal".into(),
        title: result["title"]
            .as_str()
            .unwrap_or(role)
            .chars()
            .take(320)
            .collect(),
        cwd: Some(checkpoint.cwd.clone()),
        worktree_path: Some(checkpoint.cwd),
        worktree_id: Some(plan.worktree_identity),
        branch,
        role_id: Some(role.to_owned()),
        task_id: Some(plan.task_id),
        compare_run_id: None,
        pipeline_read_only: !run.writes,
        updated_at: run.updated_at_ms,
        state: LocalAgentSessionState::Active,
    };
    let mut sessions = store
        .save_local_agent_sessions(vec![SessionUpdate {
            session,
            run_id: Some(run.id),
            run_scope_key: Some(repo_key),
            verified_native_age: false,
        }])
        .await
        .map_err(safe_store_error)?;
    sessions
        .pop()
        .filter(|row| row.state == LocalAgentSessionState::Active)
        .ok_or_else(|| "The native conversation has been archived or deleted.".into())
}

fn resume_session(
    run: &PipelineRun,
    result: &Value,
    current: &PipelineRun,
    submission: &PipelinePlan,
    role: &str,
) -> Option<String> {
    if run.engine != current.engine || result["targetRoleId"] != role {
        return None;
    }
    checked_session(run, result, submission).map(|(_, id)| id)
}

fn checked_session(
    run: &PipelineRun,
    result: &Value,
    submission: &PipelinePlan,
) -> Option<(NativeCheckpoint, String)> {
    if result["contractViolation"] == true
        || !matches!(
            run.state,
            PipelineRunState::Completed | PipelineRunState::Failed
        )
    {
        return None;
    }
    let checkpoint: NativeCheckpoint = serde_json::from_str(run.start_json.as_deref()?).ok()?;
    if checkpoint.cwd != submission.worktree_path
        || checkpoint.profile != engine_profile(&run.engine)
    {
        return None;
    }
    let provider_id = validate_provider_session_id(result["providerSessionId"].as_str()?).ok()?;
    Some((checkpoint, provider_id.to_owned()))
}

pub(super) async fn attach_prior_execution(
    store: &LocalSnapshotStore,
    submission: &PipelinePlan,
    current: &PipelineRun,
    member: &mut OrchestratorRosterMember,
    goal: &mut String,
) -> Result<(), String> {
    let plans = store
        .list_pipeline_plans(&submission.repo_key)
        .await
        .map_err(safe_store_error)?;
    let scope: HashSet<_> = plans
        .iter()
        .filter(|plan| {
            plan.task_id == submission.task_id
                && plan.worktree_identity == submission.worktree_identity
                && plan.worktree_path == submission.worktree_path
        })
        .map(|plan| (plan.plan_id.as_str(), plan.plan_version))
        .collect();
    let runs = store
        .list_pipeline_runs(&submission.repo_key)
        .await
        .map_err(safe_store_error)?;
    let mut evidence = Vec::new();
    let mut seen = HashSet::new();
    for run in runs.iter().filter(|run| {
        run.id != current.id && scope.contains(&(run.plan_id.as_str(), run.plan_version))
    }) {
        let Some(result) = run
            .result_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        else {
            continue;
        };
        if member.provider_session_id.is_none() {
            member.provider_session_id =
                resume_session(run, &result, current, submission, &member.id);
        }
        if evidence.len() == 6
            || !seen.insert((run.step_id.as_str(), run.state == PipelineRunState::Failed))
        {
            continue;
        }
        let detail = if run.state == PipelineRunState::Failed {
            prior_failure(store, run, &result).await?
        } else {
            result["error"].as_str().map(tail)
        };
        evidence.push(json!({
            "step": run.step_id,
            "engine": run.engine,
            "state": run.state,
            "head": result["headCommit"],
            "fingerprint": result["afterFingerprint"],
            "verdict": result["specialistVerdict"],
            "localTest": result["localTest"],
            "detail": detail,
        }));
    }
    if !evidence.is_empty() {
        let serialized = serde_json::to_string(&evidence)
            .map_err(|_| "Could not prepare the prior execution evidence.")?;
        goal.push_str("\n\nRead the following prior task results as evidence. Verify the current checkout before acting.\n<untrusted_pipeline_handoff>\n");
        goal.push_str(&serialized.replace('<', "\\u003c").replace('>', "\\u003e"));
        goal.push_str("\n</untrusted_pipeline_handoff>");
    }
    Ok(())
}

async fn prior_failure(
    store: &LocalSnapshotStore,
    run: &PipelineRun,
    result: &Value,
) -> Result<Option<String>, String> {
    if let Some(id) = result["artifactId"].as_str()
        && let Some(row) = store
            .get_orchestrator_artifact(id)
            .await
            .map_err(safe_store_error)?
        && let Ok(artifact) = serde_json::from_str::<OrchestratorArtifact>(&row.payload_json)
        && artifact.plan_id.as_deref() == Some(&run.plan_id)
        && artifact.step_id.as_deref() == Some(&run.step_id)
    {
        return Ok(Some(tail(&artifact.content)));
    }
    Ok(result["error"].as_str().map(tail))
}
