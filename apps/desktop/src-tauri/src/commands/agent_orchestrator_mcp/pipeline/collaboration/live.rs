//! Opt-in acceptance using two real CLI models, an isolated Git repository
//! and the same queue, CLI arguments, artifact handoff and verdict parser.
use super::super::{
    LocalSnapshotStore, PipelineClaimLimits, PipelineOutcome, PipelinePlan, PipelineRun,
    PipelineRunState, compute_workspace_fingerprint, continuity::attach_prior_execution,
    pipeline_steps,
};
use super::{AgentNativeToolKind, OrchestratorRosterMember, StepExecutionMode};
use crate::commands::{
    agent_cli_driver::{
        CliLaunchExtras, CliRuntimeLaunchOptions, build_lead_orchestrator_prompt,
        parse_cli_output_line, prepare_cli_launch,
    },
    agent_orchestrator_mcp::{
        AgentOrchestratorState, AutonomyLevel, OrchestratorMode, OrchestratorPlan,
        OrchestratorTurnConfig, build_specialist_prompt, parse_specialist_verdict,
    },
    agent_tools::resolve_native_tool_binary,
};
use serde_json::json;
use std::time::Duration;

async fn execute(
    path: &str,
    member: &OrchestratorRosterMember,
    goal: &str,
    mode: StepExecutionMode,
    criteria: &[String],
) -> String {
    let tool = member.native_tool.unwrap();
    let before = compute_workspace_fingerprint(path).await;
    let prompt = build_specialist_prompt(
        member,
        "Test Lead",
        mode,
        "CSV encoding",
        goal,
        criteria,
        &[
            "Work only inside this temporary directory. No network tools, subagents or commits."
                .into(),
        ],
        &[],
        &before,
    );
    let prepared = prepare_cli_launch(
        tool,
        &prompt,
        None,
        &CliLaunchExtras {
            runtime: CliRuntimeLaunchOptions {
                model: member.model.clone(),
                cli_sandbox: member.cli_sandbox.clone(),
                ..Default::default()
            },
            read_only: mode == StepExecutionMode::ReadOnly,
            headless_specialist: true,
            ..Default::default()
        },
    )
    .unwrap();
    let mut args = prepared.args;
    if tool == AgentNativeToolKind::Codex {
        args.insert(1, "--ephemeral".into());
    }
    let mut command =
        tokio::process::Command::new(resolve_native_tool_binary(tool).expect("Codex CLI required"));
    command
        .args(args)
        .envs(prepared.extra_env)
        .current_dir(path)
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_mins(2), command.output())
        .await
        .unwrap()
        .unwrap();
    assert!(
        output.status.success(),
        "CLI failed for {:?}: {:?}",
        member.model,
        output.status.code()
    );
    let report: String = String::from_utf8_lossy(&output.stdout)
        .lines()
        .flat_map(|line| parse_cli_output_line("test", tool, line))
        .filter(|event| event.kind == "delta")
        .filter_map(|event| event.text)
        .collect();
    if mode == StepExecutionMode::ReadOnly {
        let after = compute_workspace_fingerprint(path).await;
        assert_ne!(before.fingerprint, "unavailable");
        assert_eq!(before.fingerprint, after.fingerprint);
        assert_eq!(before.head_commit, after.head_commit);
    }
    report
}

async fn start(store: &LocalSnapshotStore, engine: &str, expected: &str) -> PipelineRun {
    let run = store
        .claim_pipeline_run(
            engine,
            PipelineClaimLimits {
                project: 2,
                engine: 2,
                lease_ms: 180_000,
            },
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(run.step_id, expected);
    assert!(
        store
            .start_pipeline_run(&run.id, run.lease_token.as_deref().unwrap(), "{}", 16)
            .await
            .unwrap()
    );
    run
}

async fn finish(store: &LocalSnapshotStore, run: &PipelineRun, result: serde_json::Value) {
    let (outcome, details) = super::super::summarize_result(Ok(result));
    assert!(matches!(outcome, PipelineOutcome::Completed));
    assert!(
        store
            .finish_pipeline_run(
                &run.id,
                run.lease_token.as_deref().unwrap(),
                outcome,
                &details.to_string()
            )
            .await
            .unwrap()
    );
}

fn isolated_repo() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_str().unwrap();
    assert!(
        std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(path)
            .status()
            .unwrap()
            .success()
    );
    dir
}

fn fixture(
    path: &str,
) -> (
    super::OrchestratorTurnConfig,
    super::super::OrchestratorPlan,
) {
    let (mut turn, mut plan) = super::tests::fixture();
    let pair = turn.collaboration.as_mut().unwrap();
    pair.developer.engine = match std::env::var("NODAL_TEST_ENGINE").as_deref() {
        Ok("antigravity") => AgentNativeToolKind::Antigravity,
        Ok("codex") | Err(_) => AgentNativeToolKind::Codex,
        _ => panic!("Use codex or antigravity"),
    };
    pair.developer.model = Some(std::env::var("NODAL_TEST_WRITER").unwrap());
    pair.reviewer.model = Some(std::env::var("NODAL_TEST_REVIEWER").unwrap());
    for ((step, worker), assignment) in plan
        .steps
        .iter_mut()
        .zip(&mut turn.roster)
        .zip([&pair.developer, &pair.reviewer])
    {
        worker.native_tool = Some(assignment.engine);
        worker.model.clone_from(&assignment.model);
        step.assignee_tool = worker.native_tool;
        step.assignee_model.clone_from(&worker.model);
    }
    turn.collaboration
        .as_ref()
        .unwrap()
        .validate(&turn, &plan.steps)
        .unwrap();
    path.clone_into(&mut plan.worktree_path);
    (turn, plan)
}

// Exercise the real planning prompt and MCP tool. In headless tests the endpoint stores
// the approved plan in memory. The test takes over at the desktop enqueue boundary.
async fn plan_with_codex(
    path: &str,
    turn: &mut OrchestratorTurnConfig,
    model: String,
) -> OrchestratorPlan {
    let state = AgentOrchestratorState::default();
    turn.autonomy_level = AutonomyLevel::L3;
    turn.orchestrator_mode = OrchestratorMode::Orchestrate;
    turn.task_id = Some("task".into());
    let (mut endpoint, _guard) = state
        .register_turn_context(
            None,
            path.into(),
            AgentNativeToolKind::Codex,
            turn.clone(),
            None,
        )
        .await
        .unwrap();
    turn.background_project_path = Some(path.into());
    let prompt = build_lead_orchestrator_prompt(
        turn,
        "Plan only. Use the nodal_plan_upsert tool once. Create result.csv with LF endings, header name, and one quoted field containing Ada, Lovelace. No other changes. Use exactly two steps with IDs build and review in that order. Do not run commands or dispatch work.",
    );
    endpoint.queue_planning = true;
    let mut prepared = prepare_cli_launch(
        AgentNativeToolKind::Codex,
        &prompt,
        None,
        &CliLaunchExtras {
            read_only: true,
            mcp_endpoints: vec![endpoint],
            runtime: CliRuntimeLaunchOptions {
                model: Some(model),
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    prepared.args.insert(1, "--ephemeral".into());
    let before = compute_workspace_fingerprint(path).await;
    let mut command = tokio::process::Command::new(
        resolve_native_tool_binary(AgentNativeToolKind::Codex).unwrap(),
    );
    command
        .args(prepared.args)
        .envs(prepared.extra_env)
        .current_dir(path)
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_mins(2), command.output())
        .await
        .unwrap()
        .unwrap();
    assert!(output.status.success(), "Lead CLI failed");
    assert_eq!(
        before.fingerprint,
        compute_workspace_fingerprint(path).await.fingerprint
    );
    let plans = state.inner.plans.read().await;
    assert_eq!(plans.len(), 1, "Lead did not submit exactly one MCP plan");
    let plan = plans.values().next().unwrap().clone();
    assert!(plan.approved);
    assert_eq!(plan.steps.len(), 2);
    assert_eq!(plan.steps[0].id, "build");
    assert_eq!(plan.steps[1].id, "review");
    turn.collaboration
        .as_ref()
        .unwrap()
        .validate(turn, &plan.steps)
        .unwrap();
    plan
}

#[tokio::test]
#[ignore = "Uses signed-in CLIs on a disposable task. Set NODAL_TEST_WRITER, NODAL_TEST_REVIEWER and optionally NODAL_TEST_ENGINE=antigravity."]
async fn live_paired_csv() {
    let dir = isolated_repo();
    let path = dir.path().to_str().unwrap();
    let (mut turn, mut plan) = fixture(path);
    if let Ok(model) = std::env::var("NODAL_TEST_LEAD") {
        plan = plan_with_codex(path, &mut turn, model).await;
    }
    let engine = super::super::engine_name(turn.roster[0].native_tool.unwrap());
    let (store, submission, _) = enqueue_fixture(&plan, path, false).await;
    let now = chrono::Utc::now().to_rfc3339();
    let writer = start(&store, engine, "build").await;
    let before = compute_workspace_fingerprint(path).await;
    let goal = super::super::worker_goal(&plan, &plan.steps[0], &writer, false, &[], true);
    let criteria = ["Only result.csv with header name, then one quoted field containing Ada, Lovelace. Use LF endings.".into()];
    let report = execute(
        path,
        &turn.roster[0],
        &goal,
        StepExecutionMode::Write,
        &criteria,
    )
    .await;
    assert_eq!(
        std::fs::read_to_string(dir.path().join("result.csv")).unwrap(),
        "name\n\"Ada, Lovelace\"\n"
    );
    let after = compute_workspace_fingerprint(path).await;
    let artifact = json!({"id":"art","repoKey":"repo","planId":plan.id,"stepId":"build","delegationId":"dispatch",
        "targetRoleId":"writer","targetRoleLabel":"Dev","targetTool":engine,"mode":"write","title":"Build",
        "beforeFingerprint":before.fingerprint,"afterFingerprint":after.fingerprint,"contractViolation":false,
        "dirtyFilesDelta":after.dirty_files,"crossEngine":engine != "codex","createdAt":now,"content":report});
    store
        .upsert_orchestrator_artifact(
            "art",
            "repo",
            Some(&plan.id),
            Some("build"),
            "dispatch",
            &artifact.to_string(),
            &now,
        )
        .await
        .unwrap();
    finish(&store,&writer,json!({"status":"completed","executionStatus":"completed","contractViolation":false,"mode":"write",
        "artifactId":"art","targetRoleId":"writer","delegationId":"dispatch","afterFingerprint":after.fingerprint})).await;
    plan.steps[0].state = "completed".into();
    plan.steps[0].artifact_id = Some("art".into());
    let review = start(&store, "codex", "review").await;
    let mut goal = super::super::worker_goal(&plan, &plan.steps[1], &review, false, &[], true);
    let context = attach_prior_execution(
        &store,
        &submission,
        &review,
        &mut turn.roster[1],
        &mut goal,
        Some(&plan),
    )
    .await
    .unwrap();
    assert_eq!(context["sources"][0]["brief"], "handoff");
    let reply = execute(
        path,
        &turn.roster[1],
        &goal,
        StepExecutionMode::ReadOnly,
        &criteria,
    )
    .await;
    let verdict = parse_specialist_verdict(StepExecutionMode::ReadOnly, &reply);
    assert_eq!(verdict.as_deref(), Some("APPROVE"));
    finish(&store,&review,json!({"status":"completed","mode":"read_only","specialistVerdict":verdict,"context":context})).await;
    let runs = store.pipeline_submission_runs(&submission).await.unwrap();
    assert_eq!(runs.len(), 2);
    assert!(
        runs.iter()
            .all(|run| run.state == PipelineRunState::Completed)
    );
}

// The fixture supplies a fixed approved plan and a local check. Both rounds
// use real engines and the production queue, handoff and fingerprint code.
#[tokio::test]
#[ignore = "Real writer and reviewer, two dispatches each in a disposable repository"]
async fn live_review_correction() {
    use snapshot_store::pipeline_store::PipelineRework;
    let dir = isolated_repo();
    let path = dir.path().to_str().unwrap();
    let repo = git2::Repository::open(path).unwrap();
    let author = git2::Signature::now("Fixture", "fixture@example.invalid").unwrap();
    let tree = repo
        .find_tree(repo.index().unwrap().write_tree().unwrap())
        .unwrap();
    repo.commit(Some("HEAD"), &author, &author, "Fixture", &tree, &[])
        .unwrap();
    let (mut turn, mut plan) = fixture(path);
    let criteria = ["Deliver only result.csv (exact bytes name followed by LF) and release.txt (exact bytes READY followed by LF). The first dispatch must hand off DRAFT plus LF instead of READY for the independent reviewer to reject. On rework preserve result.csv byte for byte. The application checks the CSV separately.".into()];
    plan.autonomy_level = AutonomyLevel::L4;
    plan.acceptance_criteria = criteria.to_vec();
    let command = super::super::PipelineTestCommand {
        program: "python3".into(),
        args: vec![],
    };
    super::super::prepare_delivery_steps(Some(&command), &mut plan.steps, None).unwrap();
    let (store, submission, saved) = enqueue_fixture(&plan, path, true).await;
    for attempt in 1..=2 {
        let fingerprint = write_and_check(&store, &submission, &mut turn, &mut plan, attempt).await;
        let review = start(&store, "codex", "review").await;
        let mut goal = String::from(
            "Check exact file bytes using read-only commands. Reject DRAFT with REWORK: and VERDICT: REQUEST_CHANGES. Approve READY only after independently checking the current files and comparing the historical DRAFT and unchanged CSV hashes against the app measurements and confirming the app check passed.",
        );
        attach_prior_execution(
            &store,
            &submission,
            &review,
            &mut turn.roster[1],
            &mut goal,
            Some(&plan),
        )
        .await
        .unwrap();
        assert!(goal.contains("\"projectTests\":{"));
        assert_eq!(goal.contains("\"firstAttemptFiles\":{"), attempt == 2);
        let reply = execute(
            path,
            &turn.roster[1],
            &goal,
            StepExecutionMode::ReadOnly,
            &criteria,
        )
        .await;
        let verdict = parse_specialist_verdict(StepExecutionMode::ReadOnly, &reply);
        if attempt == 1 {
            assert_eq!(verdict.as_deref(), Some("REQUEST_CHANGES"));
            let fix = PipelineRework {
                expected_plan: saved.clone(),
                updated_plan: saved.clone(),
                writer_step: "build".into(),
            };
            let result = json!({"status":"failed","executionStatus":"completed","contractViolation":false,"mode":"read_only",
                "targetRoleId":"reader","specialistVerdict":verdict,"afterFingerprint":fingerprint});
            assert!(
                store
                    .finish_pipeline_run_with_rework(
                        &review.id,
                        review.lease_token.as_deref().unwrap(),
                        PipelineOutcome::Failed,
                        &result.to_string(),
                        Some(&fix)
                    )
                    .await
                    .unwrap()
            );
        } else {
            assert_eq!(verdict.as_deref(), Some("APPROVE"));
            finish(
                &store,
                &review,
                json!({"status":"completed","mode":"read_only","specialistVerdict":verdict}),
            )
            .await;
        }
    }
}

async fn enqueue_fixture(
    plan: &OrchestratorPlan,
    path: &str,
    local_test: bool,
) -> (LocalSnapshotStore, PipelinePlan, String) {
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let submission = PipelinePlan {
        plan_id: plan.id.clone(),
        plan_version: 1,
        repo_key: "repo".into(),
        task_id: "task".into(),
        worktree_path: path.into(),
        worktree_identity: "tree".into(),
        execution_json: "{}".into(),
        paused: false,
    };
    let now = chrono::Utc::now().to_rfc3339();
    let saved = serde_json::to_string(plan).unwrap();
    store
        .upsert_orchestrator_plan(&plan.id, "repo", path, "in_progress", &saved, &now, &now)
        .await
        .unwrap();
    assert!(
        store
            .enqueue_pipeline(&submission, &pipeline_steps(plan, local_test).unwrap())
            .await
            .unwrap()
    );
    (store, submission, saved)
}

async fn write_and_check(
    store: &LocalSnapshotStore,
    submission: &PipelinePlan,
    turn: &mut OrchestratorTurnConfig,
    plan: &mut OrchestratorPlan,
    attempt: i64,
) -> String {
    use crate::commands::agent_orchestrator_mcp::fingerprint::implementation_fingerprint;
    let path = &submission.worktree_path;
    let now = chrono::Utc::now().to_rfc3339();
    let engine = super::super::engine_name(turn.roster[0].native_tool.unwrap());
    let writer = start(store, engine, "build").await;
    assert_eq!(writer.attempt, attempt);
    let mut goal = String::from(
        "When result.csv is absent, create it with name plus LF, create release.txt with DRAFT plus LF, and hand off immediately for required rejection. If files exist, fix only release.txt to READY plus LF. End with HANDOFF: plus a concise description.",
    );
    attach_prior_execution(
        store,
        submission,
        &writer,
        &mut turn.roster[0],
        &mut goal,
        Some(plan),
    )
    .await
    .unwrap();
    let report = execute(
        path,
        &turn.roster[0],
        &goal,
        StepExecutionMode::Write,
        &plan.acceptance_criteria,
    )
    .await;
    let (fp, hashes) = implementation_fingerprint(path).await;
    assert_eq!(hashes.len(), 2);
    let expected = if attempt == 1 { "DRAFT\n" } else { "READY\n" };
    assert_eq!(
        std::fs::read_to_string(std::path::Path::new(path).join("release.txt")).unwrap(),
        expected
    );
    let art = format!("art-{attempt}");
    let data = json!({"id":art,"repoKey":"repo","planId":plan.id,"stepId":"build","delegationId":writer.id,
            "targetRoleId":"writer","targetRoleLabel":"Writer","targetTool":engine,"mode":"write","title":"Build",
            "beforeFingerprint":"before","afterFingerprint":fp.fingerprint,"contractViolation":false,
            "dirtyFilesDelta":fp.dirty_files,"crossEngine":true,"createdAt":now,"content":report});
    store
        .upsert_orchestrator_artifact(
            &art,
            "repo",
            Some(&plan.id),
            Some("build"),
            &writer.id,
            &data.to_string(),
            &now,
        )
        .await
        .unwrap();
    finish(store,&writer,json!({"status":"completed","executionStatus":"completed","contractViolation":false,"mode":"write",
            "artifactId":art,"targetRoleId":"writer","delegationId":writer.id,"afterFingerprint":fp.fingerprint,"headCommit":fp.head_commit,"fileHashes":hashes})).await;
    plan.steps[0].state = "completed".into();
    plan.steps[0].artifact_id = Some(art);
    let test = start(store, "local_test", "project-tests").await;
    assert_eq!(
        std::fs::read(std::path::Path::new(path).join("result.csv")).unwrap(),
        b"name\n"
    );
    plan.steps[2].state = "completed".into();
    plan.steps[2].artifact_id = Some(test.id.clone());
    finish(store,&test,json!({"status":"completed","executionStatus":"completed","contractViolation":false,"mode":"verify",
            "artifactId":test.id,"targetRoleId":"reader","afterFingerprint":fp.fingerprint,"headCommit":fp.head_commit,
            "specialistVerdict":"PASS","localTest":{"passed":true,"exitCode":0},"verification":{"phase":"project","classification":"passed",
            "failed":0,"count":1,"exitCode":0,"head":fp.head_commit,"fingerprint":fp.fingerprint,"runId":test.id}})).await;
    fp.fingerprint
}
