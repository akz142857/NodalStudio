//! Comprehensive P3-A1..P3-A6 regression & real-input macOS synthetic project acceptance tests.

#[cfg(unix)]
use std::time::Duration;
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

use chrono::Utc;
use serde_json::json;
use snapshot_store::{
    LocalSnapshotStore, UpsertWorkspaceRecord,
    delivery_evidence::{StoredVerificationEvidence, sha256_hex},
    pipeline_store::{
        PipelineClaimLimits, PipelineOutcome, PipelinePlan, PipelineRunState, PipelineStep,
        PipelineTestCommand,
    },
};
use uuid::Uuid;

use super::{
    Execution, TEST_STEP_ID,
    adapters::{self, ParsedStatus},
    adjudication::{
        ExpectedCriterionDigest, VerdictStatus, evaluate_task_archive_core,
        load_live_verdict_for_task, verify_docs_writeback_core, verify_pr_readiness_core,
    },
    criteria::{
        CriterionMethod, parse_acceptance_criteria_rules, validate_criteria_not_downgraded,
    },
    delivery::verify_submission_for_milestone_handoff,
    feedback::{ProductFeedbackAspectInput, record_product_feedback_core},
    reports::{
        export_delivery_report_core, generate_delivery_report_core,
        import_external_delivery_claim_core,
    },
};
#[cfg(unix)]
use crate::commands::agent_cli_driver::pipeline_test::run_bounded_test_command_captured;
use crate::commands::{
    agent_cli_driver::NativeToolOutcome,
    agent_orchestrator_mcp::{
        AutonomyLevel, OrchestratorPlan, OrchestratorPlanStep, StepExecutionMode,
        WorkspaceFingerprint, build_plan_snapshot, compute_workspace_fingerprint,
    },
};

fn init_git_checkout(prefix: &str) -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().expect("create tempdir");
    let root = dir.path().join(prefix);
    fs::create_dir_all(&root).expect("create repo dir");
    let repo = git2::Repository::init(&root).expect("init git repo");
    fs::write(root.join("README.md"), "# Demo\n").expect("write readme");
    let mut index = repo.index().expect("index");
    index
        .add_path(Path::new("README.md"))
        .expect("stage readme");
    index.write().expect("write index");
    let tree = repo
        .find_tree(index.write_tree().expect("write tree"))
        .expect("find tree");
    let sig = git2::Signature::now("Tester", "tester@nodal.local").expect("sig");
    repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
        .expect("initial commit");
    let canon = root.canonicalize().expect("canonicalize repo");
    (dir, canon)
}

#[allow(clippy::too_many_arguments)]
async fn seed_task_and_plan(
    store: &LocalSnapshotStore,
    repo_key: &str,
    task_id: &str,
    plan_id: &str,
    worktree: &Path,
    criteria_lines: &[String],
    test_command: Option<PipelineTestCommand>,
    freeze_rules: bool,
) -> (
    OrchestratorPlan,
    PipelinePlan,
    WorkspaceFingerprint,
    BTreeMap<String, String>,
) {
    seed_task_and_plan_with_lead(
        store,
        repo_key,
        task_id,
        plan_id,
        worktree,
        criteria_lines,
        test_command,
        freeze_rules,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
async fn seed_task_and_plan_with_lead(
    store: &LocalSnapshotStore,
    repo_key: &str,
    task_id: &str,
    plan_id: &str,
    worktree: &Path,
    criteria_lines: &[String],
    test_command: Option<PipelineTestCommand>,
    freeze_rules: bool,
    claimed_lead: Option<(&str, &serde_json::Value)>,
) -> (
    OrchestratorPlan,
    PipelinePlan,
    WorkspaceFingerprint,
    BTreeMap<String, String>,
) {
    let wt_str = worktree.to_string_lossy().into_owned();
    let fp = compute_workspace_fingerprint(&wt_str).await;
    let now = Utc::now().to_rfc3339();
    let mut steps = vec![
        OrchestratorPlanStep {
            id: "write".into(),
            title: "Implement".into(),
            assignee_role_id: "role_dev".into(),
            assignee_label: "Dev".into(),
            assignee_tool: Some(crate::commands::agent_tools::AgentNativeToolKind::ClaudeCode),
            assignee_model: None,
            mode: StepExecutionMode::Write,
            depends_on: vec![],
            goal: "Implement feature".into(),
            state: "completed".into(),
            attempt: 1,
            consecutive_failures: 0,
            artifact_id: Some("art_write".into()),
            bound_diff_fingerprint: Some(fp.fingerprint.clone()),
            specialist_verdict: None,
            stale: false,
            contract_violation: false,
            cross_engine: false,
        },
        OrchestratorPlanStep {
            id: "review".into(),
            title: "Independent Review".into(),
            assignee_role_id: "role_rev".into(),
            assignee_label: "Reviewer".into(),
            assignee_tool: Some(crate::commands::agent_tools::AgentNativeToolKind::Codex),
            assignee_model: None,
            mode: StepExecutionMode::ReadOnly,
            depends_on: vec!["write".into()],
            goal: "Review changes".into(),
            state: "completed".into(),
            attempt: 1,
            consecutive_failures: 0,
            artifact_id: Some("art_review".into()),
            bound_diff_fingerprint: Some(fp.fingerprint.clone()),
            specialist_verdict: Some("APPROVE".into()),
            stale: false,
            contract_violation: false,
            cross_engine: true,
        },
    ];
    if test_command.is_some() {
        steps.push(OrchestratorPlanStep {
            id: TEST_STEP_ID.into(),
            title: "Run configured project tests".into(),
            assignee_role_id: "role_rev".into(),
            assignee_label: "Reviewer".into(),
            assignee_tool: Some(crate::commands::agent_tools::AgentNativeToolKind::Codex),
            assignee_model: None,
            mode: StepExecutionMode::Verify,
            depends_on: vec!["write".into()],
            goal: "Run project tests".into(),
            state: "completed".into(),
            attempt: 1,
            consecutive_failures: 0,
            artifact_id: Some("art_test".into()),
            bound_diff_fingerprint: Some(fp.fingerprint.clone()),
            specialist_verdict: Some("PASS".into()),
            stale: false,
            contract_violation: false,
            cross_engine: false,
        });
    }

    let snapshot = build_plan_snapshot(repo_key, &wt_str, criteria_lines, &[], &steps);
    let plan = OrchestratorPlan {
        id: plan_id.to_owned(),
        background: true,
        task_id: Some(task_id.to_owned()),
        lead_run_id: None,
        preflight_issues: vec![],
        repo_key: repo_key.to_owned(),
        worktree_path: wt_str.clone(),
        version: 1,
        approved: true,
        approved_version: Some(1),
        approved_by_human: true,
        approved_snapshot: Some(snapshot),
        title: format!("Plan {task_id}"),
        user_request: "Deliver verified feature".into(),
        acceptance_criteria: criteria_lines.to_vec(),
        constraints: vec![],
        autonomy_level: AutonomyLevel::L2,
        head_commit_at_approval: fp.head_commit.clone(),
        diff_fingerprint_at_approval: Some(fp.fingerprint.clone()),
        last_write_tool: Some(crate::commands::agent_tools::AgentNativeToolKind::ClaudeCode),
        last_write_fingerprint: Some(fp.fingerprint.clone()),
        workspace_writer_role_ids: vec!["role_dev".into()],
        active_context_id: None,
        total_dispatches: 2,
        status: "in_progress".into(),
        steps: steps.clone(),
        created_at: now.clone(),
        updated_at: now.clone(),
    };
    store
        .upsert_orchestrator_plan(
            &plan.id,
            repo_key,
            &wt_str,
            &plan.status,
            &serde_json::to_string(&plan).unwrap(),
            &now,
            &now,
        )
        .await
        .unwrap();

    let rules = parse_acceptance_criteria_rules(criteria_lines);
    if freeze_rules {
        let frozen_at = Utc::now().timestamp_millis();
        let stored: Vec<_> = rules
            .iter()
            .map(|r| r.to_stored(repo_key, task_id, 1, plan_id, 1, frozen_at))
            .collect();
        store.freeze_acceptance_criteria(&stored).await.unwrap();
    }

    let mut turn_v2 = json!({
        "repoKey": repo_key,
        "taskId": task_id,
        "leadSessionId": "sess-1",
        "leadRoleId": "lead",
        "leadLabel": "Lead",
        "autonomyLevel": "L2",
        "roster": []
    });
    if let Some((lead_run_id, _)) = claimed_lead {
        turn_v2["leadRunId"] = json!(lead_run_id);
    }
    let mut exec_obj = json!({
        "taskGoal": claimed_lead
            .and_then(|(_, bound)| bound["goal"].as_str())
            .unwrap_or("Deliver verified feature"),
        "projectPath": wt_str,
        "taskRevision": 1,
        "planningContextId": "ctx-1",
        "leadTool": "codex",
        "criteria": criteria_lines,
        "criterionRules": if freeze_rules { serde_json::to_value(&rules).unwrap() } else { json!([]) },
        "testCommand": test_command,
        "policy": { "rollout": "verify", "autonomy": "L2", "revision": 0 },
        "turnV2": turn_v2,
        "attachedDatabaseSourceId": null,
        "allowDynamicDbTools": false,
        "allowFullSchemaDbMcp": false,
        "selectedDbTableKeys": []
    });
    if let Some((_, bound)) = claimed_lead
        && let Some(opts) = bound.get("options")
    {
        exec_obj["options"] = opts.clone();
    }
    let execution_json = exec_obj.to_string();

    let submission = PipelinePlan {
        repo_key: repo_key.to_owned(),
        plan_id: plan_id.to_owned(),
        plan_version: 1,
        task_id: task_id.to_owned(),
        worktree_path: wt_str.clone(),
        worktree_identity: "wt-id-1".into(),
        paused: false,
        execution_json,
    };

    if claimed_lead.is_none() {
        store
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                workspace_id: Some("personal".into()),
                entity_type: "agent_task".into(),
                scope_key: repo_key.to_owned(),
                record_key: task_id.to_owned(),
                visibility: Some("personal".into()),
                status: Some("open".into()),
                owner_id: None,
                payload_json: json!({
                    "title": format!("Task {task_id}"),
                    "goal": "Deliver verified feature",
                    "acceptanceCriteria": criteria_lines.join("\n"),
                    "deviceWorktreePath": wt_str,
                    "revision": 1,
                    "stage": "in_progress"
                })
                .to_string(),
                external_ref_json: None,
            })
            .await
            .unwrap();
    }

    let mut pipe_steps = vec![
        PipelineStep {
            id: "write".into(),
            state: PipelineRunState::Queued,
            engine: "claude_code".into(),
            writes: true,
            dependencies: vec![],
        },
        PipelineStep {
            id: "review".into(),
            state: PipelineRunState::Queued,
            engine: "codex".into(),
            writes: false,
            dependencies: vec![],
        },
    ];
    if test_command.is_some() {
        pipe_steps.push(PipelineStep {
            id: TEST_STEP_ID.into(),
            state: PipelineRunState::Queued,
            engine: "local_test".into(),
            writes: false,
            dependencies: vec![],
        });
    }
    store
        .enqueue_pipeline(&submission, &pipe_steps)
        .await
        .unwrap();

    let mut run_ids = BTreeMap::new();
    // Complete each step in SQLite pipeline runs so delivery adjudication sees live completed runs.
    for (engine, step_id, payload) in [
        ("claude_code", "write", json!({"artifactId": "art_write"})),
        (
            "codex",
            "review",
            json!({
                "headCommit": fp.head_commit,
                "afterFingerprint": fp.fingerprint,
                "artifactId": "art_review",
                "specialistVerdict": "APPROVE",
                "verification": {
                    "classification": "reviewed",
                    "covered": (1..=criteria_lines.len()).collect::<Vec<_>>(),
                    "observed": true
                }
            }),
        ),
    ] {
        let run = store
            .claim_pipeline_run(
                engine,
                PipelineClaimLimits {
                    project: 4,
                    engine: 4,
                    lease_ms: 30_000,
                },
            )
            .await
            .unwrap()
            .unwrap();
        let lease = run.lease_token.unwrap();
        store
            .start_pipeline_run(&run.id, &lease, "{}", 16)
            .await
            .unwrap();
        store
            .finish_pipeline_run(
                &run.id,
                &lease,
                PipelineOutcome::Completed,
                &payload.to_string(),
            )
            .await
            .unwrap();
        run_ids.insert(step_id.to_owned(), run.id);
    }

    if test_command.is_some() {
        let run = store
            .claim_pipeline_run(
                "local_test",
                PipelineClaimLimits {
                    project: 4,
                    engine: 4,
                    lease_ms: 30_000,
                },
            )
            .await
            .unwrap()
            .unwrap();
        let lease = run.lease_token.unwrap();
        store
            .start_pipeline_run(&run.id, &lease, "{}", 16)
            .await
            .unwrap();
        let test_payload = json!({
            "headCommit": fp.head_commit,
            "afterFingerprint": fp.fingerprint,
            "artifactId": "art_test",
            "specialistVerdict": "PASS",
            "localTest": { "exitCode": 0, "passed": true },
            "verification": { "classification": "passed", "count": 2, "failed": 0 }
        });
        store
            .finish_pipeline_run(
                &run.id,
                &lease,
                PipelineOutcome::Completed,
                &test_payload.to_string(),
            )
            .await
            .unwrap();
        run_ids.insert(TEST_STEP_ID.to_owned(), run.id);
    }

    (plan, submission, fp, run_ids)
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_a1_single_file_read_cannot_satisfy_test_runtime_or_real_device_and_legacy_records_block()
 {
    let (_tmp, repo_root) = init_git_checkout("p3-a1");
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

    let criteria_lines = vec![
        "[AC-01] Code follows module error conventions — code review".to_owned(),
        "[AC-02] Automated unit test suite passes with exit 0".to_owned(),
        "[AC-03] Playwright checkout interaction renders modal and screenshot".to_owned(),
        "[AC-04] iOS real device frame rate stays above 60 fps".to_owned(),
    ];
    let (_plan, submission, fp, _run_ids) = seed_task_and_plan(
        &store,
        "repo-a1",
        "task-a1",
        "plan-a1",
        &repo_root,
        &criteria_lines,
        None,
        true,
    )
    .await;

    let execution = Execution {
        fallback: None,
        recovery_revision: None,
        store: store.clone(),
        submission: submission.clone(),
        project_path: repo_root.to_string_lossy().into_owned(),
        task_revision: 1,
        collaboration: None,
        run_id: "run-review-a1".into(),
        plan_step: Some("review".into()),
        lease: "lease".into(),
        cancel: tokio_util::sync::CancellationToken::new(),
        test_command: None,
    };

    // Single file_read tool event, while model claims ALL 4 criteria passed.
    let single_read = [NativeToolOutcome {
        event_id: Some("tool_read_1".into()),
        category: "file_read".into(),
        phase: "completed",
        exit_code: Some(0),
        label: Some("Read src/lib.rs".into()),
        detail_digest: Some(sha256_hex("src/lib.rs")),
    }];
    let model_text = "\
EVIDENCE AC-01: Inspected src/lib.rs error variants and confirmed compliance.
EVIDENCE AC-02: Looked at tests and confirmed unit tests pass.
EVIDENCE AC-03: Read modal component and confirmed click renders screenshot.
EVIDENCE AC-04: Checked iOS config and confirmed 60 fps on real device.";

    let (eval, blocked) = execution
        .evaluation_with_context(
            StepExecutionMode::ReadOnly,
            model_text,
            true,
            &single_read,
            Some(0),
            &fp,
            None,
            "reviewer",
            Some("review"),
        )
        .await;
    assert!(
        blocked,
        "Single file_read must block when test/runtime/real_device criteria exist"
    );
    assert_eq!(eval["classification"], "missing_evidence");
    assert_eq!(eval["coveredIds"], json!(["AC-01"]));
    assert!(eval["methodMismatches"].as_array().unwrap().len() >= 3);

    // Unified adjudication + auto-archive + Docs writeback must ALL refuse to pass.
    let verdict = load_live_verdict_for_task(&store, vault.path(), "repo-a1", "task-a1")
        .await
        .unwrap()
        .unwrap();
    assert_ne!(verdict.overall_status, VerdictStatus::Passed);
    assert!(!verdict.can_auto_archive);
    assert!(!verdict.can_writeback_docs);
    assert!(!verdict.can_create_pr);
    assert!(!verdict.can_advance_milestone);

    let archive = evaluate_task_archive_core(&store, vault.path(), "repo-a1", "task-a1", None)
        .await
        .unwrap();
    assert!(!archive.eligible);

    let docs = verify_docs_writeback_core(
        &store,
        vault.path(),
        "repo-a1",
        "task-a1",
        &[],
        Some(&fp.fingerprint),
    )
    .await
    .unwrap();
    assert!(!docs.allowed);

    // Legacy record lacking frozen criteria & native evidence MUST NOT falsely pass.
    let (_legacy_plan, _legacy_sub, legacy_fp, _legacy_runs) = seed_task_and_plan(
        &store,
        "repo-a1",
        "task-legacy",
        "plan-legacy",
        &repo_root,
        &["[AC-01] Legacy code review check".into()],
        None,
        false,
    )
    .await;
    let legacy_verdict = load_live_verdict_for_task(&store, vault.path(), "repo-a1", "task-legacy")
        .await
        .unwrap()
        .unwrap();
    assert!(legacy_verdict.legacy_record_needs_reverification);
    assert_eq!(legacy_verdict.overall_status, VerdictStatus::NotRun);
    assert!(!legacy_verdict.can_auto_archive);
    assert!(!legacy_verdict.can_writeback_docs);
    let _ = legacy_fp;
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_a2_rejects_downgrade_forged_ids_replayed_reports_and_deleted_artifacts() {
    let (_tmp, repo_root) = init_git_checkout("p3-a2");
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

    let criteria_lines = vec![
        "[AC-01] Code review check".to_owned(),
        "[AC-02] Cargo test passes".to_owned(),
    ];
    let (_plan, submission, fp, run_ids) = seed_task_and_plan(
        &store,
        "repo-a2",
        "task-a2",
        "plan-a2",
        &repo_root,
        &criteria_lines,
        Some(PipelineTestCommand {
            program: "cargo".into(),
            args: vec!["test".into()],
        }),
        true,
    )
    .await;

    // 1. Method downgrade is rejected.
    let frozen = parse_acceptance_criteria_rules(&criteria_lines);
    let mut downgraded = frozen.clone();
    downgraded[1].method = CriterionMethod::CodeReview;
    downgraded[1].required_evidence_types = vec!["code_review".into()];
    downgraded[1].definition_digest = downgraded[1].compute_digest();
    assert!(validate_criteria_not_downgraded(&frozen, &downgraded).is_err());

    // 2. Forged ev_* and art_* IDs cited by model are rejected with explicit visible reasons.
    let execution = Execution {
        fallback: None,
        recovery_revision: None,
        store: store.clone(),
        submission: submission.clone(),
        project_path: repo_root.to_string_lossy().into_owned(),
        task_revision: 1,
        collaboration: None,
        run_id: "run-a2".into(),
        plan_step: Some("review".into()),
        lease: "lease".into(),
        cancel: tokio_util::sync::CancellationToken::new(),
        test_command: None,
    };
    let read_tool = [NativeToolOutcome {
        event_id: Some("t1".into()),
        category: "file_read".into(),
        phase: "completed",
        exit_code: Some(0),
        label: Some("read".into()),
        detail_digest: None,
    }];
    let forged_claim = "EVIDENCE AC-01: Verified via forged ev_deadbeef99 and art_forged12345";
    let (eval, blocked) = execution
        .evaluation_with_context(
            StepExecutionMode::ReadOnly,
            forged_claim,
            true,
            &read_tool,
            Some(0),
            &fp,
            None,
            "reviewer",
            Some("review"),
        )
        .await;
    assert!(blocked);
    let invalid_refs = eval["invalidReferences"].as_array().unwrap();
    assert!(
        invalid_refs.len() >= 2,
        "expected both forged ev_ and art_ to be flagged"
    );

    // 3. Replaying an old nodal.tests.v1 report with mismatched runId or headCommit is rejected.
    let test_exec = Execution {
        test_command: Some(PipelineTestCommand {
            program: "python3".into(),
            args: vec!["-m".into(), "unittest".into()],
        }),
        ..execution
    };
    let replayed_report = json!({
        "schema": "nodal.tests.v1",
        "complete": true,
        "runId": "old-run-id",
        "headCommit": fp.head_commit,
        "cases": [{ "id": "t1", "status": "passed" }]
    })
    .to_string();
    let sample = test_exec
        .sample(&replayed_report, Some(0), &fp, false)
        .await;
    assert_eq!(sample["classification"], "incomplete");
    assert_eq!(sample["replayRejected"], true);

    // 4. Controlled artifact deleted from disk degrades criterion to Unavailable + can_retest=true.
    let shot_path = repo_root.join("shot.png");
    fs::write(&shot_path, adapters::minimal_valid_png_bytes()).unwrap();
    let stored_art = adapters::ingest_controlled_artifact(
        &store,
        vault.path(),
        "repo-a2",
        Some("plan-a2"),
        Some(1),
        Some("task-a2"),
        "screenshot",
        &shot_path,
        std::slice::from_ref(&repo_root),
    )
    .await
    .unwrap();
    let _ = fs::remove_file(&shot_path);
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_art_check".into(),
            repo_key: "repo-a2".into(),
            task_id: "task-a2".into(),
            task_revision: 1,
            plan_id: Some("plan-a2".into()),
            plan_version: Some(1),
            step_id: Some(TEST_STEP_ID.into()),
            run_id: run_ids.get(TEST_STEP_ID).cloned(),
            criterion_id: Some("AC-02".into()),
            criterion_digest: Some(frozen[1].definition_digest.clone()),
            evidence_type: "automated_test".into(),
            source_kind: "native_test_runner".into(),
            adapter: Some("cargo_test".into()),
            status: "passed".into(),
            origin_role: "test_runner".into(),
            build_id: Some(fp.fingerprint.clone()),
            head_commit: fp.head_commit.clone(),
            fingerprint: Some(fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("ok")),
            case_ids_json: r#"["t1"]"#.into(),
            artifact_ids_json: serde_json::to_string(std::slice::from_ref(&stored_art.id)).unwrap(),
            summary: "cargo passed".into(),
            detail_json: "{}".into(),
            created_at_ms: Utc::now().timestamp_millis(),
        })
        .await
        .unwrap();

    // Remove the controlled artifact from the vault on disk.
    fs::remove_file(vault.path().join(&stored_art.relative_path)).unwrap();
    let verdict = load_live_verdict_for_task(&store, vault.path(), "repo-a2", "task-a2")
        .await
        .unwrap()
        .unwrap();
    let ac2 = verdict
        .criteria
        .iter()
        .find(|c| c.criterion_id == "AC-02")
        .unwrap();
    assert_eq!(ac2.status, VerdictStatus::Unavailable);
    assert!(ac2.can_retest);
}

#[cfg(unix)]
#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_a3_real_synthetic_macos_projects_unittest_gt_24k_node_tap_fail_cargo_and_playwright_vault()
 {
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

    // 1. Real Python unittest producing > 30 KiB (> 24 KiB log cap) via controlled report file.
    let py_dir = tempfile::tempdir().unwrap();
    let mut py_test = String::from("import unittest\nclass BigSuite(unittest.TestCase):\n");
    for idx in 0..420 {
        use std::fmt::Write as _;
        let _ = writeln!(
            py_test,
            "    def test_case_{idx:03}_long_deterministic_verification_name_padding(self):\n        self.assertEqual({idx} + 1, {})",
            idx + 1
        );
    }
    fs::write(py_dir.path().join("test_big.py"), py_test).unwrap();
    let py_cmd = PipelineTestCommand {
        program: "python3".into(),
        args: vec!["-B".into(), "-m".into(), "unittest".into(), "-v".into()],
    };
    let (py_code, py_tail, py_cap) =
        run_bounded_test_command_captured(&py_cmd, py_dir.path(), Duration::from_secs(30))
            .await
            .expect("run real python3 unittest");
    assert_eq!(py_code, Some(0));
    assert!(
        py_tail.contains("[Earlier output truncated]"),
        "expected 24 KiB tail to be truncated on 420 verbose tests"
    );
    let (py_full, _, py_trunc) = py_cap.read_effective_report().unwrap();
    assert!(!py_trunc);
    assert!(py_full.len() > 24 * 1024);
    let py_parsed = adapters::parse_test_report(
        Some(&py_cmd),
        &py_full,
        py_code,
        &py_dir.path().to_string_lossy(),
        py_trunc,
    );
    assert_eq!(py_parsed.status, ParsedStatus::Passed);
    assert_eq!(py_parsed.cases.len(), 420);
    // Truncated inline tail MUST still be rejected!
    let py_tail_parsed = adapters::parse_test_report(
        Some(&py_cmd),
        &py_tail,
        py_code,
        &py_dir.path().to_string_lossy(),
        false,
    );
    assert_eq!(py_tail_parsed.status, ParsedStatus::Incomplete);
    py_cap.cleanup();

    // 2. Real Node TAP non-zero failure AND passing run (if node is installed on host).
    if crate::commands::agent_tools::find_binary_on_system("node").is_some() {
        let node_dir = tempfile::tempdir().unwrap();
        fs::write(
            node_dir.path().join("demo.test.mjs"),
            "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('passes', () => { assert.equal(1 + 1, 2); });\ntest('fails', () => { assert.equal(2 + 2, 5); });\n",
        )
        .unwrap();
        let node_cmd = PipelineTestCommand {
            program: "node".into(),
            args: vec![
                "--test".into(),
                "--test-reporter=tap".into(),
                "demo.test.mjs".into(),
            ],
        };
        let (fail_code, _, fail_cap) =
            run_bounded_test_command_captured(&node_cmd, node_dir.path(), Duration::from_secs(20))
                .await
                .expect("run failing node tap");
        assert_ne!(fail_code, Some(0));
        let (fail_full, _, fail_trunc) = fail_cap.read_effective_report().unwrap();
        let fail_parsed = adapters::parse_test_report(
            Some(&node_cmd),
            &fail_full,
            fail_code,
            &node_dir.path().to_string_lossy(),
            fail_trunc,
        );
        assert_eq!(fail_parsed.status, ParsedStatus::Failed);
        assert_eq!(fail_parsed.cases.len(), 2);
        assert_eq!(fail_parsed.failures.len(), 1);
        fail_cap.cleanup();

        fs::write(
            node_dir.path().join("demo.test.mjs"),
            "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('passes', () => { assert.equal(1 + 1, 2); });\ntest('fails', () => { assert.equal(2 + 2, 4); });\n",
        )
        .unwrap();
        let (pass_code, _, pass_cap) =
            run_bounded_test_command_captured(&node_cmd, node_dir.path(), Duration::from_secs(20))
                .await
                .expect("run passing node tap");
        assert_eq!(pass_code, Some(0));
        let (pass_full, _, pass_trunc) = pass_cap.read_effective_report().unwrap();
        let pass_parsed = adapters::parse_test_report(
            Some(&node_cmd),
            &pass_full,
            pass_code,
            &node_dir.path().to_string_lossy(),
            pass_trunc,
        );
        assert_eq!(pass_parsed.status, ParsedStatus::Passed);
        assert_eq!(pass_parsed.cases.len(), 2);
        pass_cap.cleanup();
    }

    // 3. Real synthetic Cargo crate: compile failure, failing unit test, and passing unit test.
    let cargo_dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(cargo_dir.path().join("src")).unwrap();
    fs::write(
        cargo_dir.path().join("Cargo.toml"),
        "[package]\nname = \"nodal-p3-synth\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
    )
    .unwrap();
    fs::write(
        cargo_dir.path().join("src/lib.rs"),
        "pub fn add(a: i32, b: i32) -> i32 { a + b }\n#[cfg(test)]\nmod tests {\n    #[test] fn ok_add() { assert_eq!(super::add(2, 2), 4); }\n}\n",
    )
    .unwrap();
    let cargo_cmd = PipelineTestCommand {
        program: "cargo".into(),
        args: vec!["test".into(), "--offline".into()],
    };
    let (cargo_pass_code, _, cargo_pass_cap) =
        run_bounded_test_command_captured(&cargo_cmd, cargo_dir.path(), Duration::from_mins(1))
            .await
            .expect("run real cargo test");
    assert_eq!(cargo_pass_code, Some(0));
    let (cargo_pass_full, _, cargo_pass_trunc) = cargo_pass_cap.read_effective_report().unwrap();
    let cargo_pass_parsed = adapters::parse_test_report(
        Some(&cargo_cmd),
        &cargo_pass_full,
        cargo_pass_code,
        &cargo_dir.path().to_string_lossy(),
        cargo_pass_trunc,
    );
    assert_eq!(cargo_pass_parsed.status, ParsedStatus::Passed);
    assert_eq!(cargo_pass_parsed.cases.len(), 1);
    cargo_pass_cap.cleanup();

    // Real Cargo failing test -> ParsedStatus::Failed with failure signature
    fs::write(
        cargo_dir.path().join("src/lib.rs"),
        "pub fn add(a: i32, b: i32) -> i32 { a - b }\n#[cfg(test)]\nmod tests {\n    #[test] fn ok_add() { assert_eq!(super::add(2, 2), 4); }\n}\n",
    )
    .unwrap();
    let (cargo_fail_code, _, cargo_fail_cap) =
        run_bounded_test_command_captured(&cargo_cmd, cargo_dir.path(), Duration::from_mins(1))
            .await
            .expect("run failing cargo test");
    assert_ne!(cargo_fail_code, Some(0));
    let (cargo_fail_full, _, cargo_fail_trunc) = cargo_fail_cap.read_effective_report().unwrap();
    let cargo_fail_parsed = adapters::parse_test_report(
        Some(&cargo_cmd),
        &cargo_fail_full,
        cargo_fail_code,
        &cargo_dir.path().to_string_lossy(),
        cargo_fail_trunc,
    );
    assert_eq!(cargo_fail_parsed.status, ParsedStatus::Failed);
    assert_eq!(cargo_fail_parsed.failures.len(), 1);
    cargo_fail_cap.cleanup();

    // Real Cargo compile error -> ParsedStatus::CompileFailed
    fs::write(
        cargo_dir.path().join("src/lib.rs"),
        "pub fn broken() -> i32 { nonexistent_symbol }\n",
    )
    .unwrap();
    let (cargo_err_code, _, cargo_err_cap) =
        run_bounded_test_command_captured(&cargo_cmd, cargo_dir.path(), Duration::from_mins(1))
            .await
            .expect("run compile-error cargo test");
    assert_ne!(cargo_err_code, Some(0));
    let (cargo_err_full, _, cargo_err_trunc) = cargo_err_cap.read_effective_report().unwrap();
    let cargo_err_parsed = adapters::parse_test_report(
        Some(&cargo_cmd),
        &cargo_err_full,
        cargo_err_code,
        &cargo_dir.path().to_string_lossy(),
        cargo_err_trunc,
    );
    assert_eq!(cargo_err_parsed.status, ParsedStatus::CompileFailed);
    cargo_err_cap.cleanup();

    // 4. Playwright JSON + PNG screenshot + ZIP trace vault ingestion & symlink rejection.
    let playwright_dir = tempfile::tempdir().unwrap();
    let shot = playwright_dir.path().join("modal.png");
    let trace = playwright_dir.path().join("trace.zip");
    fs::write(&shot, adapters::minimal_valid_png_bytes()).unwrap();
    fs::write(
        &trace,
        adapters::minimal_valid_zip_bytes("trace.trace", b"{\"type\":\"context-options\"}\n"),
    )
    .unwrap();

    let pw_json = json!({
        "suites": [{
            "title": "app.spec.ts",
            "specs": [{
                "title": "renders delivery evidence",
                "tests": [{
                    "projectName": "chromium",
                    "status": "expected",
                    "results": [{
                        "status": "passed",
                        "attachments": [
                            {"name": "screenshot", "contentType": "image/png", "path": shot.to_string_lossy()},
                            {"name": "trace", "contentType": "application/zip", "path": trace.to_string_lossy()}
                        ]
                    }]
                }]
            }]
        }],
        "stats": {"expected": 1, "unexpected": 0, "skipped": 0, "flaky": 0}
    });
    let pw_raw = pw_json.to_string();
    let pw_parsed = adapters::parse_playwright_json(
        &pw_json,
        &pw_raw,
        Some(0),
        &playwright_dir.path().to_string_lossy(),
    );
    assert_eq!(pw_parsed.status, ParsedStatus::Passed);
    assert_eq!(pw_parsed.attachments.len(), 2);

    let allowed = vec![playwright_dir.path().to_path_buf()];
    let stored_shot = adapters::ingest_controlled_artifact(
        &store,
        vault.path(),
        "repo-pw",
        Some("plan-pw"),
        Some(1),
        Some("task-pw"),
        "screenshot",
        &shot,
        &allowed,
    )
    .await
    .unwrap();
    let stored_trace = adapters::ingest_controlled_artifact(
        &store,
        vault.path(),
        "repo-pw",
        Some("plan-pw"),
        Some(1),
        Some("task-pw"),
        "trace",
        &trace,
        &allowed,
    )
    .await
    .unwrap();
    assert!(adapters::verify_controlled_artifact_on_disk(vault.path(), &stored_shot).is_ok());
    assert!(adapters::verify_controlled_artifact_on_disk(vault.path(), &stored_trace).is_ok());

    // Symlink must be rejected by controlled artifact vault.
    let sym = playwright_dir.path().join("evil-link.png");
    std::os::unix::fs::symlink(&shot, &sym).unwrap();
    assert!(
        adapters::ingest_controlled_artifact(
            &store,
            vault.path(),
            "repo-pw",
            None,
            None,
            None,
            "screenshot",
            &sym,
            &allowed,
        )
        .await
        .is_err()
    );

    // 5. Honest XCTest & performance simulator vs real_device check.
    let sim_xc = "Test Case '-[DemoTests testFrame]' passed (0.02 seconds).\nExecuted 1 test, with 0 failures on iphonesimulator";
    let xc_parsed = adapters::parse_xctest_report(sim_xc, Some(0));
    assert_eq!(xc_parsed.status, ParsedStatus::Passed);
    assert!(xc_parsed.is_simulator);
    let real_dev_rule =
        &parse_acceptance_criteria_rules(
            &["[AC-09] iOS real device unit test suite passes".into()],
        )[0];
    assert!(
        super::criteria::evidence_satisfies_rule(
            real_dev_rule,
            "automated_test",
            "test_runner",
            xc_parsed.is_simulator
        )
        .is_err(),
        "Simulator evidence must never satisfy real_device criterion"
    );
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_a4_build_bound_experience_history_expires_on_new_build_and_links_p1_decision_and_defect_todo()
 {
    let (_tmp, repo_root) = init_git_checkout("p3-a4");
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

    let criteria_lines =
        vec!["[AC-01] Playtest combat feel and recall timing — manual experience".to_owned()];
    let (_plan, _sub, fp1, _run_ids) = seed_task_and_plan(
        &store,
        "repo-a4",
        "task-a4",
        "plan-a4",
        &repo_root,
        &criteria_lines,
        None,
        true,
    )
    .await;

    // Build 1: multi-aspect feedback (preserve collision -> P1 decision, adjust recall -> draft defect todo).
    let outcomes = record_product_feedback_core(
        &store,
        &repo_root,
        "repo-a4",
        "task-a4",
        None,
        "build-1",
        &fp1.fingerprint,
        fp1.head_commit.as_deref(),
        &[
            ProductFeedbackAspectInput {
                criterion_id: Some("AC-01".into()),
                criterion_digest: None,
                aspect: "collision".into(),
                verdict: "accepted".into(),
                note: "Collision feel is crisp; keep current knockback curve".into(),
                preserve_behavior: true,
                create_defect_todo: false,
                scope_path: Some("src/physics".into()),
            },
            ProductFeedbackAspectInput {
                criterion_id: Some("AC-01".into()),
                criterion_digest: None,
                aspect: "recall".into(),
                verdict: "needs_adjustment".into(),
                note: "Recall animation is 150ms too slow".into(),
                preserve_behavior: false,
                create_defect_todo: true,
                scope_path: None,
            },
        ],
    )
    .await
    .unwrap();

    assert_eq!(outcomes.len(), 2);
    let dec_id = outcomes[0]
        .linked_decision_id
        .as_ref()
        .expect("P1 decision linked");
    let defect_id = outcomes[1]
        .linked_defect_task_id
        .as_ref()
        .expect("defect todo linked");

    // Verify P1 decision exists in local_project_memory and is active & traceable.
    let scope = super::project_scope(&repo_root).unwrap();
    let decisions = store
        .list_project_decisions(&scope.repository_id, true)
        .await
        .unwrap();
    assert!(
        decisions
            .iter()
            .any(|d| d.id == *dec_id && d.source_kind == "verification")
    );

    // Verify draft defect todo exists in workspace_records with stage=plan (no execution).
    let defect_payload = store
        .agent_task_payload("repo-a4", defect_id, true)
        .await
        .unwrap()
        .expect("defect task persisted");
    assert!(defect_payload.contains("\"stage\":\"plan\""));
    assert!(defect_payload.contains("task-a4"));

    // Build 2: mutate checkout -> Build 1 accepted feedback is preserved in history,
    // while Build 2 verdict expires human_experience and requires fresh feedback.
    fs::write(repo_root.join("README.md"), "# Build 2 recall tweaked\n").unwrap();
    let fp2 = compute_workspace_fingerprint(&repo_root.to_string_lossy()).await;
    assert_ne!(fp2.fingerprint, fp1.fingerprint);

    let verdict_b2 = load_live_verdict_for_task(&store, vault.path(), "repo-a4", "task-a4")
        .await
        .unwrap()
        .unwrap();
    let human_dim = verdict_b2
        .dimensions
        .iter()
        .find(|d| d.dimension == "human_experience")
        .unwrap();
    assert_eq!(human_dim.status, VerdictStatus::Expired);
    assert!(!verdict_b2.can_auto_archive);

    // History still preserves both Build 1 records.
    let history = store
        .list_product_feedback_for_task("repo-a4", "task-a4", None)
        .await
        .unwrap();
    assert_eq!(history.len(), 2);

    // Submitting feedback with stale Build 1 digest after Build 2 checkout change is rejected.
    assert!(
        record_product_feedback_core(
            &store,
            &repo_root,
            "repo-a4",
            "task-a4",
            None,
            "build-1",
            &fp1.fingerprint,
            fp1.head_commit.as_deref(),
            &[ProductFeedbackAspectInput {
                criterion_id: Some("AC-01".into()),
                criterion_digest: None,
                aspect: "overall".into(),
                verdict: "accepted".into(),
                note: "Stale build".into(),
                preserve_behavior: false,
                create_defect_todo: false,
                scope_path: None,
            }],
        )
        .await
        .is_err()
    );
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_a5_all_5_reports_cas_export_concurrency_and_external_unverified_import() {
    let (_tmp, repo_root) = init_git_checkout("p3-a5");
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

    let (_plan, _sub, _fp, _run_ids) = seed_task_and_plan(
        &store,
        "repo-a5",
        "task-a5",
        "plan-a5",
        &repo_root,
        &["[AC-01] 导出报告中文语言稳定 — code review".into()],
        None,
        true,
    )
    .await;

    // 1. Generate all 5 report types; verify language stays fixed (zh-CN) and digest is deterministic.
    let mut delivery_rep = None;
    for kind in super::reports::VALID_REPORT_KINDS {
        let scope_id = if kind == "project_overview_roadmap" {
            "repo-a5"
        } else {
            "task-a5"
        };
        let rep = generate_delivery_report_core(
            &store,
            vault.path(),
            &repo_root,
            "repo-a5",
            kind,
            scope_id,
            Some("zh-CN"),
            None,
        )
        .await
        .unwrap();
        assert_eq!(rep.language, "zh-CN");
        assert_eq!(rep.source_origin, "native_generated");
        if kind == "delivery_report" {
            delivery_rep = Some(rep);
        }
    }
    let delivery = delivery_rep.unwrap();
    let delivery_v2 = generate_delivery_report_core(
        &store,
        vault.path(),
        &repo_root,
        "repo-a5",
        "delivery_report",
        "task-a5",
        Some("zh-CN"),
        None,
    )
    .await
    .unwrap();
    assert_eq!(delivery_v2.revision, 2);
    assert_eq!(delivery.content_digest, delivery_v2.content_digest);

    // 2. Manual export + read-back verification + worktree baseline change detection.
    let exported = export_delivery_report_core(
        &store,
        &repo_root,
        "repo-a5",
        &delivery.id,
        "docs/delivery/report.md",
        None,
        false,
        Some(&repo_root),
    )
    .await
    .unwrap();
    assert!(exported.exported);
    assert!(!exported.conflict);
    assert!(exported.worktree_baseline_changed);
    assert!(exported.new_worktree_fingerprint.is_some());

    // 3. Manual user edit on disk -> CAS refuses to overwrite and returns first_change diff!
    let exported_file = repo_root.join("docs/delivery/report.md");
    fs::write(&exported_file, "# User Manual Edit\nDo not overwrite me!\n").unwrap();
    let conflict = export_delivery_report_core(
        &store,
        &repo_root,
        "repo-a5",
        &delivery.id,
        "docs/delivery/report.md",
        exported.written_digest.as_deref(),
        false,
        None,
    )
    .await
    .unwrap();
    assert!(!conflict.exported);
    assert!(conflict.conflict);
    assert!(conflict.first_change.is_some());
    assert!(
        fs::read_to_string(&exported_file)
            .unwrap()
            .contains("Do not overwrite me!")
    );

    // Revisioned export saves alongside without clobbering user edit.
    let rev_export = export_delivery_report_core(
        &store,
        &repo_root,
        "repo-a5",
        &delivery_v2.id,
        "docs/delivery/report.md",
        None,
        true,
        None,
    )
    .await
    .unwrap();
    assert!(rev_export.exported);
    assert_eq!(rev_export.relative_path, "docs/delivery/report.r2.md");

    // 4. Concurrent exports to the same path serialize safely without corrupting disk content.
    let (c1, c2) = tokio::join!(
        export_delivery_report_core(
            &store,
            &repo_root,
            "repo-a5",
            &delivery.id,
            "docs/delivery/concurrent.md",
            None,
            false,
            None,
        ),
        export_delivery_report_core(
            &store,
            &repo_root,
            "repo-a5",
            &delivery.id,
            "docs/delivery/concurrent.md",
            None,
            false,
            None,
        )
    );
    assert!(c1.unwrap().exported);
    assert!(c2.unwrap().exported);

    // 5. External claim import stays external_unverified & detects tampered/swapped evidence digest!
    let ev_file = repo_root.join("external-proof.txt");
    fs::write(&ev_file, "tampered content").unwrap();
    let claim_file = repo_root.join("external-claim.md");
    fs::write(
        &claim_file,
        format!(
            "# External Test Claim\nEVIDENCE_FILE: external-proof.txt sha256={}\n",
            sha256_hex("original expected content")
        ),
    )
    .unwrap();
    let imported = import_external_delivery_claim_core(
        &store,
        &repo_root,
        "repo-a5",
        "task-a5",
        "external-claim.md",
        &[],
    )
    .await
    .unwrap();
    assert_eq!(imported.status, "external_unverified");
    assert!(!imported.report.external_verified);
    assert_eq!(imported.report.source_origin, "external_imported");
    assert!(
        imported
            .evidence_checks
            .iter()
            .any(|c| c.status == "digest_mismatch")
    );
    assert!(!imported.integrity_issues.is_empty());
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_a6_worktree_mutation_invalidates_every_backend_gate_consistently() {
    let (_tmp, repo_root) = init_git_checkout("p3-a6");
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

    let criteria_lines = vec![
        "[AC-01] Code review passes".to_owned(),
        "[AC-02] Cargo test passes".to_owned(),
    ];
    let (_plan, submission, fp, run_ids) = seed_task_and_plan(
        &store,
        "repo-a6",
        "task-a6",
        "plan-a6",
        &repo_root,
        &criteria_lines,
        Some(PipelineTestCommand {
            program: "cargo".into(),
            args: vec!["test".into()],
        }),
        true,
    )
    .await;

    let frozen = parse_acceptance_criteria_rules(&criteria_lines);
    let now = Utc::now().timestamp_millis();
    // Issue native evidence for BOTH criteria on the current clean fingerprint.
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: format!("ev_{}", Uuid::new_v4().simple()),
            repo_key: "repo-a6".into(),
            task_id: "task-a6".into(),
            task_revision: 1,
            plan_id: Some("plan-a6".into()),
            plan_version: Some(1),
            step_id: Some("review".into()),
            run_id: run_ids.get("review").cloned(),
            criterion_id: Some("AC-01".into()),
            criterion_digest: Some(frozen[0].definition_digest.clone()),
            evidence_type: "code_review".into(),
            source_kind: "native_cli_tool".into(),
            adapter: None,
            status: "passed".into(),
            origin_role: "reviewer".into(),
            build_id: Some(fp.fingerprint.clone()),
            head_commit: fp.head_commit.clone(),
            fingerprint: Some(fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("rev")),
            case_ids_json: "[]".into(),
            artifact_ids_json: "[]".into(),
            summary: "Reviewed code".into(),
            detail_json: "{}".into(),
            created_at_ms: now,
        })
        .await
        .unwrap();
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: format!("ev_{}", Uuid::new_v4().simple()),
            repo_key: "repo-a6".into(),
            task_id: "task-a6".into(),
            task_revision: 1,
            plan_id: Some("plan-a6".into()),
            plan_version: Some(1),
            step_id: Some(TEST_STEP_ID.into()),
            run_id: run_ids.get(TEST_STEP_ID).cloned(),
            criterion_id: Some("AC-02".into()),
            criterion_digest: Some(frozen[1].definition_digest.clone()),
            evidence_type: "automated_test".into(),
            source_kind: "native_test_runner".into(),
            adapter: Some("cargo_test".into()),
            status: "passed".into(),
            origin_role: "test_runner".into(),
            build_id: Some(fp.fingerprint.clone()),
            head_commit: fp.head_commit.clone(),
            fingerprint: Some(fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("test")),
            case_ids_json: r#"["ok_add"]"#.into(),
            artifact_ids_json: "[]".into(),
            summary: "Cargo passed".into(),
            detail_json: "{}".into(),
            created_at_ms: now,
        })
        .await
        .unwrap();

    // Before attaching GitHub issue binding: non-GitHub task CANNOT create a PR (can_create_pr=false).
    let non_gh_pr = verify_pr_readiness_core(
        &store,
        vault.path(),
        "repo-a6",
        "task-a6",
        fp.head_commit.as_deref(),
        Some(&fp.fingerprint),
    )
    .await
    .unwrap();
    assert!(!non_gh_pr.allowed);
    assert!(!non_gh_pr.verdict.can_create_pr);

    // Attach real GitHub issue reference (same revision 1, on real named branch & clean checkout).
    store
        .upsert_workspace_record(&UpsertWorkspaceRecord {
            id: None,
            workspace_id: Some("personal".into()),
            entity_type: "agent_task".into(),
            scope_key: "repo-a6".into(),
            record_key: "task-a6".into(),
            visibility: Some("personal".into()),
            status: Some("open".into()),
            owner_id: None,
            payload_json: json!({
                "title": "Task task-a6",
                "goal": "Deliver verified feature",
                "acceptanceCriteria": criteria_lines.join("\n"),
                "deviceWorktreePath": repo_root.to_string_lossy(),
                "revision": 1,
                "stage": "in_progress",
                "externalRef": {
                    "provider": "github",
                    "kind": "issue",
                    "number": 42
                }
            })
            .to_string(),
            external_ref_json: None,
        })
        .await
        .unwrap();

    // Before mutation: EVERY backend gate passes consistently (including real GitHub PR readiness)!
    let live_ok = load_live_verdict_for_task(&store, vault.path(), "repo-a6", "task-a6")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(live_ok.overall_status, VerdictStatus::Passed);
    assert!(live_ok.can_auto_archive);
    assert!(live_ok.can_writeback_docs);
    assert!(live_ok.can_create_pr);
    assert!(live_ok.can_advance_milestone);

    assert!(
        evaluate_task_archive_core(&store, vault.path(), "repo-a6", "task-a6", None)
            .await
            .unwrap()
            .eligible
    );
    assert!(
        verify_docs_writeback_core(
            &store,
            vault.path(),
            "repo-a6",
            "task-a6",
            &[ExpectedCriterionDigest {
                criterion_id: "AC-01".into(),
                definition_digest: frozen[0].definition_digest.clone(),
            }],
            Some(&fp.fingerprint),
        )
        .await
        .unwrap()
        .allowed
    );
    let pr_ready = verify_pr_readiness_core(
        &store,
        vault.path(),
        "repo-a6",
        "task-a6",
        fp.head_commit.as_deref(),
        Some(&fp.fingerprint),
    )
    .await
    .unwrap();
    assert!(
        pr_ready.allowed,
        "expected PR ready: {:?}",
        pr_ready.blocking_reasons
    );
    assert!(
        pr_ready
            .head_sha
            .as_deref()
            .is_some_and(|sha| sha.len() == 40),
        "expected full 40-char commit OID"
    );
    assert!(
        verify_submission_for_milestone_handoff(&store, &submission)
            .await
            .is_ok()
    );

    // Mutate worktree -> EVERY backend gate must consistently degrade to stale/expired & reject!
    fs::write(
        repo_root.join("README.md"),
        "# Mutated after verification\n",
    )
    .unwrap();

    let live_stale = load_live_verdict_for_task(&store, vault.path(), "repo-a6", "task-a6")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(live_stale.overall_status, VerdictStatus::Expired);
    assert!(!live_stale.can_auto_archive);
    assert!(!live_stale.can_writeback_docs);
    assert!(!live_stale.can_create_pr);
    assert!(!live_stale.can_advance_milestone);

    assert!(
        !evaluate_task_archive_core(&store, vault.path(), "repo-a6", "task-a6", None)
            .await
            .unwrap()
            .eligible
    );
    assert!(
        !verify_docs_writeback_core(
            &store,
            vault.path(),
            "repo-a6",
            "task-a6",
            &[ExpectedCriterionDigest {
                criterion_id: "AC-01".into(),
                definition_digest: frozen[0].definition_digest.clone(),
            }],
            Some(&fp.fingerprint),
        )
        .await
        .unwrap()
        .allowed
    );
    assert!(
        !verify_pr_readiness_core(
            &store,
            vault.path(),
            "repo-a6",
            "task-a6",
            fp.head_commit.as_deref(),
            Some(&fp.fingerprint),
        )
        .await
        .unwrap()
        .allowed
    );
    assert!(
        verify_submission_for_milestone_handoff(&store, &submission)
            .await
            .is_err()
    );
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_rework_a_strict_adjudication_and_verification_reject_all_bypasses() {
    let (_tmp, repo_root) = init_git_checkout("p3-rework-a");
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

    // 1. Suite-level pass with unrelated cases, missing/wrong criterion digest, superseded
    //    attempt, and multi-required-evidence intersection checks.
    let criteria_lines = vec![
        "[AC-01] Code review check — method=code_review".to_owned(),
        "[AC-02] Unit test check — method=automated_test".to_owned(),
    ];
    let (_plan, _sub, fp, run_ids) = seed_task_and_plan(
        &store,
        "repo-ra",
        "task-ra",
        "plan-ra",
        &repo_root,
        &criteria_lines,
        Some(PipelineTestCommand {
            program: "cargo".into(),
            args: vec!["test".into(), "--offline".into()],
        }),
        true,
    )
    .await;
    let frozen = parse_acceptance_criteria_rules(&criteria_lines);
    let now = Utc::now().timestamp_millis();

    // 1a. Suite-level passing evidence (criterion_id = None, unrelated case) MUST NOT pass AC-02.
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_suite_unrelated".into(),
            repo_key: "repo-ra".into(),
            task_id: "task-ra".into(),
            task_revision: 1,
            plan_id: Some("plan-ra".into()),
            plan_version: Some(1),
            step_id: Some(TEST_STEP_ID.into()),
            run_id: run_ids.get(TEST_STEP_ID).cloned(),
            criterion_id: None,
            criterion_digest: None,
            evidence_type: "automated_test".into(),
            source_kind: "native_test_runner".into(),
            adapter: Some("cargo_test".into()),
            status: "passed".into(),
            origin_role: "test_runner".into(),
            build_id: Some(fp.fingerprint.clone()),
            head_commit: fp.head_commit.clone(),
            fingerprint: Some(fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("unrelated")),
            case_ids_json: r#"["unrelated_smoke_test"]"#.into(),
            artifact_ids_json: "[]".into(),
            summary: "unrelated suite passed".into(),
            detail_json: "{}".into(),
            created_at_ms: now,
        })
        .await
        .unwrap();
    let v_unmapped = load_live_verdict_for_task(&store, vault.path(), "repo-ra", "task-ra")
        .await
        .unwrap()
        .unwrap();
    let ac2 = v_unmapped
        .criteria
        .iter()
        .find(|c| c.criterion_id == "AC-02")
        .unwrap();
    assert_ne!(ac2.status, VerdictStatus::Passed);
    assert!(
        ac2.failure_reasons
            .iter()
            .any(|r| r.contains("unmapped_test_cases::")),
        "expected visible unmapped_test_cases reason, got {:?}",
        ac2.failure_reasons
    );

    // 1b. Matching criterion_id WITHOUT digest (or with wrong digest) MUST NOT pass AC-02.
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_missing_digest".into(),
            repo_key: "repo-ra".into(),
            task_id: "task-ra".into(),
            task_revision: 1,
            plan_id: Some("plan-ra".into()),
            plan_version: Some(1),
            step_id: Some(TEST_STEP_ID.into()),
            run_id: run_ids.get(TEST_STEP_ID).cloned(),
            criterion_id: Some("AC-02".into()),
            criterion_digest: None,
            evidence_type: "automated_test".into(),
            source_kind: "native_test_runner".into(),
            adapter: Some("cargo_test".into()),
            status: "passed".into(),
            origin_role: "test_runner".into(),
            build_id: Some(fp.fingerprint.clone()),
            head_commit: fp.head_commit.clone(),
            fingerprint: Some(fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("nodig")),
            case_ids_json: r#"["ac_02_test"]"#.into(),
            artifact_ids_json: "[]".into(),
            summary: "missing digest".into(),
            detail_json: "{}".into(),
            created_at_ms: now + 1,
        })
        .await
        .unwrap();
    let v_nodig = load_live_verdict_for_task(&store, vault.path(), "repo-ra", "task-ra")
        .await
        .unwrap()
        .unwrap();
    let ac2 = v_nodig
        .criteria
        .iter()
        .find(|c| c.criterion_id == "AC-02")
        .unwrap();
    assert_ne!(ac2.status, VerdictStatus::Passed);
    assert!(
        ac2.failure_reasons
            .iter()
            .any(|r| r.contains("criterion_digest_mismatch::")),
        "expected criterion_digest_mismatch reason, got {:?}",
        ac2.failure_reasons
    );

    // 1c. Superseded step run_id MUST be rejected as Expired with visible superseded_attempt reason.
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_old_attempt".into(),
            repo_key: "repo-ra".into(),
            task_id: "task-ra".into(),
            task_revision: 1,
            plan_id: Some("plan-ra".into()),
            plan_version: Some(1),
            step_id: Some(TEST_STEP_ID.into()),
            run_id: Some("superseded-run-id".into()),
            criterion_id: Some("AC-02".into()),
            criterion_digest: Some(frozen[1].definition_digest.clone()),
            evidence_type: "automated_test".into(),
            source_kind: "native_test_runner".into(),
            adapter: Some("cargo_test".into()),
            status: "passed".into(),
            origin_role: "test_runner".into(),
            build_id: Some(fp.fingerprint.clone()),
            head_commit: fp.head_commit.clone(),
            fingerprint: Some(fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("old")),
            case_ids_json: r#"["ac_02_test"]"#.into(),
            artifact_ids_json: "[]".into(),
            summary: "old attempt passed".into(),
            detail_json: "{}".into(),
            created_at_ms: now + 2,
        })
        .await
        .unwrap();
    let v_old = load_live_verdict_for_task(&store, vault.path(), "repo-ra", "task-ra")
        .await
        .unwrap()
        .unwrap();
    let ac2 = v_old
        .criteria
        .iter()
        .find(|c| c.criterion_id == "AC-02")
        .unwrap();
    assert_eq!(ac2.status, VerdictStatus::Expired);
    assert!(
        ac2.failure_reasons
            .iter()
            .any(|r| r.contains("superseded_attempt::")),
        "expected superseded_attempt reason, got {:?}",
        ac2.failure_reasons
    );

    // 2. Multi-required-evidence intersection: criterion requiring BOTH code_review AND automated_test.
    let (_plan_m, _sub_m, fp_m, run_ids_m) = seed_task_and_plan(
        &store,
        "repo-multi",
        "task-multi",
        "plan-multi",
        &repo_root,
        &["[AC-BOTH] Needs both review and unit test — method=automated_test".to_owned()],
        Some(PipelineTestCommand {
            program: "cargo".into(),
            args: vec!["test".into(), "--offline".into()],
        }),
        false,
    )
    .await;
    let mut both_rule = parse_acceptance_criteria_rules(&[
        "[AC-BOTH] Needs both review and unit test — method=automated_test".to_owned(),
    ])
    .pop()
    .unwrap();
    both_rule.required_evidence_types = vec!["code_review".into(), "automated_test".into()];
    both_rule.definition_digest = both_rule.compute_digest();
    store
        .freeze_acceptance_criteria(&[both_rule.to_stored(
            "repo-multi",
            "task-multi",
            1,
            "plan-multi",
            1,
            now,
        )])
        .await
        .unwrap();

    // Only code_review provided -> MUST remain blocked with automated_test in missing_evidence_types.
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_both_rev".into(),
            repo_key: "repo-multi".into(),
            task_id: "task-multi".into(),
            task_revision: 1,
            plan_id: Some("plan-multi".into()),
            plan_version: Some(1),
            step_id: Some("review".into()),
            run_id: run_ids_m.get("review").cloned(),
            criterion_id: Some("AC-BOTH".into()),
            criterion_digest: Some(both_rule.definition_digest.clone()),
            evidence_type: "code_review".into(),
            source_kind: "native_cli_tool".into(),
            adapter: None,
            status: "passed".into(),
            origin_role: "reviewer".into(),
            build_id: Some(fp_m.fingerprint.clone()),
            head_commit: fp_m.head_commit.clone(),
            fingerprint: Some(fp_m.fingerprint.clone()),
            report_digest: Some(sha256_hex("rev-both")),
            case_ids_json: "[]".into(),
            artifact_ids_json: "[]".into(),
            summary: "reviewed".into(),
            detail_json: "{}".into(),
            created_at_ms: now + 3,
        })
        .await
        .unwrap();
    let v_partial = load_live_verdict_for_task(&store, vault.path(), "repo-multi", "task-multi")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(v_partial.criteria[0].status, VerdictStatus::NotRun);
    assert_eq!(
        v_partial.criteria[0].missing_evidence_types,
        vec!["automated_test".to_owned()]
    );

    // Add automated_test too -> intersection satisfied -> Passed!
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_both_test".into(),
            repo_key: "repo-multi".into(),
            task_id: "task-multi".into(),
            task_revision: 1,
            plan_id: Some("plan-multi".into()),
            plan_version: Some(1),
            step_id: Some(TEST_STEP_ID.into()),
            run_id: run_ids_m.get(TEST_STEP_ID).cloned(),
            criterion_id: Some("AC-BOTH".into()),
            criterion_digest: Some(both_rule.definition_digest.clone()),
            evidence_type: "automated_test".into(),
            source_kind: "native_test_runner".into(),
            adapter: Some("cargo_test".into()),
            status: "passed".into(),
            origin_role: "test_runner".into(),
            build_id: Some(fp_m.fingerprint.clone()),
            head_commit: fp_m.head_commit.clone(),
            fingerprint: Some(fp_m.fingerprint.clone()),
            report_digest: Some(sha256_hex("test-both")),
            case_ids_json: r#"["ac_both_unit"]"#.into(),
            artifact_ids_json: "[]".into(),
            summary: "cargo passed".into(),
            detail_json: "{}".into(),
            created_at_ms: now + 4,
        })
        .await
        .unwrap();
    let v_full = load_live_verdict_for_task(&store, vault.path(), "repo-multi", "task-multi")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(v_full.criteria[0].status, VerdictStatus::Passed);
    assert!(v_full.criteria[0].missing_evidence_types.is_empty());

    // 3. Single file_read claiming 2 CodeReview criteria MUST be rejected (single_read_multi_claim);
    //    command_execution alone cannot satisfy CodeReview; browser event cannot mint runtime_interaction.
    let cr_lines = vec![
        "[AC-R1] Error handling follows repo conventions — method=code_review".to_owned(),
        "[AC-R2] Logging omits secrets — method=code_review".to_owned(),
    ];
    let (_plan_cr, sub_cr, fp_cr, run_ids_cr) = seed_task_and_plan(
        &store, "repo-cr", "task-cr", "plan-cr", &repo_root, &cr_lines, None, true,
    )
    .await;
    let exec_cr = Execution {
        fallback: None,
        recovery_revision: None,
        store: store.clone(),
        submission: sub_cr,
        project_path: repo_root.to_string_lossy().into_owned(),
        task_revision: 1,
        collaboration: None,
        run_id: run_ids_cr["review"].clone(),
        plan_step: Some("review".into()),
        lease: "lease".into(),
        cancel: tokio_util::sync::CancellationToken::new(),
        test_command: None,
    };
    let one_read = [NativeToolOutcome {
        event_id: Some("read_only_1".into()),
        category: "file_read".into(),
        phase: "completed",
        exit_code: Some(0),
        label: Some("Read src/errors.rs".into()),
        detail_digest: Some(sha256_hex("src/errors.rs")),
    }];
    let two_claims = "EVIDENCE AC-R1: Checked src/errors.rs variants cleanly.\nEVIDENCE AC-R2: Checked logging statements across modules.";
    let (eval_one, blocked_one) = exec_cr
        .evaluation_with_context(
            StepExecutionMode::ReadOnly,
            two_claims,
            true,
            &one_read,
            Some(0),
            &fp_cr,
            None,
            "reviewer",
            Some("review"),
        )
        .await;
    assert!(
        blocked_one,
        "single file_read must NOT pass 2 CodeReview ACs"
    );
    assert!(
        eval_one["methodMismatches"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m
                .as_str()
                .unwrap_or("")
                .contains("single_read_multi_claim::"))
    );

    let only_cmd = [NativeToolOutcome {
        event_id: Some("cmd_1".into()),
        category: "command_execution".into(),
        phase: "completed",
        exit_code: Some(0),
        label: Some("git status".into()),
        detail_digest: None,
    }];
    let (eval_cmd, blocked_cmd) = exec_cr
        .evaluation_with_context(
            StepExecutionMode::ReadOnly,
            two_claims,
            true,
            &only_cmd,
            Some(0),
            &fp_cr,
            None,
            "reviewer",
            Some("review"),
        )
        .await;
    assert!(
        blocked_cmd,
        "command_execution alone must not satisfy CodeReview"
    );
    assert!(
        eval_cmd["methodMismatches"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m.as_str().unwrap_or("").contains("missing_file_read::"))
    );

    // 4. Human experience: engineering-passed awaiting experience, strict AC binding (no None/other AC),
    //    and earlier needs_adjustment MUST NOT permanently lock later accepted on the same build!
    let hum_lines = vec![
        "[AC-01] Code review check — method=code_review".to_owned(),
        "[AC-02] Cargo test passes — method=automated_test".to_owned(),
        "[AC-03] Manual interaction feel — method=human_experience".to_owned(),
    ];
    let (_plan_h, _sub_h, fp_h, run_ids_h) = seed_task_and_plan(
        &store,
        "repo-hum",
        "task-hum",
        "plan-hum",
        &repo_root,
        &hum_lines,
        Some(PipelineTestCommand {
            program: "cargo".into(),
            args: vec!["test".into(), "--offline".into()],
        }),
        true,
    )
    .await;
    let hum_rules = parse_acceptance_criteria_rules(&hum_lines);
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_hum_rev".into(),
            repo_key: "repo-hum".into(),
            task_id: "task-hum".into(),
            task_revision: 1,
            plan_id: Some("plan-hum".into()),
            plan_version: Some(1),
            step_id: Some("review".into()),
            run_id: run_ids_h.get("review").cloned(),
            criterion_id: Some("AC-01".into()),
            criterion_digest: Some(hum_rules[0].definition_digest.clone()),
            evidence_type: "code_review".into(),
            source_kind: "native_cli_tool".into(),
            adapter: None,
            status: "passed".into(),
            origin_role: "reviewer".into(),
            build_id: Some(fp_h.fingerprint.clone()),
            head_commit: fp_h.head_commit.clone(),
            fingerprint: Some(fp_h.fingerprint.clone()),
            report_digest: Some(sha256_hex("h-rev")),
            case_ids_json: "[]".into(),
            artifact_ids_json: "[]".into(),
            summary: "reviewed".into(),
            detail_json: "{}".into(),
            created_at_ms: now + 10,
        })
        .await
        .unwrap();
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_hum_test".into(),
            repo_key: "repo-hum".into(),
            task_id: "task-hum".into(),
            task_revision: 1,
            plan_id: Some("plan-hum".into()),
            plan_version: Some(1),
            step_id: Some(TEST_STEP_ID.into()),
            run_id: run_ids_h.get(TEST_STEP_ID).cloned(),
            criterion_id: Some("AC-02".into()),
            criterion_digest: Some(hum_rules[1].definition_digest.clone()),
            evidence_type: "automated_test".into(),
            source_kind: "native_test_runner".into(),
            adapter: Some("cargo_test".into()),
            status: "passed".into(),
            origin_role: "test_runner".into(),
            build_id: Some(fp_h.fingerprint.clone()),
            head_commit: fp_h.head_commit.clone(),
            fingerprint: Some(fp_h.fingerprint.clone()),
            report_digest: Some(sha256_hex("h-test")),
            case_ids_json: r#"["ac_02_core"]"#.into(),
            artifact_ids_json: "[]".into(),
            summary: "cargo passed".into(),
            detail_json: "{}".into(),
            created_at_ms: now + 11,
        })
        .await
        .unwrap();

    // Engineering checks passed, awaiting human experience:
    let v_wait = load_live_verdict_for_task(&store, vault.path(), "repo-hum", "task-hum")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        v_wait
            .dimensions
            .iter()
            .find(|d| d.dimension == "implementation")
            .unwrap()
            .status,
        VerdictStatus::Passed
    );
    assert_eq!(
        v_wait
            .dimensions
            .iter()
            .find(|d| d.dimension == "independent_review")
            .unwrap()
            .status,
        VerdictStatus::Passed
    );
    assert_eq!(
        v_wait
            .dimensions
            .iter()
            .find(|d| d.dimension == "project_tests")
            .unwrap()
            .status,
        VerdictStatus::Passed
    );
    assert_eq!(
        v_wait
            .dimensions
            .iter()
            .find(|d| d.dimension == "human_experience")
            .unwrap()
            .status,
        VerdictStatus::NotRun
    );
    assert_eq!(v_wait.overall_status, VerdictStatus::NotRun);
    assert!(!v_wait.can_auto_archive);

    // Feedback with criterion_id = None or wrong AC ("AC-01") MUST NOT pass AC-03.
    record_product_feedback_core(
        &store,
        &repo_root,
        "repo-hum",
        "task-hum",
        None,
        "build-h1",
        &fp_h.fingerprint,
        fp_h.head_commit.as_deref(),
        &[
            ProductFeedbackAspectInput {
                criterion_id: None,
                criterion_digest: None,
                aspect: "general".into(),
                verdict: "accepted".into(),
                note: "Looks okay overall without AC binding".into(),
                preserve_behavior: false,
                create_defect_todo: false,
                scope_path: None,
            },
            ProductFeedbackAspectInput {
                criterion_id: Some("AC-01".into()),
                criterion_digest: None,
                aspect: "other".into(),
                verdict: "accepted".into(),
                note: "Bound to wrong AC".into(),
                preserve_behavior: false,
                create_defect_todo: false,
                scope_path: None,
            },
        ],
    )
    .await
    .unwrap();
    let v_wrong_fb = load_live_verdict_for_task(&store, vault.path(), "repo-hum", "task-hum")
        .await
        .unwrap()
        .unwrap();
    let ac3_wrong = v_wrong_fb
        .criteria
        .iter()
        .find(|c| c.criterion_id == "AC-03")
        .unwrap();
    assert_eq!(ac3_wrong.status, VerdictStatus::NotRun);
    assert!(
        ac3_wrong
            .failure_reasons
            .iter()
            .any(|r| r.contains("unmapped_human_feedback::"))
    );

    // Record needs_adjustment on AC-03 -> Failed.
    record_product_feedback_core(
        &store,
        &repo_root,
        "repo-hum",
        "task-hum",
        None,
        "build-h1",
        &fp_h.fingerprint,
        fp_h.head_commit.as_deref(),
        &[ProductFeedbackAspectInput {
            criterion_id: Some("AC-03".into()),
            criterion_digest: None,
            aspect: "feel".into(),
            verdict: "needs_adjustment".into(),
            note: "Initial feel too sluggish".into(),
            preserve_behavior: false,
            create_defect_todo: false,
            scope_path: None,
        }],
    )
    .await
    .unwrap();
    let v_rej = load_live_verdict_for_task(&store, vault.path(), "repo-hum", "task-hum")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        v_rej
            .criteria
            .iter()
            .find(|c| c.criterion_id == "AC-03")
            .unwrap()
            .status,
        VerdictStatus::Failed
    );
    assert_eq!(v_rej.overall_status, VerdictStatus::Failed);

    // Record a LATER accepted on the SAME build/revision/AC-03 -> supersedes earlier rejection!
    record_product_feedback_core(
        &store,
        &repo_root,
        "repo-hum",
        "task-hum",
        None,
        "build-h1",
        &fp_h.fingerprint,
        fp_h.head_commit.as_deref(),
        &[ProductFeedbackAspectInput {
            criterion_id: Some("AC-03".into()),
            criterion_digest: None,
            aspect: "feel".into(),
            verdict: "accepted".into(),
            note: "Retested and confirmed crisp feel".into(),
            preserve_behavior: false,
            create_defect_todo: false,
            scope_path: None,
        }],
    )
    .await
    .unwrap();
    let v_reaccepted = load_live_verdict_for_task(&store, vault.path(), "repo-hum", "task-hum")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        v_reaccepted
            .criteria
            .iter()
            .find(|c| c.criterion_id == "AC-03")
            .unwrap()
            .status,
        VerdictStatus::Passed
    );
    assert_eq!(
        v_reaccepted
            .dimensions
            .iter()
            .find(|d| d.dimension == "human_experience")
            .unwrap()
            .status,
        VerdictStatus::Passed
    );
    assert_eq!(v_reaccepted.overall_status, VerdictStatus::Passed);
    assert!(v_reaccepted.can_auto_archive);
}

#[cfg(unix)]
fn copy_fixture_dir_filtered(src: &Path, dst: &Path, skip_names: &[&str]) {
    fs::create_dir_all(dst).expect("create temp fixture dir");
    for entry in fs::read_dir(src).expect("read fixture dir") {
        let entry = entry.expect("dir entry");
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if skip_names.iter().any(|skip| *skip == name_str) {
            continue;
        }
        let from = entry.path();
        let to = dst.join(&name);
        let meta = fs::symlink_metadata(&from).expect("metadata");
        if meta.file_type().is_dir() {
            copy_fixture_dir_filtered(&from, &to, skip_names);
        } else if meta.file_type().is_file() {
            fs::copy(&from, &to).expect("copy fixture file");
        }
    }
}

#[cfg(unix)]
fn init_isolated_git_repo_in_dir(dir: &Path, extra_gitignore: &str) -> PathBuf {
    let gitignore_path = dir.join(".gitignore");
    let mut existing = fs::read_to_string(&gitignore_path).unwrap_or_default();
    if !existing.is_empty() && !existing.ends_with('\n') {
        existing.push('\n');
    }
    existing.push_str(extra_gitignore);
    fs::write(&gitignore_path, existing).expect("write .gitignore");

    let repo = git2::Repository::init(dir).expect("init isolated git repo");
    let mut index = repo.index().expect("open git index");
    index
        .add_path(Path::new(".gitignore"))
        .expect("stage .gitignore");
    index.write().expect("write git index");
    let tree = repo
        .find_tree(index.write_tree().expect("write tree"))
        .expect("find tree");
    let sig = git2::Signature::now("Tester", "tester@nodal.local").expect("git sig");
    repo.commit(Some("HEAD"), &sig, &sig, "init fixture", &tree, &[])
        .expect("commit fixture");
    dir.canonicalize().expect("canonicalize isolated fixture")
}

#[cfg(unix)]
fn derive_cargo_ac_id(case_name: &str) -> String {
    let leaf = case_name.rsplit("::").next().unwrap_or(case_name);
    let normalized = leaf.replace('_', "-").to_ascii_uppercase();
    if let Some(idx) = normalized.find("AC-") {
        let tail: String = normalized[idx..]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
            .collect();
        let parts: Vec<&str> = tail.split('-').filter(|p| !p.is_empty()).collect();
        if parts.len() >= 2 {
            return format!("{}-{}", parts[0], parts[1]);
        }
    }
    let clean: String = leaf
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        .take(32)
        .collect();
    if clean
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic())
    {
        clean.to_ascii_uppercase()
    } else {
        "AC-01".into()
    }
}

/// Opt-in real-fixture acceptance test driven by `P3_FIXTURE_DIR`.
///
/// Runs REAL `cargo test --offline --lib --color never` on `<P3_FIXTURE_DIR>/cargo/` and REAL
/// `node node_modules/playwright/cli.js test --reporter=json` on `<P3_FIXTURE_DIR>/web/`
/// (in isolated temporary copies without mutating the fixture directory), flowing end-to-end
/// through controlled command capture -> controlled report file -> AC mapping -> artifact vault
/// ingestion -> unified Rust adjudication, plus `<P3_FIXTURE_DIR>/../playwright-unavailable.json`.
#[cfg(unix)]
#[tokio::test]
#[ignore = "opt-in: requires P3_FIXTURE_DIR pointing to local cargo/ and web/ fixtures"]
#[allow(clippy::too_many_lines)]
async fn p3_opt_in_real_fixture_acceptance() {
    let fixture_dir = PathBuf::from(
        std::env::var("P3_FIXTURE_DIR")
            .expect("P3_FIXTURE_DIR must be set to run opt-in real fixture acceptance"),
    );
    assert!(
        fixture_dir.is_dir(),
        "P3_FIXTURE_DIR does not exist: {}",
        fixture_dir.display()
    );
    let cargo_src = fixture_dir.join("cargo");
    let web_src = fixture_dir.join("web");
    let unavailable_json_path = fixture_dir
        .parent()
        .expect("P3_FIXTURE_DIR must have a parent directory")
        .join("playwright-unavailable.json");
    assert!(
        cargo_src.is_dir(),
        "Missing cargo/ fixture at {}",
        cargo_src.display()
    );
    assert!(
        web_src.is_dir(),
        "Missing web/ fixture at {}",
        web_src.display()
    );
    assert!(
        unavailable_json_path.is_file(),
        "Missing playwright-unavailable.json at {}",
        unavailable_json_path.display()
    );

    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

    // ---- 1. Real Cargo fixture: cargo test --offline --lib --color never ----
    let cargo_tmp = tempfile::tempdir().unwrap();
    let cargo_work = cargo_tmp.path().join("cargo");
    copy_fixture_dir_filtered(&cargo_src, &cargo_work, &["target", ".git"]);
    let cargo_root = init_isolated_git_repo_in_dir(&cargo_work, "target/\n");

    let cargo_cmd = PipelineTestCommand {
        program: "cargo".into(),
        args: vec![
            "test".into(),
            "--offline".into(),
            "--lib".into(),
            "--color".into(),
            "never".into(),
        ],
    };
    assert_eq!(
        adapters::detect_adapter_for_command(&cargo_cmd),
        Some(adapters::TestAdapterKind::CargoTest)
    );
    let (cargo_code, cargo_tail, cargo_cap) =
        run_bounded_test_command_captured(&cargo_cmd, &cargo_root, Duration::from_mins(2))
            .await
            .expect("execute real cargo fixture");
    assert_eq!(cargo_code, Some(0), "cargo fixture failed:\n{cargo_tail}");
    let (cargo_full, _, cargo_trunc) = cargo_cap.read_effective_report().unwrap();
    let cargo_parsed = adapters::parse_test_report(
        Some(&cargo_cmd),
        &cargo_full,
        cargo_code,
        &cargo_root.to_string_lossy(),
        cargo_trunc,
    );
    assert_eq!(cargo_parsed.adapter, adapters::TestAdapterKind::CargoTest);
    assert_eq!(cargo_parsed.status, ParsedStatus::Passed);
    assert!(
        !cargo_parsed.passed_case_names.is_empty(),
        "cargo fixture executed zero passing lib tests"
    );

    let cargo_ac_id = derive_cargo_ac_id(&cargo_parsed.passed_case_names[0]);
    let cargo_criteria = vec![
        format!("[{cargo_ac_id}] Cargo fixture unit tests pass — method=automated_test"),
        "[AC-UNMAPPED] Unrelated cargo criterion must not pass — method=automated_test".to_owned(),
    ];
    let (_c_plan, c_sub, c_fp, c_runs) = seed_task_and_plan(
        &store,
        "repo-fix-cargo",
        "task-fix-cargo",
        "plan-fix-cargo",
        &cargo_root,
        &cargo_criteria,
        Some(cargo_cmd.clone()),
        true,
    )
    .await;
    let cargo_exec = Execution {
        fallback: None,
        recovery_revision: None,
        store: store.clone(),
        submission: c_sub,
        project_path: cargo_root.to_string_lossy().into_owned(),
        task_revision: 1,
        collaboration: None,
        run_id: c_runs[TEST_STEP_ID].clone(),
        plan_step: Some(TEST_STEP_ID.into()),
        lease: "lease".into(),
        cancel: tokio_util::sync::CancellationToken::new(),
        test_command: Some(cargo_cmd),
    };
    let cargo_ev = cargo_exec
        .sample_controlled_into_vault(
            &cargo_tail,
            cargo_code,
            &c_fp,
            false,
            Some(&cargo_cap),
            vault.path(),
        )
        .await;
    assert_eq!(cargo_ev["classification"], "passed");
    assert_eq!(cargo_ev["adapter"], "cargo_test");
    cargo_cap.cleanup();

    let cargo_verdict =
        load_live_verdict_for_task(&store, vault.path(), "repo-fix-cargo", "task-fix-cargo")
            .await
            .unwrap()
            .unwrap();
    let cargo_matched = cargo_verdict
        .criteria
        .iter()
        .find(|c| c.criterion_id == cargo_ac_id)
        .unwrap();
    assert_eq!(
        cargo_matched.status,
        VerdictStatus::Passed,
        "Expected {cargo_ac_id} to pass; reasons={:?}",
        cargo_matched.failure_reasons
    );
    assert!(!cargo_matched.evidence.is_empty());
    let cargo_unmapped = cargo_verdict
        .criteria
        .iter()
        .find(|c| c.criterion_id == "AC-UNMAPPED")
        .unwrap();
    assert_ne!(cargo_unmapped.status, VerdictStatus::Passed);
    assert!(
        cargo_unmapped
            .failure_reasons
            .iter()
            .any(|r| r.contains("unmapped_test_cases::"))
    );

    // ---- 2. Real Playwright fixture: node node_modules/playwright/cli.js test --reporter=json ----
    let web_tmp = tempfile::tempdir().unwrap();
    let web_work = web_tmp.path().join("web");
    copy_fixture_dir_filtered(
        &web_src,
        &web_work,
        &["node_modules", "test-results", "playwright-report", ".git"],
    );
    let src_node_modules = web_src.join("node_modules");
    assert!(
        src_node_modules.is_dir(),
        "Missing web/node_modules at {}",
        src_node_modules.display()
    );
    std::os::unix::fs::symlink(&src_node_modules, web_work.join("node_modules"))
        .expect("symlink fixture node_modules");
    let web_root = init_isolated_git_repo_in_dir(
        &web_work,
        "node_modules/\ntest-results/\nplaywright-report/\n",
    );

    let playwright_cmd = PipelineTestCommand {
        program: "node".into(),
        args: vec![
            "node_modules/playwright/cli.js".into(),
            "test".into(),
            "--reporter=json".into(),
        ],
    };
    assert_eq!(
        adapters::detect_adapter_for_command(&playwright_cmd),
        Some(adapters::TestAdapterKind::Playwright)
    );
    let pw_criteria = vec![
        "[AC-UI] AC-UI opens delivery evidence with screenshot and trace — method=runtime_interaction"
            .to_owned(),
        "[AC-OTHER-UI] Unrelated UI criterion must not pass — method=runtime_interaction"
            .to_owned(),
    ];
    let (pw_code, pw_tail, pw_cap) =
        run_bounded_test_command_captured(&playwright_cmd, &web_root, Duration::from_mins(2))
            .await
            .expect("execute real playwright fixture");
    assert_eq!(pw_code, Some(0), "playwright fixture failed:\n{pw_tail}");

    let (_w_plan, w_sub, w_fp, w_runs) = seed_task_and_plan(
        &store,
        "repo-fix-web",
        "task-fix-web",
        "plan-fix-web",
        &web_root,
        &pw_criteria,
        Some(playwright_cmd.clone()),
        true,
    )
    .await;

    let pw_exec = Execution {
        fallback: None,
        recovery_revision: None,
        store: store.clone(),
        submission: w_sub,
        project_path: web_root.to_string_lossy().into_owned(),
        task_revision: 1,
        collaboration: None,
        run_id: w_runs[TEST_STEP_ID].clone(),
        plan_step: Some(TEST_STEP_ID.into()),
        lease: "lease".into(),
        cancel: tokio_util::sync::CancellationToken::new(),
        test_command: Some(playwright_cmd.clone()),
    };
    let pw_ev = pw_exec
        .sample_controlled_into_vault(&pw_tail, pw_code, &w_fp, false, Some(&pw_cap), vault.path())
        .await;
    assert_eq!(pw_ev["classification"], "passed", "pw_ev={pw_ev}");
    assert_eq!(pw_ev["adapter"], "playwright");
    pw_cap.cleanup();

    let pw_verdict =
        load_live_verdict_for_task(&store, vault.path(), "repo-fix-web", "task-fix-web")
            .await
            .unwrap()
            .unwrap();
    let ac_ui = pw_verdict
        .criteria
        .iter()
        .find(|c| c.criterion_id == "AC-UI")
        .unwrap();
    assert_eq!(
        ac_ui.status,
        VerdictStatus::Passed,
        "Expected AC-UI to pass; reasons={:?}",
        ac_ui.failure_reasons
    );
    let mut saw_report = false;
    let mut saw_screenshot = false;
    let mut saw_trace = false;
    for ev_sum in &ac_ui.evidence {
        for art_id in &ev_sum.artifact_ids {
            let art = store
                .get_controlled_artifact("repo-fix-web", art_id)
                .await
                .unwrap()
                .expect("controlled artifact stored in SQLite");
            adapters::verify_controlled_artifact_on_disk(vault.path(), &art)
                .expect("controlled artifact verified on disk");
            match art.kind.as_str() {
                "test_report" => saw_report = true,
                "screenshot" => {
                    assert_eq!(art.mime_type, "image/png");
                    saw_screenshot = true;
                }
                "trace" => {
                    assert_eq!(art.mime_type, "application/zip");
                    saw_trace = true;
                }
                _ => {}
            }
        }
    }
    assert!(
        saw_report,
        "expected ingested Playwright controlled test_report"
    );
    assert!(
        saw_screenshot,
        "expected ingested Playwright PNG screenshot"
    );
    assert!(saw_trace, "expected ingested Playwright ZIP trace");

    let ac_other_ui = pw_verdict
        .criteria
        .iter()
        .find(|c| c.criterion_id == "AC-OTHER-UI")
        .unwrap();
    assert_ne!(ac_other_ui.status, VerdictStatus::Passed);
    assert!(
        ac_other_ui
            .failure_reasons
            .iter()
            .any(|r| r.contains("unmapped_test_cases::"))
    );

    // ---- 3. Real playwright-unavailable.json fixture blocks adjudication as Unavailable ----
    let unavail_body =
        fs::read_to_string(&unavailable_json_path).expect("read playwright-unavailable.json");
    let unavail_parsed = adapters::parse_test_report(
        Some(&playwright_cmd),
        &unavail_body,
        Some(1),
        &web_root.to_string_lossy(),
        false,
    );
    assert_eq!(
        unavail_parsed.status,
        ParsedStatus::EnvironmentUnavailable,
        "Expected EnvironmentUnavailable for playwright-unavailable.json; parsed={unavail_parsed:?}"
    );

    let (_u_plan, u_sub, u_fp, u_runs) = seed_task_and_plan(
        &store,
        "repo-fix-unavail",
        "task-fix-unavail",
        "plan-fix-unavail",
        &web_root,
        &["[AC-UI] AC-UI opens delivery evidence — method=runtime_interaction".to_owned()],
        Some(playwright_cmd.clone()),
        true,
    )
    .await;
    let unavail_exec = Execution {
        fallback: None,
        recovery_revision: None,
        store: store.clone(),
        submission: u_sub,
        project_path: web_root.to_string_lossy().into_owned(),
        task_revision: 1,
        collaboration: None,
        run_id: u_runs[TEST_STEP_ID].clone(),
        plan_step: Some(TEST_STEP_ID.into()),
        lease: "lease".into(),
        cancel: tokio_util::sync::CancellationToken::new(),
        test_command: Some(playwright_cmd),
    };
    let unavail_ev = unavail_exec
        .sample_controlled_into_vault(&unavail_body, Some(1), &u_fp, false, None, vault.path())
        .await;
    assert_eq!(unavail_ev["classification"], "environment");

    let unavail_verdict =
        load_live_verdict_for_task(&store, vault.path(), "repo-fix-unavail", "task-fix-unavail")
            .await
            .unwrap()
            .unwrap();
    assert_eq!(
        unavail_verdict.criteria[0].status,
        VerdictStatus::Unavailable
    );
    assert_eq!(unavail_verdict.overall_status, VerdictStatus::Unavailable);
    assert!(!unavail_verdict.can_auto_archive);
    assert!(!unavail_verdict.can_writeback_docs);
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_rework_b1_auto_archive_requires_exact_original_digest_coverage_and_revisions() {
    let (_tmp, repo_root) = init_git_checkout("p3-rework-b1");
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let now = Utc::now().timestamp_millis();

    // 1. Original task freezes [AC-01] with statement A (code_review).
    let orig_criteria = vec!["[AC-01] Validate payment totals — method=code_review".to_owned()];
    let (_orig_plan, _orig_sub, _orig_fp, _orig_runs) = seed_task_and_plan(
        &store,
        "repo-b1",
        "task-orig",
        "plan-orig",
        &repo_root,
        &orig_criteria,
        None,
        true,
    )
    .await;

    // 2. Replacement task uses the SAME ID [AC-01] but DIFFERENT meaning/digest -> MUST REJECT!
    let different_criteria = vec!["[AC-01] Rename footer copy — method=code_review".to_owned()];
    let (_repl_plan, _repl_sub, repl_fp, repl_runs) = seed_task_and_plan(
        &store,
        "repo-b1",
        "task-repl-diff",
        "plan-repl-diff",
        &repo_root,
        &different_criteria,
        None,
        true,
    )
    .await;
    let diff_rules = parse_acceptance_criteria_rules(&different_criteria);
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_b1_diff".into(),
            repo_key: "repo-b1".into(),
            task_id: "task-repl-diff".into(),
            task_revision: 1,
            plan_id: Some("plan-repl-diff".into()),
            plan_version: Some(1),
            step_id: Some("review".into()),
            run_id: repl_runs.get("review").cloned(),
            criterion_id: Some("AC-01".into()),
            criterion_digest: Some(diff_rules[0].definition_digest.clone()),
            evidence_type: "code_review".into(),
            source_kind: "native_cli_tool".into(),
            adapter: None,
            status: "passed".into(),
            origin_role: "reviewer".into(),
            build_id: Some(repl_fp.fingerprint.clone()),
            head_commit: repl_fp.head_commit.clone(),
            fingerprint: Some(repl_fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("diff")),
            case_ids_json: "[]".into(),
            artifact_ids_json: "[]".into(),
            summary: "reviewed footer".into(),
            detail_json: "{}".into(),
            created_at_ms: now,
        })
        .await
        .unwrap();

    let eval_diff = evaluate_task_archive_core(
        &store,
        vault.path(),
        "repo-b1",
        "task-orig",
        Some("task-repl-diff"),
    )
    .await
    .unwrap();
    assert!(
        !eval_diff.eligible,
        "Same AC-01 ID with different meaning/digest must NOT pass auto-archive"
    );
    assert!(
        eval_diff
            .blocking_reasons
            .iter()
            .any(|r| r.contains("replacement_incomplete::"))
    );

    // 3. Original task with EMPTY criteria set -> MUST NOT pass auto-archive!
    let (_empty_plan, _empty_sub, _empty_fp, _empty_runs) = seed_task_and_plan(
        &store,
        "repo-b1",
        "task-empty-orig",
        "plan-empty-orig",
        &repo_root,
        &[],
        None,
        false,
    )
    .await;
    let eval_empty = evaluate_task_archive_core(
        &store,
        vault.path(),
        "repo-b1",
        "task-empty-orig",
        Some("task-repl-diff"),
    )
    .await
    .unwrap();
    assert!(
        !eval_empty.eligible,
        "Empty original criteria set must NEVER pass auto-archive"
    );
    assert!(
        eval_empty
            .blocking_reasons
            .iter()
            .any(|r| r.contains("missing_original_criteria::"))
    );

    // 4. Exact matching replacement task with matching (AC-01, definition_digest) & revision -> PASSES!
    let (_ok_plan, _ok_sub, ok_fp, ok_runs) = seed_task_and_plan(
        &store,
        "repo-b1",
        "task-repl-exact",
        "plan-repl-exact",
        &repo_root,
        &orig_criteria,
        None,
        true,
    )
    .await;
    let exact_rules = parse_acceptance_criteria_rules(&orig_criteria);
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_b1_exact".into(),
            repo_key: "repo-b1".into(),
            task_id: "task-repl-exact".into(),
            task_revision: 1,
            plan_id: Some("plan-repl-exact".into()),
            plan_version: Some(1),
            step_id: Some("review".into()),
            run_id: ok_runs.get("review").cloned(),
            criterion_id: Some("AC-01".into()),
            criterion_digest: Some(exact_rules[0].definition_digest.clone()),
            evidence_type: "code_review".into(),
            source_kind: "native_cli_tool".into(),
            adapter: None,
            status: "passed".into(),
            origin_role: "reviewer".into(),
            build_id: Some(ok_fp.fingerprint.clone()),
            head_commit: ok_fp.head_commit.clone(),
            fingerprint: Some(ok_fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("exact")),
            case_ids_json: "[]".into(),
            artifact_ids_json: "[]".into(),
            summary: "reviewed payment totals".into(),
            detail_json: "{}".into(),
            created_at_ms: now + 1,
        })
        .await
        .unwrap();
    let eval_exact = evaluate_task_archive_core(
        &store,
        vault.path(),
        "repo-b1",
        "task-orig",
        Some("task-repl-exact"),
    )
    .await
    .unwrap();
    assert!(
        eval_exact.eligible,
        "Expected exact digest coverage to pass: {:?}",
        eval_exact.blocking_reasons
    );

    // 5. Mutating replacement task revision to 2 invalidates archive eligibility!
    store
        .upsert_workspace_record(&UpsertWorkspaceRecord {
            id: None,
            workspace_id: Some("personal".into()),
            entity_type: "agent_task".into(),
            scope_key: "repo-b1".into(),
            record_key: "task-repl-exact".into(),
            visibility: Some("personal".into()),
            status: Some("open".into()),
            owner_id: None,
            payload_json: json!({
                "title": "Task task-repl-exact",
                "goal": "Deliver verified feature",
                "acceptanceCriteria": orig_criteria.join("\n"),
                "deviceWorktreePath": repo_root.to_string_lossy(),
                "revision": 2,
                "stage": "develop"
            })
            .to_string(),
            external_ref_json: None,
        })
        .await
        .unwrap();
    let eval_stale_rev = evaluate_task_archive_core(
        &store,
        vault.path(),
        "repo-b1",
        "task-orig",
        Some("task-repl-exact"),
    )
    .await
    .unwrap();
    assert!(!eval_stale_rev.eligible);
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_rework_b2_milestone_revokes_when_required_p3_evidence_lost_after_integration() {
    use super::milestones::{AuthorizeMilestoneRequest, authorize_milestone_core};
    use snapshot_store::milestones::{
        MilestoneAcceptanceCriterion, MilestoneTaskInput, SaveMilestoneDraftInput,
        SaveMilestoneIntegrationInput,
    };

    let (_tmp, repo_root) = init_git_checkout("p3-rework-b2");
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let head_oid = compute_workspace_fingerprint(&repo_root.to_string_lossy())
        .await
        .head_commit
        .expect("head commit");

    // 1. Create and authorize milestone first so its authorized_revision == 1.
    let draft = store
        .save_milestone_draft(&SaveMilestoneDraftInput {
            id: None,
            repo_key: "repo-b2".into(),
            repository_id: None,
            parent_topic: format!("topic-{}", Uuid::new_v4()),
            version_label: "V1.0".into(),
            title: "P3 Milestone Revocation".into(),
            user_outcome: "Verified milestone".into(),
            scope: "README.md".into(),
            exclusions: String::new(),
            predecessor_milestone_id: None,
            key_risks: String::new(),
            delivery_criteria: "All criteria verified".into(),
            base_commit: Some(head_oid.clone()),
            commit_policy: "no_commit".into(),
            requires_human_experience: false,
            expected_graph_revision: Some(0),
            tasks: vec![MilestoneTaskInput {
                task_key: "T1".into(),
                title: "UI task".into(),
                goal: "Deliver verified feature".into(),
                scope: "README.md".into(),
                exclusions: String::new(),
                acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                    id: "AC-01".into(),
                    text: "Runtime UI check — method=runtime_interaction".into(),
                }],
                required: true,
                order_index: 1,
            }],
            dependencies: vec![],
        })
        .await
        .unwrap();
    let ms_id = draft.milestone.id.clone();
    let auth = authorize_milestone_core(
        &store,
        &repo_root,
        "repo-b2",
        AuthorizeMilestoneRequest {
            repo_key: "repo-b2".into(),
            milestone_id: ms_id.clone(),
            expected_graph_revision: 1,
            authorized_turn_id: None,
            level: "L2".into(),
            policy_revision: 0,
            budget: 2,
            collaboration_json: Some(
                json!({
                    "developer": { "engine": "claude_code", "model": null },
                    "reviewer": { "engine": "codex", "model": null }
                })
                .to_string(),
            ),
            base_commit: Some(head_oid.clone()),
            commit_policy: Some("no_commit".into()),
            cross_engine_recovery: false,
            online_dependencies: false,
            task_keys: None,
        },
    )
    .await
    .expect("authorize milestone");
    let ms_task_id = auth.graph.tasks[0]
        .task_id
        .clone()
        .expect("authorized milestone task id");
    let ms_proposal_id = auth.graph.tasks[0]
        .proposal_id
        .clone()
        .expect("authorized milestone proposal id");

    // Claim & bind the real authorized milestone lead request (without bypassing lead_changed).
    let wt_str = repo_root.to_string_lossy().into_owned();
    let claimed = store
        .claim_lead("repo-b2", &ms_proposal_id, "worker-b2", false)
        .await
        .expect("claim milestone lead");
    let bound = store
        .bind_lead("repo-b2", &claimed, &wt_str, "wt-id-1")
        .await
        .expect("bind milestone lead");
    let lead_run_id = claimed.run.expect("claimed lead run id");
    let proof_json: serde_json::Value =
        serde_json::from_str(&claimed.proof).expect("lead proof json");
    assert_eq!(proof_json["root"].as_str(), Some(wt_str.as_str()));

    // 2. Seed P3 plan & passing runtime_interaction evidence using exact bound acceptanceCriteria.
    let ms_criteria: Vec<String> = bound["acceptanceCriteria"]
        .as_str()
        .expect("bound acceptanceCriteria")
        .lines()
        .map(str::to_owned)
        .collect();
    let (_plan, _sub, fp, run_ids) = seed_task_and_plan_with_lead(
        &store,
        "repo-b2",
        &ms_task_id,
        "plan-ms-b2",
        &repo_root,
        &ms_criteria,
        None,
        true,
        Some((&lead_run_id, &bound)),
    )
    .await;
    let rules = parse_acceptance_criteria_rules(&ms_criteria);

    let shot_file = repo_root.join("ms-shot.png");
    fs::write(&shot_file, adapters::minimal_valid_png_bytes()).unwrap();
    let stored_shot = adapters::ingest_controlled_artifact(
        &store,
        vault.path(),
        "repo-b2",
        Some("plan-ms-b2"),
        Some(1),
        Some(&ms_task_id),
        "screenshot",
        &shot_file,
        std::slice::from_ref(&repo_root),
    )
    .await
    .unwrap();
    let _ = fs::remove_file(&shot_file);

    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_ms_b2_ui".into(),
            repo_key: "repo-b2".into(),
            task_id: ms_task_id.clone(),
            task_revision: 1,
            plan_id: Some("plan-ms-b2".into()),
            plan_version: Some(1),
            step_id: Some("review".into()),
            run_id: run_ids.get("review").cloned(),
            criterion_id: Some("AC-01".into()),
            criterion_digest: Some(rules[0].definition_digest.clone()),
            evidence_type: "runtime_interaction".into(),
            source_kind: "native_browser_runner".into(),
            adapter: Some("playwright".into()),
            status: "passed".into(),
            origin_role: "test_runner".into(),
            build_id: Some(fp.fingerprint.clone()),
            head_commit: fp.head_commit.clone(),
            fingerprint: Some(fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("pw-ms")),
            case_ids_json: r#"["AC-01 renders view"]"#.into(),
            artifact_ids_json: serde_json::to_string(std::slice::from_ref(&stored_shot.id))
                .unwrap(),
            summary: "Playwright passed".into(),
            detail_json: "{}".into(),
            created_at_ms: Utc::now().timestamp_millis(),
        })
        .await
        .unwrap();

    store
        .bind_milestone_task_execution(
            "repo-b2",
            &ms_id,
            "T1",
            &ms_task_id,
            1,
            None,
            Some("plan-ms-b2"),
            Some(1),
            None,
        )
        .await
        .unwrap();
    let artifact = super::milestones::capture_and_record_milestone_artifact_core(
        &store,
        "repo-b2",
        &ms_id,
        "T1",
        &repo_root,
        Some(&head_oid),
        None,
    )
    .await
    .unwrap();
    store
        .save_milestone_integration(&SaveMilestoneIntegrationInput {
            id: "integ-b2".into(),
            repo_key: "repo-b2".into(),
            milestone_id: ms_id.clone(),
            milestone_revision: 1,
            candidate_digest: "cand-b2".into(),
            build_id: "build-b2".into(),
            base_commit: head_oid.clone(),
            synthetic_commit_oid: Some(head_oid),
            worktree_path: Some(repo_root.to_string_lossy().into_owned()),
            worktree_identity: Some(fp.fingerprint.clone()),
            included_artifact_ids: vec![artifact.id],
            dedup_order: vec!["T1".into()],
            conflict_paths: vec![],
            test_status: "passed".into(),
            test_exit_code: Some(0),
            test_summary: Some("ok".into()),
            status: "passed".into(),
            failure_reason: None,
        })
        .await
        .unwrap();

    // While controlled screenshot exists on disk, live milestone verification succeeds.
    assert!(
        super::milestones::verify_milestone_live_state_in_vault(
            &store,
            vault.path(),
            "repo-b2",
            &ms_id,
        )
        .await
        .is_ok()
    );

    // Delete required controlled artifact AFTER integration -> milestone MUST cascade & revoke!
    fs::remove_file(vault.path().join(&stored_shot.relative_path)).unwrap();
    let err = super::milestones::verify_milestone_live_state_in_vault(
        &store,
        vault.path(),
        "repo-b2",
        &ms_id,
    )
    .await
    .expect_err("expected milestone revocation when required P3 artifact is lost");
    assert!(err.contains("p3_evidence_lost::"), "unexpected err: {err}");

    let revoked = store
        .get_milestone_graph("repo-b2", &ms_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(revoked.tasks[0].state, "invalidated");
    assert_ne!(
        revoked
            .latest_integration
            .as_ref()
            .map(|i| i.status.as_str()),
        Some("passed")
    );
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_rework_b3_interactive_store_end_to_end_verdict_and_freeze_errors() {
    use crate::commands::agent_orchestrator_mcp::{
        McpInner, OrchestratorContext, freeze_plan_acceptance_criteria, handle_tool_task_verdict,
        record_interactive_step_evidence,
    };

    let (_tmp, repo_root) = init_git_checkout("p3-rework-b3");
    let wt_str = repo_root.to_string_lossy().into_owned();
    let fp = compute_workspace_fingerprint(&wt_str).await;
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

    // Seed a persistent task at revision 3 (NOT 1!) to verify real task_revision propagation.
    let ac_lines = vec![
        "[AC-01] Code review confirms safe error handling — method=code_review".to_owned(),
        "[AC-02] Cargo test confirms core math — method=automated_test".to_owned(),
    ];
    store
        .upsert_workspace_record(&UpsertWorkspaceRecord {
            id: None,
            workspace_id: Some("personal".into()),
            entity_type: "agent_task".into(),
            scope_key: "repo-b3".into(),
            record_key: "task-b3".into(),
            visibility: Some("personal".into()),
            status: Some("open".into()),
            owner_id: None,
            payload_json: json!({
                "title": "Interactive Delivery Task",
                "goal": "Implement and verify core math",
                "acceptanceCriteria": ac_lines.join("\n"),
                "deviceWorktreePath": wt_str,
                "revision": 3,
                "stage": "develop"
            })
            .to_string(),
            external_ref_json: None,
        })
        .await
        .unwrap();

    let now = Utc::now().to_rfc3339();
    let steps = vec![
        OrchestratorPlanStep {
            id: "write".into(),
            title: "Implement".into(),
            assignee_role_id: "role_dev".into(),
            assignee_label: "Dev".into(),
            assignee_tool: Some(crate::commands::agent_tools::AgentNativeToolKind::ClaudeCode),
            assignee_model: None,
            mode: StepExecutionMode::Write,
            depends_on: vec![],
            goal: "Implement feature".into(),
            state: "completed".into(),
            attempt: 1,
            consecutive_failures: 0,
            artifact_id: Some("art_b3_write".into()),
            bound_diff_fingerprint: Some(fp.fingerprint.clone()),
            specialist_verdict: None,
            stale: false,
            contract_violation: false,
            cross_engine: false,
        },
        OrchestratorPlanStep {
            id: "review".into(),
            title: "Independent Review".into(),
            assignee_role_id: "role_rev".into(),
            assignee_label: "Reviewer".into(),
            assignee_tool: Some(crate::commands::agent_tools::AgentNativeToolKind::Codex),
            assignee_model: None,
            mode: StepExecutionMode::ReadOnly,
            depends_on: vec!["write".into()],
            goal: "Review code".into(),
            state: "completed".into(),
            attempt: 1,
            consecutive_failures: 0,
            artifact_id: Some("art_b3_review".into()),
            bound_diff_fingerprint: Some(fp.fingerprint.clone()),
            specialist_verdict: Some("APPROVE".into()),
            stale: false,
            contract_violation: false,
            cross_engine: true,
        },
        OrchestratorPlanStep {
            id: "verify".into(),
            title: "Run Tests".into(),
            assignee_role_id: "role_qa".into(),
            assignee_label: "Verifier".into(),
            assignee_tool: Some(crate::commands::agent_tools::AgentNativeToolKind::Codex),
            assignee_model: None,
            mode: StepExecutionMode::Verify,
            depends_on: vec!["write".into()],
            goal: "Run Cargo tests".into(),
            state: "completed".into(),
            attempt: 1,
            consecutive_failures: 0,
            artifact_id: Some("art_b3_verify".into()),
            bound_diff_fingerprint: Some(fp.fingerprint.clone()),
            specialist_verdict: Some("PASS".into()),
            stale: false,
            contract_violation: false,
            cross_engine: true,
        },
    ];
    let snapshot = build_plan_snapshot("repo-b3", &wt_str, &ac_lines, &[], &steps);
    let plan = OrchestratorPlan {
        id: "plan-b3".into(),
        background: false,
        task_id: Some("task-b3".into()),
        lead_run_id: None,
        preflight_issues: vec![],
        repo_key: "repo-b3".into(),
        worktree_path: wt_str.clone(),
        version: 1,
        approved: true,
        approved_version: Some(1),
        approved_by_human: true,
        approved_snapshot: Some(snapshot),
        title: "Interactive Plan".into(),
        user_request: "Implement and verify core math".into(),
        acceptance_criteria: ac_lines.clone(),
        constraints: vec![],
        autonomy_level: AutonomyLevel::L2,
        head_commit_at_approval: fp.head_commit.clone(),
        diff_fingerprint_at_approval: Some(fp.fingerprint.clone()),
        last_write_tool: Some(crate::commands::agent_tools::AgentNativeToolKind::ClaudeCode),
        last_write_fingerprint: Some(fp.fingerprint.clone()),
        workspace_writer_role_ids: vec!["role_dev".into()],
        active_context_id: None,
        total_dispatches: 3,
        status: "in_progress".into(),
        steps,
        created_at: now.clone(),
        updated_at: now,
    };

    // 1. Freeze criteria on approval -> persisted with real task_revision = 3!
    let frozen_rules = freeze_plan_acceptance_criteria(&store, &plan)
        .await
        .expect("freeze rules");
    assert_eq!(frozen_rules.len(), 2);
    let persisted_rules = store
        .list_acceptance_criteria_for_plan("repo-b3", "plan-b3", 1)
        .await
        .unwrap();
    assert_eq!(persisted_rules.len(), 2);
    assert!(persisted_rules.iter().all(|r| r.task_revision == 3));

    // 2. Downgrading AC-02 to code_review on plan v2 MUST fail freeze (never swallowed)!
    let mut downgraded_plan = plan.clone();
    downgraded_plan.version = 2;
    downgraded_plan.acceptance_criteria = vec![
        "[AC-01] Code review confirms safe error handling — method=code_review".to_owned(),
        "[AC-02] Cargo test confirms core math — method=code_review".to_owned(),
    ];
    assert!(
        freeze_plan_acceptance_criteria(&store, &downgraded_plan)
            .await
            .is_err(),
        "Downgrading a frozen criterion must fail freeze_plan_acceptance_criteria"
    );

    // Prepare interactive McpInner with persistent store + OrchestratorContext.
    let state = McpInner::default();
    *state.store.write().await = Some(store.clone());
    state
        .plans
        .write()
        .await
        .insert(plan.id.clone(), plan.clone());
    let ctx = OrchestratorContext {
        context_id: "ctx-b3".into(),
        worktree_path: wt_str.clone(),
        background_worktree_identity: None,
        background_test_command: None,
        lead_tool: crate::commands::agent_tools::AgentNativeToolKind::Codex,
        config: serde_json::from_value(json!({
            "repoKey": "repo-b3",
            "taskId": "task-b3",
            "leadSessionId": "lead-b3",
            "leadRoleId": "lead",
            "leadLabel": "Lead",
            "autonomyLevel": "L2"
        }))
        .unwrap(),
        attached_database_source_id: None,
        allow_dynamic_db_tools: false,
        allow_full_schema_db_mcp: false,
        selected_db_table_keys: vec![],
        cancel_token: tokio_util::sync::CancellationToken::new(),
    };
    let verdict_args = json!({
        "planId": "plan-b3",
        "verdict": "accepted",
        "summary": "All criteria verified",
        "verifiedCriteria": [
            { "criterion": ac_lines[0], "passed": true, "evidence": "Independent review verified AC-01" },
            { "criterion": ac_lines[1], "passed": true, "evidence": "Cargo unit test verified AC-02" }
        ]
    });

    // 3. Negative: arbitrary command_execution in Verify mode MUST NOT mint passing test evidence!
    let arbitrary_cmd = [NativeToolOutcome {
        event_id: Some("cmd_echo".into()),
        category: "command_execution".into(),
        phase: "completed",
        exit_code: Some(0),
        label: Some("echo ok".into()),
        detail_digest: Some(sha256_hex("echo ok")),
    }];
    let issued_fake_test = record_interactive_step_evidence(
        &store,
        &state,
        &plan,
        1,
        Some("verify"),
        "del_verify_fake",
        "art_b3_verify",
        StepExecutionMode::Verify,
        "role_qa",
        &wt_str,
        "Ran echo ok and saw no issues.\nVERDICT: PASS",
        Some("PASS"),
        &arbitrary_cmd,
        &fp,
    )
    .await
    .unwrap();
    assert!(issued_fake_test.is_empty());

    let res_missing = handle_tool_task_verdict(&state, &ctx, verdict_args.clone())
        .await
        .unwrap();
    assert_eq!(res_missing["accepted"], false);

    // 4. Positive: real independent ReadOnly review + real Cargo test output in Verify -> ACCEPTED!
    let read_outcome = [NativeToolOutcome {
        event_id: Some("read_src".into()),
        category: "file_read".into(),
        phase: "completed",
        exit_code: Some(0),
        label: Some("read_file".into()),
        detail_digest: Some(sha256_hex("src/lib.rs")),
    }];
    let issued_review = record_interactive_step_evidence(
        &store,
        &state,
        &plan,
        1,
        Some("review"),
        "del_review_1",
        "art_b3_review",
        StepExecutionMode::ReadOnly,
        "role_rev",
        &wt_str,
        "EVIDENCE AC-01: Audited src/lib.rs error handling and confirmed Result propagation.\nVERDICT: APPROVE",
        Some("APPROVE"),
        &read_outcome,
        &fp,
    )
    .await
    .unwrap();
    assert_eq!(issued_review.len(), 1);

    let cargo_output = "running 1 test\ntest tests::ac_02_core_math ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\nVERDICT: PASS";
    let issued_verify = record_interactive_step_evidence(
        &store,
        &state,
        &plan,
        1,
        Some("verify"),
        "del_verify_1",
        "art_b3_verify",
        StepExecutionMode::Verify,
        "role_qa",
        &wt_str,
        cargo_output,
        Some("PASS"),
        &arbitrary_cmd,
        &fp,
    )
    .await
    .unwrap();
    assert_eq!(issued_verify.len(), 1);

    let res_ok = handle_tool_task_verdict(&state, &ctx, verdict_args.clone())
        .await
        .unwrap();
    assert_eq!(
        res_ok["accepted"], true,
        "Expected interactive positive path to pass verdict: {res_ok}"
    );
    assert_eq!(res_ok["objectiveChecksPassed"], true);

    // 5. Negative: superseded interactive attempt (newer step artifact_id without fresh evidence) -> REJECTED!
    {
        let mut guard = state.plans.write().await;
        let active = guard.get_mut("plan-b3").unwrap();
        active.status = "in_progress".into();
        active.steps[1].artifact_id = Some("art_b3_review_attempt_2".into());
    }
    let res_superseded = handle_tool_task_verdict(&state, &ctx, verdict_args.clone())
        .await
        .unwrap();
    assert_eq!(res_superseded["accepted"], false);

    // 6. Negative: worktree mutation after verification -> REJECTED!
    {
        let mut guard = state.plans.write().await;
        guard.get_mut("plan-b3").unwrap().steps[1].artifact_id = Some("art_b3_review".into());
    }
    fs::write(
        repo_root.join("README.md"),
        "# Mutated after interactive check\n",
    )
    .unwrap();
    let res_mutated = handle_tool_task_verdict(&state, &ctx, verdict_args)
        .await
        .unwrap();
    assert_eq!(res_mutated["accepted"], false);
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_rework_r3_feedback_binding_and_human_deadlock_regressions() {
    use super::feedback::{
        FeedbackBindingExpectations, canonical_task_build_id,
        record_product_feedback_with_expectations,
    };

    let (_tmp, repo_root) = init_git_checkout("p3-r3-fb");
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let now = Utc::now().timestamp_millis();

    let ac_lines = vec![
        "[AC-01] Audit parser safety — method=code_review".to_owned(),
        "[AC-02] Run unit tests — method=automated_test".to_owned(),
        "[AC-03] Confirm animation feel — method=human_experience".to_owned(),
    ];
    let (_plan, _sub, fp, run_ids) = seed_task_and_plan(
        &store,
        "repo-r3-fb",
        "task-r3-fb",
        "plan-r3-fb",
        &repo_root,
        &ac_lines,
        Some(PipelineTestCommand {
            program: "cargo".into(),
            args: vec!["test".into(), "--offline".into()],
        }),
        true,
    )
    .await;
    let rules = parse_acceptance_criteria_rules(&ac_lines);
    let good_build_id = canonical_task_build_id("plan-r3-fb", 1, &fp.fingerprint);

    // 1. Wrong milestone_id MUST NEVER fall back to standalone task!
    let err_wrong_ms = record_product_feedback_core(
        &store,
        &repo_root,
        "repo-r3-fb",
        "task-r3-fb",
        Some("ms-does-not-exist"),
        &good_build_id,
        &fp.fingerprint,
        fp.head_commit.as_deref(),
        &[ProductFeedbackAspectInput {
            criterion_id: Some("AC-03".into()),
            criterion_digest: Some(rules[2].definition_digest.clone()),
            aspect: "feel".into(),
            verdict: "accepted".into(),
            note: "Should never fall back to task".into(),
            preserve_behavior: false,
            create_defect_todo: false,
            scope_path: None,
        }],
    )
    .await
    .expect_err("wrong milestone_id must fail");
    assert!(
        err_wrong_ms.contains("milestone_not_found::"),
        "unexpected err: {err_wrong_ms}"
    );

    // 2. Strict explicit plan binding checks (plan_id, plan_version, task_revision, head, build_id, criterion_id, digest).
    let valid_item = vec![ProductFeedbackAspectInput {
        criterion_id: Some("AC-03".into()),
        criterion_digest: Some(rules[2].definition_digest.clone()),
        aspect: "feel".into(),
        verdict: "accepted".into(),
        note: "Smooth feel".into(),
        preserve_behavior: false,
        create_defect_todo: false,
        scope_path: None,
    }];
    let missing_exp = FeedbackBindingExpectations {
        expected_task_revision: None,
        expected_plan_id: None,
        expected_plan_version: None,
        require_explicit_plan_binding: true,
    };
    assert!(
        record_product_feedback_with_expectations(
            &store,
            &repo_root,
            "repo-r3-fb",
            "task-r3-fb",
            None,
            &good_build_id,
            &fp.fingerprint,
            fp.head_commit.as_deref(),
            &valid_item,
            &missing_exp,
        )
        .await
        .expect_err("missing explicit plan binding must fail")
        .contains("missing_plan_binding::")
    );

    let wrong_plan_exp = FeedbackBindingExpectations {
        expected_task_revision: Some(1),
        expected_plan_id: Some("plan-other"),
        expected_plan_version: Some(1),
        require_explicit_plan_binding: true,
    };
    assert!(
        record_product_feedback_with_expectations(
            &store,
            &repo_root,
            "repo-r3-fb",
            "task-r3-fb",
            None,
            &good_build_id,
            &fp.fingerprint,
            fp.head_commit.as_deref(),
            &valid_item,
            &wrong_plan_exp,
        )
        .await
        .expect_err("wrong plan_id must fail")
        .contains("stale_plan_binding::")
    );

    let exact_exp = FeedbackBindingExpectations {
        expected_task_revision: Some(1),
        expected_plan_id: Some("plan-r3-fb"),
        expected_plan_version: Some(1),
        require_explicit_plan_binding: true,
    };
    assert!(
        record_product_feedback_with_expectations(
            &store,
            &repo_root,
            "repo-r3-fb",
            "task-r3-fb",
            None,
            "arbitrary-fake-build-id",
            &fp.fingerprint,
            fp.head_commit.as_deref(),
            &valid_item,
            &exact_exp,
        )
        .await
        .expect_err("non-canonical build_id must fail")
        .contains("invalid_build_id::")
    );
    assert!(
        record_product_feedback_with_expectations(
            &store,
            &repo_root,
            "repo-r3-fb",
            "task-r3-fb",
            None,
            &good_build_id,
            &fp.fingerprint,
            Some("0000000000000000000000000000000000000000"),
            &valid_item,
            &exact_exp,
        )
        .await
        .expect_err("mismatched head_commit must fail")
        .contains("head_commit_mismatch::")
    );
    assert!(
        record_product_feedback_with_expectations(
            &store,
            &repo_root,
            "repo-r3-fb",
            "task-r3-fb",
            None,
            &good_build_id,
            &fp.fingerprint,
            fp.head_commit.as_deref(),
            &[ProductFeedbackAspectInput {
                criterion_id: Some("AC-99".into()),
                criterion_digest: None,
                aspect: "ghost".into(),
                verdict: "accepted".into(),
                note: "Unknown criterion".into(),
                preserve_behavior: false,
                create_defect_todo: false,
                scope_path: None,
            }],
            &exact_exp,
        )
        .await
        .expect_err("unknown criterion_id must fail")
        .contains("unknown_criterion_id::")
    );
    assert!(
        record_product_feedback_with_expectations(
            &store,
            &repo_root,
            "repo-r3-fb",
            "task-r3-fb",
            None,
            &good_build_id,
            &fp.fingerprint,
            fp.head_commit.as_deref(),
            &[ProductFeedbackAspectInput {
                criterion_id: Some("AC-03".into()),
                criterion_digest: Some("stale-digest".into()),
                aspect: "feel".into(),
                verdict: "accepted".into(),
                note: "Wrong digest".into(),
                preserve_behavior: false,
                create_defect_todo: false,
                scope_path: None,
            }],
            &exact_exp,
        )
        .await
        .expect_err("mismatched criterion_digest must fail")
        .contains("criterion_digest_mismatch::")
    );

    // 3. Anti-deadlock: review with engineering criteria + pure human_experience criterion MUST NOT
    //    deadlock engineering review waiting for human experience first!
    let exec_ctx = Execution {
        fallback: None,
        recovery_revision: None,
        store: store.clone(),
        submission: store
            .latest_pipeline_plan_for_task("repo-r3-fb", "task-r3-fb")
            .await
            .unwrap()
            .unwrap(),
        project_path: repo_root.to_string_lossy().into_owned(),
        task_revision: 1,
        collaboration: None,
        run_id: run_ids["review"].clone(),
        plan_step: Some("review".into()),
        lease: "lease".into(),
        cancel: tokio_util::sync::CancellationToken::new(),
        test_command: None,
    };
    // Seed passing automated test evidence for AC-02 first.
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_r3_test".into(),
            repo_key: "repo-r3-fb".into(),
            task_id: "task-r3-fb".into(),
            task_revision: 1,
            plan_id: Some("plan-r3-fb".into()),
            plan_version: Some(1),
            step_id: Some(TEST_STEP_ID.into()),
            run_id: run_ids.get(TEST_STEP_ID).cloned(),
            criterion_id: Some("AC-02".into()),
            criterion_digest: Some(rules[1].definition_digest.clone()),
            evidence_type: "automated_test".into(),
            source_kind: "native_test_runner".into(),
            adapter: Some("cargo_test".into()),
            status: "passed".into(),
            origin_role: "test_runner".into(),
            build_id: Some(fp.fingerprint.clone()),
            head_commit: fp.head_commit.clone(),
            fingerprint: Some(fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("r3-test")),
            case_ids_json: r#"["ac_02_parser"]"#.into(),
            artifact_ids_json: "[]".into(),
            summary: "cargo passed".into(),
            detail_json: "{}".into(),
            created_at_ms: now,
        })
        .await
        .unwrap();

    let read_tool = [NativeToolOutcome {
        event_id: Some("ev_read_r3".into()),
        category: "file_read".into(),
        phase: "completed",
        exit_code: Some(0),
        label: Some("read_file".into()),
        detail_digest: Some(sha256_hex("src/parser.rs")),
    }];

    // If reviewer falsely claims EVIDENCE AC-03 without human feedback -> MUST BLOCK!
    let (_eval_fake_human, blocked_fake_human) = exec_ctx
        .evaluation_with_context(
            StepExecutionMode::ReadOnly,
            "EVIDENCE AC-01: Audited parser safety thoroughly.\nEVIDENCE AC-02: Unit tests passed cleanly.\nEVIDENCE AC-03: Feels smooth to me.\nVERDICT: APPROVE",
            true,
            &read_tool,
            Some(0),
            &fp,
            None,
            "reviewer",
            Some("review"),
        )
        .await;
    assert!(
        blocked_fake_human,
        "Reviewer falsely claiming human_experience must still be blocked"
    );

    // Legitimate review covers AC-01 & AC-02 while leaving pure human_experience AC-03 awaiting user!
    let (eval_legit, blocked_legit) = exec_ctx
        .evaluation_with_context(
            StepExecutionMode::ReadOnly,
            "EVIDENCE AC-01: Audited parser safety thoroughly.\nEVIDENCE AC-02: Unit tests passed cleanly.\nVERDICT: APPROVE",
            true,
            &read_tool,
            Some(0),
            &fp,
            None,
            "reviewer",
            Some("review"),
        )
        .await;
    assert!(
        !blocked_legit,
        "Engineering review must NOT deadlock waiting for human_experience: {eval_legit}"
    );
    assert_eq!(eval_legit["classification"], "reviewed");
    assert_eq!(eval_legit["awaitingHumanIds"], json!(["AC-03"]));

    // Live verdict shows engineering passed, awaiting human_experience (overall NotRun, not Passed!).
    let waiting_verdict =
        load_live_verdict_for_task(&store, vault.path(), "repo-r3-fb", "task-r3-fb")
            .await
            .unwrap()
            .unwrap();
    assert_eq!(waiting_verdict.overall_status, VerdictStatus::NotRun);
    assert!(!waiting_verdict.can_auto_archive);

    // Now user submits exact build-bound feedback for AC-03 -> overall becomes Passed!
    let fb_outcomes = record_product_feedback_with_expectations(
        &store,
        &repo_root,
        "repo-r3-fb",
        "task-r3-fb",
        None,
        &good_build_id,
        &fp.fingerprint,
        fp.head_commit.as_deref(),
        &valid_item,
        &exact_exp,
    )
    .await
    .expect("exact build-bound feedback should succeed");
    assert_eq!(fb_outcomes.len(), 1);

    let final_verdict =
        load_live_verdict_for_task(&store, vault.path(), "repo-r3-fb", "task-r3-fb")
            .await
            .unwrap()
            .unwrap();
    assert_eq!(final_verdict.overall_status, VerdictStatus::Passed);
    assert!(final_verdict.can_auto_archive);
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_rework_r3_no_clobber_export_idempotent_reports_retest_and_artifact_preview() {
    use super::adjudication::{inspect_controlled_artifact_core, retest_criterion_core};
    use super::reports::generate_delivery_report_idempotent_core;

    let (_tmp, repo_root) = init_git_checkout("p3-r3-rep");
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

    let ac_lines = vec![
        "[AC-01] Review safety check — method=code_review".to_owned(),
        "[AC-02] Human feel check — method=human_experience".to_owned(),
    ];
    let (_plan, _sub, fp, run_ids) = seed_task_and_plan(
        &store,
        "repo-r3-rep",
        "task-r3-rep",
        "plan-r3-rep",
        &repo_root,
        &ac_lines,
        None,
        true,
    )
    .await;

    // 1. Auto idempotent report generation: unchanged state reuses revision 1, state change creates rev 2.
    let first_auto_rep = generate_delivery_report_idempotent_core(
        &store,
        vault.path(),
        &repo_root,
        "repo-r3-rep",
        "delivery_report",
        "task-r3-rep",
        Some("en"),
        None,
    )
    .await
    .unwrap();
    assert_eq!(first_auto_rep.revision, 1);

    let dup_auto_rep = generate_delivery_report_idempotent_core(
        &store,
        vault.path(),
        &repo_root,
        "repo-r3-rep",
        "delivery_report",
        "task-r3-rep",
        Some("en"),
        None,
    )
    .await
    .unwrap();
    assert_eq!(dup_auto_rep.id, first_auto_rep.id);
    assert_eq!(dup_auto_rep.revision, 1);

    // 2. Hardened export guards: case-insensitive .git, non-doc extension, parent traversal, symlink, no-clobber.
    for forbidden in [".GIT/config.md", "src/main.rs", "../outside.md"] {
        assert!(
            export_delivery_report_core(
                &store,
                &repo_root,
                "repo-r3-rep",
                &first_auto_rep.id,
                forbidden,
                None,
                false,
                None,
            )
            .await
            .is_err(),
            "forbidden export path should be rejected: {forbidden}"
        );
    }

    #[cfg(unix)]
    {
        let external_target = tempfile::NamedTempFile::new().unwrap();
        fs::create_dir_all(repo_root.join("docs")).unwrap();
        std::os::unix::fs::symlink(external_target.path(), repo_root.join("docs/link.md")).unwrap();
        assert!(
            export_delivery_report_core(
                &store,
                &repo_root,
                "repo-r3-rep",
                &first_auto_rep.id,
                "docs/link.md",
                None,
                false,
                None,
            )
            .await
            .is_err(),
            "symlink export path must be rejected"
        );
    }

    // No-clobber: even if caller passes exact digest of user's edited file, export MUST REFUSE overwrite!
    let user_doc = repo_root.join("docs/user-owned.md");
    fs::create_dir_all(user_doc.parent().unwrap()).unwrap();
    let user_text = "# Hand-edited user document\nDo not clobber!\n";
    fs::write(&user_doc, user_text).unwrap();
    let user_digest = sha256_hex(user_text);
    let no_clobber = export_delivery_report_core(
        &store,
        &repo_root,
        "repo-r3-rep",
        &first_auto_rep.id,
        "docs/user-owned.md",
        Some(&user_digest),
        false,
        None,
    )
    .await
    .unwrap();
    assert!(!no_clobber.exported);
    assert!(no_clobber.conflict);
    assert_eq!(fs::read_to_string(&user_doc).unwrap(), user_text);

    // Idempotent export of identical content succeeds cleanly.
    let first_write = export_delivery_report_core(
        &store,
        &repo_root,
        "repo-r3-rep",
        &first_auto_rep.id,
        "docs/idempotent.md",
        None,
        false,
        None,
    )
    .await
    .unwrap();
    assert!(first_write.exported && !first_write.conflict);
    let second_write = export_delivery_report_core(
        &store,
        &repo_root,
        "repo-r3-rep",
        &first_auto_rep.id,
        "docs/idempotent.md",
        None,
        false,
        None,
    )
    .await
    .unwrap();
    assert!(second_write.exported && !second_write.conflict);

    // Clean exported test files so repo_root returns to the exact clean baseline fingerprint `fp`.
    let _ = fs::remove_dir_all(repo_root.join("docs"));

    // 3. Controlled artifact preview (screenshot PNG + missing-on-disk error).
    let png_src = repo_root.join("ui-shot.png");
    fs::write(&png_src, adapters::minimal_valid_png_bytes()).unwrap();
    let art = adapters::ingest_controlled_artifact(
        &store,
        vault.path(),
        "repo-r3-rep",
        Some("plan-r3-rep"),
        Some(1),
        Some("task-r3-rep"),
        "screenshot",
        &png_src,
        std::slice::from_ref(&repo_root),
    )
    .await
    .unwrap();
    let _ = fs::remove_file(&png_src);

    let preview = inspect_controlled_artifact_core(&store, vault.path(), "repo-r3-rep", &art.id)
        .await
        .expect("screenshot preview should succeed");
    assert!(
        preview
            .image_data_url
            .as_deref()
            .is_some_and(|u| u.starts_with("data:image/png;base64,"))
    );
    fs::remove_file(vault.path().join(&art.relative_path)).unwrap();
    assert!(
        inspect_controlled_artifact_core(&store, vault.path(), "repo-r3-rep", &art.id)
            .await
            .expect_err("deleted artifact must fail inspection")
            .contains("artifact_missing_on_disk::")
    );

    // 4. Retest validation: unknown AC rejected; human_experience guides to feedback without mutating plan;
    //    completed step cannot fake-requeue; drifted checkout returns requires_replan!
    assert!(
        retest_criterion_core(&store, vault.path(), "repo-r3-rep", "task-r3-rep", "AC-999")
            .await
            .expect_err("unknown criterion must be rejected")
            .contains("criterion_not_found::")
    );
    let hum_retest =
        retest_criterion_core(&store, vault.path(), "repo-r3-rep", "task-r3-rep", "AC-02")
            .await
            .unwrap();
    assert!(!hum_retest.accepted);
    assert_eq!(hum_retest.action, "record_human_feedback");

    // Step already completed -> honest requires_replan, NOT fake accepted=true!
    let completed_retest =
        retest_criterion_core(&store, vault.path(), "repo-r3-rep", "task-r3-rep", "AC-01")
            .await
            .unwrap();
    assert!(!completed_retest.accepted);
    assert_eq!(completed_retest.action, "requires_replan");

    // Seed passing evidence for AC-01 -> already-passed criterion must be rejected!
    let rules = parse_acceptance_criteria_rules(&ac_lines);
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_r3_pass".into(),
            repo_key: "repo-r3-rep".into(),
            task_id: "task-r3-rep".into(),
            task_revision: 1,
            plan_id: Some("plan-r3-rep".into()),
            plan_version: Some(1),
            step_id: Some("review".into()),
            run_id: run_ids.get("review").cloned(),
            criterion_id: Some("AC-01".into()),
            criterion_digest: Some(rules[0].definition_digest.clone()),
            evidence_type: "code_review".into(),
            source_kind: "native_cli_tool".into(),
            adapter: None,
            status: "passed".into(),
            origin_role: "reviewer".into(),
            build_id: Some(fp.fingerprint.clone()),
            head_commit: fp.head_commit.clone(),
            fingerprint: Some(fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("r3-pass")),
            case_ids_json: "[]".into(),
            artifact_ids_json: "[]".into(),
            summary: "reviewed".into(),
            detail_json: "{}".into(),
            created_at_ms: Utc::now().timestamp_millis(),
        })
        .await
        .unwrap();
    assert!(
        retest_criterion_core(&store, vault.path(), "repo-r3-rep", "task-r3-rep", "AC-01")
            .await
            .expect_err("already passed criterion must reject retest")
            .contains("criterion_already_passed::")
    );

    // State changed (AC-01 passed) -> idempotent report generation now creates revision 2, keeping rev 1!
    let updated_auto_rep = generate_delivery_report_idempotent_core(
        &store,
        vault.path(),
        &repo_root,
        "repo-r3-rep",
        "delivery_report",
        "task-r3-rep",
        Some("en"),
        None,
    )
    .await
    .unwrap();
    assert_eq!(updated_auto_rep.revision, 2);
    assert_ne!(
        updated_auto_rep.content_digest,
        first_auto_rep.content_digest
    );
    let all_reps = store
        .list_delivery_reports(
            "repo-r3-rep",
            Some("task-r3-rep"),
            Some("delivery_report"),
            true,
        )
        .await
        .unwrap();
    assert_eq!(all_reps.len(), 2);

    // Drifted checkout -> retest AC-01 returns requires_replan!
    fs::write(repo_root.join("README.md"), "# Drifted after check\n").unwrap();
    let drifted_retest =
        retest_criterion_core(&store, vault.path(), "repo-r3-rep", "task-r3-rep", "AC-01")
            .await
            .unwrap();
    assert!(!drifted_retest.accepted);
    assert_eq!(drifted_retest.action, "requires_replan");
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_rework_r5_pr_gate_unknown_step_and_legacy_strict_blocking() {
    let (_tmp, repo_root) = init_git_checkout("p3-r5-gates");
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let now = Utc::now().timestamp_millis();

    // 1. Unknown step_id evidence MUST NOT pass criterion (`is_latest_step_run` rejects unknown step).
    let ac_lines = vec!["[AC-01] Audit safety — method=code_review".to_owned()];
    let (_plan, _sub, fp, run_ids) = seed_task_and_plan(
        &store,
        "repo-r5",
        "task-r5-unknown",
        "plan-r5-unknown",
        &repo_root,
        &ac_lines,
        None,
        true,
    )
    .await;
    let rules = parse_acceptance_criteria_rules(&ac_lines);
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_r5_ghost_step".into(),
            repo_key: "repo-r5".into(),
            task_id: "task-r5-unknown".into(),
            task_revision: 1,
            plan_id: Some("plan-r5-unknown".into()),
            plan_version: Some(1),
            step_id: Some("ghost-step".into()),
            run_id: Some("ghost-run".into()),
            criterion_id: Some("AC-01".into()),
            criterion_digest: Some(rules[0].definition_digest.clone()),
            evidence_type: "code_review".into(),
            source_kind: "native_cli_tool".into(),
            adapter: None,
            status: "passed".into(),
            origin_role: "reviewer".into(),
            build_id: Some(fp.fingerprint.clone()),
            head_commit: fp.head_commit.clone(),
            fingerprint: Some(fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("ghost")),
            case_ids_json: "[]".into(),
            artifact_ids_json: "[]".into(),
            summary: "ghost step".into(),
            detail_json: "{}".into(),
            created_at_ms: now,
        })
        .await
        .unwrap();
    let ghost_verdict =
        load_live_verdict_for_task(&store, vault.path(), "repo-r5", "task-r5-unknown")
            .await
            .unwrap()
            .unwrap();
    assert_ne!(ghost_verdict.criteria[0].status, VerdictStatus::Passed);
    assert!(!ghost_verdict.can_auto_archive);

    // 2. Legacy plan (no frozen criteria rows) EVEN WITH stray evidence MUST remain blocked!
    let (_leg_plan, _leg_sub, leg_fp, leg_runs) = seed_task_and_plan(
        &store,
        "repo-r5",
        "task-r5-legacy",
        "plan-r5-legacy",
        &repo_root,
        &ac_lines,
        None,
        false,
    )
    .await;
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_r5_legacy_stray".into(),
            repo_key: "repo-r5".into(),
            task_id: "task-r5-legacy".into(),
            task_revision: 1,
            plan_id: Some("plan-r5-legacy".into()),
            plan_version: Some(1),
            step_id: Some("review".into()),
            run_id: leg_runs.get("review").cloned(),
            criterion_id: Some("AC-01".into()),
            criterion_digest: Some(rules[0].definition_digest.clone()),
            evidence_type: "code_review".into(),
            source_kind: "native_cli_tool".into(),
            adapter: None,
            status: "passed".into(),
            origin_role: "reviewer".into(),
            build_id: Some(leg_fp.fingerprint.clone()),
            head_commit: leg_fp.head_commit.clone(),
            fingerprint: Some(leg_fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("legacy-stray")),
            case_ids_json: "[]".into(),
            artifact_ids_json: "[]".into(),
            summary: "stray legacy evidence".into(),
            detail_json: "{}".into(),
            created_at_ms: now + 1,
        })
        .await
        .unwrap();
    let leg_verdict = load_live_verdict_for_task(&store, vault.path(), "repo-r5", "task-r5-legacy")
        .await
        .unwrap()
        .unwrap();
    assert!(leg_verdict.legacy_record_needs_reverification);
    assert!(!leg_verdict.can_auto_archive);
    assert!(!leg_verdict.can_writeback_docs);
    assert!(!leg_verdict.can_create_pr);
    assert!(!leg_verdict.criteria[0].evidence.is_empty());

    // 3. PR gate blocks wrong expected HEAD & detached HEAD even on an otherwise valid GitHub task.
    store
        .append_verification_evidence(&StoredVerificationEvidence {
            id: "ev_r5_real_rev".into(),
            repo_key: "repo-r5".into(),
            task_id: "task-r5-unknown".into(),
            task_revision: 1,
            plan_id: Some("plan-r5-unknown".into()),
            plan_version: Some(1),
            step_id: Some("review".into()),
            run_id: run_ids.get("review").cloned(),
            criterion_id: Some("AC-01".into()),
            criterion_digest: Some(rules[0].definition_digest.clone()),
            evidence_type: "code_review".into(),
            source_kind: "native_cli_tool".into(),
            adapter: None,
            status: "passed".into(),
            origin_role: "reviewer".into(),
            build_id: Some(fp.fingerprint.clone()),
            head_commit: fp.head_commit.clone(),
            fingerprint: Some(fp.fingerprint.clone()),
            report_digest: Some(sha256_hex("real-rev")),
            case_ids_json: "[]".into(),
            artifact_ids_json: "[]".into(),
            summary: "valid review".into(),
            detail_json: "{}".into(),
            created_at_ms: now + 2,
        })
        .await
        .unwrap();
    store
        .upsert_workspace_record(&UpsertWorkspaceRecord {
            id: None,
            workspace_id: Some("personal".into()),
            entity_type: "agent_task".into(),
            scope_key: "repo-r5".into(),
            record_key: "task-r5-unknown".into(),
            visibility: Some("personal".into()),
            status: Some("open".into()),
            owner_id: None,
            payload_json: json!({
                "title": "Task task-r5-unknown",
                "goal": "Deliver verified feature",
                "acceptanceCriteria": ac_lines.join("\n"),
                "deviceWorktreePath": repo_root.to_string_lossy(),
                "revision": 1,
                "stage": "in_progress",
                "externalRef": { "provider": "github", "kind": "issue", "number": 7 }
            })
            .to_string(),
            external_ref_json: None,
        })
        .await
        .unwrap();

    // Mismatched expected HEAD -> rejected.
    let bad_head = verify_pr_readiness_core(
        &store,
        vault.path(),
        "repo-r5",
        "task-r5-unknown",
        Some("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"),
        Some(&fp.fingerprint),
    )
    .await
    .unwrap();
    assert!(!bad_head.allowed);
    assert!(
        bad_head
            .blocking_reasons
            .iter()
            .any(|r| r.contains("head_changed::"))
    );

    // Detach HEAD -> branch unavailable -> PR MUST be rejected!
    let repo = git2::Repository::open(&repo_root).unwrap();
    let head_oid = repo.head().unwrap().target().unwrap();
    repo.set_head_detached(head_oid).unwrap();
    let detached = verify_pr_readiness_core(
        &store,
        vault.path(),
        "repo-r5",
        "task-r5-unknown",
        fp.head_commit.as_deref(),
        Some(&fp.fingerprint),
    )
    .await
    .unwrap();
    assert!(!detached.allowed);
    assert!(
        detached
            .blocking_reasons
            .iter()
            .any(|r| r.contains("pr_branch_unavailable::"))
    );
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_rework_r5_png_zip_structure_controlled_report_integrity_and_milestone_evidence() {
    use crate::commands::agent_cli_driver::pipeline_test::ControlledTestReportCapture;
    use snapshot_store::milestones::{
        AuthorizeMilestoneInput, MilestoneAcceptanceCriterion, MilestoneTaskInput,
        SaveMilestoneDraftInput, SaveMilestoneIntegrationInput,
    };

    let (_tmp, repo_root) = init_git_checkout("p3-r5-art");
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
    let allowed = vec![repo_root.clone()];

    // 1. Structural PNG & ZIP rejection: 8-byte PNG magic + junk, bad CRC, empty ZIP, 4-byte PK junk.
    let fake_png = repo_root.join("fake.png");
    fs::write(&fake_png, b"\x89PNG\r\n\x1a\ngarbage-not-a-png").unwrap();
    assert!(
        adapters::ingest_controlled_artifact(
            &store,
            vault.path(),
            "repo-r5-art",
            None,
            None,
            None,
            "screenshot",
            &fake_png,
            &allowed,
        )
        .await
        .expect_err("fake 8-byte magic PNG must be rejected")
        .contains("invalid_artifact_png::")
    );
    let mut bad_crc_png = adapters::minimal_valid_png_bytes();
    let last_idx = bad_crc_png.len() - 1;
    bad_crc_png[last_idx] ^= 0xFF;
    fs::write(&fake_png, &bad_crc_png).unwrap();
    assert!(
        adapters::ingest_controlled_artifact(
            &store,
            vault.path(),
            "repo-r5-art",
            None,
            None,
            None,
            "screenshot",
            &fake_png,
            &allowed,
        )
        .await
        .expect_err("corrupted PNG CRC must be rejected")
        .contains("invalid_artifact_png::")
    );
    let _ = fs::remove_file(&fake_png);

    let fake_zip = repo_root.join("fake.zip");
    fs::write(&fake_zip, b"PK\x03\x04not-a-valid-zip").unwrap();
    assert!(
        adapters::ingest_controlled_artifact(
            &store,
            vault.path(),
            "repo-r5-art",
            None,
            None,
            None,
            "trace",
            &fake_zip,
            &allowed,
        )
        .await
        .expect_err("fake PK header must be rejected")
        .contains("invalid_artifact_zip::")
    );
    // Empty valid ZIP archive (0 entries) must also be rejected!
    let empty_zip_bytes = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()))
        .finish()
        .unwrap()
        .into_inner();
    fs::write(&fake_zip, &empty_zip_bytes).unwrap();
    assert!(
        adapters::ingest_controlled_artifact(
            &store,
            vault.path(),
            "repo-r5-art",
            None,
            None,
            None,
            "trace",
            &fake_zip,
            &allowed,
        )
        .await
        .expect_err("empty ZIP trace must be rejected")
        .contains("invalid_artifact_zip::")
    );
    let _ = fs::remove_file(&fake_zip);

    // 2. Controlled report.json exists yet empty/invalid UTF-8 MUST NOT fall back to stdout combined.log!
    let cap_dir = tempfile::tempdir().unwrap();
    let combined = cap_dir.path().join("combined.log");
    let report_json = cap_dir.path().join("report.json");
    let artifacts_dir = cap_dir.path().join("artifacts");
    fs::create_dir_all(&artifacts_dir).unwrap();
    fs::write(&combined, "running 1 test\ntest ok_a ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out").unwrap();
    fs::write(&report_json, "").unwrap();
    let capture = ControlledTestReportCapture {
        run_dir: cap_dir.path().to_path_buf(),
        combined_log_path: combined,
        structured_report_path: report_json.clone(),
        artifacts_dir,
        combined_sha256: String::new(),
        truncated: false,
    };
    assert!(
        capture
            .read_effective_report()
            .expect_err("empty structured report.json must NOT fall back to stdout")
            .contains("controlled_report_empty::")
    );
    fs::write(&report_json, [0xFFu8, 0xFE, 0x00]).unwrap();
    assert!(
        capture
            .read_effective_report()
            .expect_err("invalid UTF-8 report.json must NOT fall back to stdout")
            .contains("controlled_report_unreadable::")
    );

    // 3. Playwright passing JSON WITHOUT valid screenshot/trace attachment MUST NOT pass!
    let playwright_cmd = PipelineTestCommand {
        program: "node".into(),
        args: vec![
            "node_modules/playwright/cli.js".into(),
            "test".into(),
            "--reporter=json".into(),
        ],
    };
    let (_pw_plan, pw_sub, pw_fp, pw_runs) = seed_task_and_plan(
        &store,
        "repo-r5-pw",
        "task-r5-pw",
        "plan-r5-pw",
        &repo_root,
        &["[AC-UI] AC-UI opens modal — method=runtime_interaction".to_owned()],
        Some(playwright_cmd.clone()),
        true,
    )
    .await;
    let pw_exec = Execution {
        fallback: None,
        recovery_revision: None,
        store: store.clone(),
        submission: pw_sub,
        project_path: repo_root.to_string_lossy().into_owned(),
        task_revision: 1,
        collaboration: None,
        run_id: pw_runs[TEST_STEP_ID].clone(),
        plan_step: Some(TEST_STEP_ID.into()),
        lease: "lease".into(),
        cancel: tokio_util::sync::CancellationToken::new(),
        test_command: Some(playwright_cmd),
    };
    let pw_no_attach = json!({
        "suites": [{
            "title": "ui.spec.ts",
            "specs": [{
                "title": "AC-UI opens modal",
                "tests": [{
                    "projectName": "chromium",
                    "status": "expected",
                    "results": [{ "status": "passed", "attachments": [] }]
                }]
            }]
        }],
        "stats": {"expected": 1, "unexpected": 0, "skipped": 0, "flaky": 0}
    })
    .to_string();
    let pw_ev_no_art = pw_exec
        .sample_controlled_into_vault(&pw_no_attach, Some(0), &pw_fp, false, None, vault.path())
        .await;
    assert_eq!(pw_ev_no_art["classification"], "incomplete");
    assert!(
        pw_ev_no_art["diagnostic"]
            .as_str()
            .unwrap_or("")
            .contains("playwright_missing_reviewable_artifact::")
    );

    // 4. Vault symlink tamper defense: symlinked artifact inside vault MUST fail verification!
    #[cfg(unix)]
    {
        let valid_png = repo_root.join("good.png");
        fs::write(&valid_png, adapters::minimal_valid_png_bytes()).unwrap();
        let stored = adapters::ingest_controlled_artifact(
            &store,
            vault.path(),
            "repo-r5-art",
            None,
            None,
            None,
            "screenshot",
            &valid_png,
            &allowed,
        )
        .await
        .unwrap();
        let vault_file = vault.path().join(&stored.relative_path);
        fs::remove_file(&vault_file).unwrap();
        std::os::unix::fs::symlink(&valid_png, &vault_file).unwrap();
        assert!(
            adapters::verify_controlled_artifact_on_disk(vault.path(), &stored)
                .expect_err("symlinked vault artifact must be rejected")
                .contains("artifact_tampered::")
        );
        let _ = fs::remove_file(&valid_png);
    }

    // 5. Milestone integration with `msi-*` ID whose persisted integration evidence is missing MUST invalidate!
    let head_oid = compute_workspace_fingerprint(&repo_root.to_string_lossy())
        .await
        .head_commit
        .unwrap();
    let draft = store
        .save_milestone_draft(&SaveMilestoneDraftInput {
            id: None,
            repo_key: "repo-r5-ms".into(),
            repository_id: None,
            parent_topic: format!("topic-{}", Uuid::new_v4()),
            version_label: "V1.0".into(),
            title: "Missing Evidence Milestone".into(),
            user_outcome: "Outcome".into(),
            scope: "README.md".into(),
            exclusions: String::new(),
            predecessor_milestone_id: None,
            key_risks: String::new(),
            delivery_criteria: "Tests pass".into(),
            base_commit: Some(head_oid.clone()),
            commit_policy: "no_commit".into(),
            requires_human_experience: false,
            expected_graph_revision: Some(0),
            tasks: vec![MilestoneTaskInput {
                task_key: "T1".into(),
                title: "Task 1".into(),
                goal: "Goal".into(),
                scope: "README.md".into(),
                exclusions: String::new(),
                acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                    id: "AC-01".into(),
                    text: "Passes".into(),
                }],
                required: true,
                order_index: 1,
            }],
            dependencies: vec![],
        })
        .await
        .unwrap();
    let authorized = store
        .authorize_milestone(&AuthorizeMilestoneInput {
            repo_key: "repo-r5-ms".into(),
            milestone_id: draft.milestone.id.clone(),
            expected_graph_revision: draft.milestone.graph_revision,
            authorized_turn_id: None,
            level: "L2".into(),
            policy_revision: 0,
            budget: 2,
            collaboration_json: None,
            base_commit: Some(head_oid.clone()),
            commit_policy: Some("no_commit".into()),
            task_keys: None,
        })
        .await
        .unwrap();
    let authorized_rev = authorized
        .milestone
        .authorized_revision
        .expect("authorized milestone revision");
    let fp_ms = compute_workspace_fingerprint(&repo_root.to_string_lossy()).await;
    store
        .save_milestone_integration(&SaveMilestoneIntegrationInput {
            id: format!("msi-{}", Uuid::new_v4()),
            repo_key: "repo-r5-ms".into(),
            milestone_id: draft.milestone.id.clone(),
            milestone_revision: authorized_rev,
            candidate_digest: "cand-missing".into(),
            build_id: "build-missing".into(),
            base_commit: head_oid.clone(),
            synthetic_commit_oid: Some(head_oid),
            worktree_path: Some(repo_root.to_string_lossy().into_owned()),
            worktree_identity: Some(fp_ms.fingerprint),
            included_artifact_ids: vec![],
            dedup_order: vec![],
            conflict_paths: vec![],
            test_status: "passed".into(),
            test_exit_code: Some(0),
            test_summary: Some("ok".into()),
            status: "reviewing".into(),
            failure_reason: None,
        })
        .await
        .unwrap();
    let ms_err = super::milestones::verify_milestone_live_state_in_vault(
        &store,
        vault.path(),
        "repo-r5-ms",
        &draft.milestone.id,
    )
    .await
    .expect_err("msi-* integration missing persisted test evidence must fail");
    assert!(
        ms_err.contains("integration_evidence_lost::"),
        "unexpected err: {ms_err}"
    );
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn p3_rework_r5_inline_rust_test_tampering_and_adapter_edge_cases() {
    let (_tmp, repo_root) = init_git_checkout("p3-r5-inline");
    let vault = tempfile::tempdir().unwrap();
    let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();

    // Commit a Rust source file with production code + inline #[cfg(test)] block at HEAD.
    fs::create_dir_all(repo_root.join("src")).unwrap();
    let initial_lib = "\
pub fn add(a: i32, b: i32) -> i32 {
    a - b
}

#[cfg(test)]
mod tests {
    #[test]
    fn ac_01_adds() {
        assert_eq!(super::add(2, 2), 4);
    }
}
";
    fs::write(repo_root.join("src/lib.rs"), initial_lib).unwrap();
    {
        let repo = git2::Repository::open(&repo_root).unwrap();
        let mut idx = repo.index().unwrap();
        idx.add_path(Path::new("src/lib.rs")).unwrap();
        idx.write().unwrap();
        let tree = repo.find_tree(idx.write_tree().unwrap()).unwrap();
        let head = repo.head().unwrap().peel_to_commit().unwrap();
        let sig = git2::Signature::now("Tester", "tester@nodal.local").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "add lib.rs", &tree, &[&head])
            .unwrap();
    }

    let cargo_cmd = PipelineTestCommand {
        program: "cargo".into(),
        args: vec!["test".into(), "--offline".into()],
    };
    let (_plan, sub, _fp0, runs) = seed_task_and_plan(
        &store,
        "repo-r5-rs",
        "task-r5-rs",
        "plan-r5-rs",
        &repo_root,
        &["[AC-01] Cargo add passes — method=automated_test".to_owned()],
        Some(cargo_cmd.clone()),
        true,
    )
    .await;
    let exec = Execution {
        fallback: None,
        recovery_revision: None,
        store: store.clone(),
        submission: sub,
        project_path: repo_root.to_string_lossy().into_owned(),
        task_revision: 1,
        collaboration: None,
        run_id: runs[TEST_STEP_ID].clone(),
        plan_step: Some(TEST_STEP_ID.into()),
        lease: "lease".into(),
        cancel: tokio_util::sync::CancellationToken::new(),
        test_command: Some(cargo_cmd.clone()),
    };
    let cargo_pass_text = "running 1 test\ntest tests::ac_01_adds ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s";

    // 1. Legitimate production business-code fix (inline #[cfg(test)] untouched) -> PASSED!
    let fixed_lib = initial_lib.replace("a - b", "a + b");
    fs::write(repo_root.join("src/lib.rs"), &fixed_lib).unwrap();
    let fp_fixed = compute_workspace_fingerprint(&repo_root.to_string_lossy()).await;
    let ev_fixed = exec
        .sample_controlled_into_vault(
            cargo_pass_text,
            Some(0),
            &fp_fixed,
            false,
            None,
            vault.path(),
        )
        .await;
    assert_eq!(ev_fixed["classification"], "passed", "ev={ev_fixed}");

    // 2. Deleting the assertion inside #[cfg(test)] in src/lib.rs -> BLOCKED as incomplete!
    let tampered_lib = initial_lib.replace("assert_eq!(super::add(2, 2), 4);", "");
    fs::write(repo_root.join("src/lib.rs"), &tampered_lib).unwrap();
    let fp_tampered = compute_workspace_fingerprint(&repo_root.to_string_lossy()).await;
    let ev_tampered = exec
        .sample_controlled_into_vault(
            cargo_pass_text,
            Some(0),
            &fp_tampered,
            false,
            None,
            vault.path(),
        )
        .await;
    assert_eq!(ev_tampered["classification"], "incomplete");
    assert!(
        ev_tampered["diagnostic"]
            .as_str()
            .unwrap_or("")
            .contains("inline_test_tampered::")
    );

    // 3. Unbalanced syntax preventing reliable comparison -> BLOCKED as incomplete!
    fs::write(
        repo_root.join("src/lib.rs"),
        "pub fn add(a: i32, b: i32) -> i32 { a + b\n#[cfg(test)]\nmod tests { #[test] fn x() {",
    )
    .unwrap();
    let fp_unbalanced = compute_workspace_fingerprint(&repo_root.to_string_lossy()).await;
    let ev_unbalanced = exec
        .sample_controlled_into_vault(
            cargo_pass_text,
            Some(0),
            &fp_unbalanced,
            false,
            None,
            vault.path(),
        )
        .await;
    assert_eq!(ev_unbalanced["classification"], "incomplete");
    assert!(
        ev_unbalanced["diagnostic"]
            .as_str()
            .unwrap_or("")
            .contains("inline_test_uncomparable::")
    );

    // 4. First-wave adapter edge-case matrix: exit conflict, zero tests, truncated, skipped, env unavailable, failed.
    let wt = repo_root.to_string_lossy();
    let py_cmd = PipelineTestCommand {
        program: "python3".into(),
        args: vec!["-m".into(), "unittest".into(), "-v".into()],
    };
    let tap_cmd = PipelineTestCommand {
        program: "node".into(),
        args: vec!["--test".into(), "--test-reporter=tap".into()],
    };
    let playwright_cmd = PipelineTestCommand {
        program: "node".into(),
        args: vec![
            "node_modules/playwright/cli.js".into(),
            "test".into(),
            "--reporter=json".into(),
        ],
    };

    // nodal.tests.v1: exit conflict, zero, skipped, failed
    let nodal_pass =
        json!({"schema":"nodal.tests.v1","complete":true,"cases":[{"id":"t1","status":"passed"}]})
            .to_string();
    assert_eq!(
        adapters::parse_test_report(None, &nodal_pass, Some(1), &wt, false).status,
        ParsedStatus::ExitCodeConflict
    );
    let nodal_zero = json!({"schema":"nodal.tests.v1","complete":true,"cases":[]}).to_string();
    assert_eq!(
        adapters::parse_test_report(None, &nodal_zero, Some(0), &wt, false).status,
        ParsedStatus::Incomplete
    );
    let nodal_skip =
        json!({"schema":"nodal.tests.v1","complete":true,"cases":[{"id":"t1","status":"skipped"}]})
            .to_string();
    assert_eq!(
        adapters::parse_test_report(None, &nodal_skip, Some(0), &wt, false).status,
        ParsedStatus::Skipped
    );
    assert_eq!(
        adapters::parse_test_report(None, &nodal_pass, Some(0), &wt, true).status,
        ParsedStatus::Incomplete
    );

    // python_unittest: exit conflict, zero, skipped, env unavailable, truncated
    let py_pass = "test_a (t.T) ... ok\n\n----------------------------------------------------------------------\nRan 1 test in 0.001s\n\nOK\n";
    assert_eq!(
        adapters::parse_test_report(Some(&py_cmd), py_pass, Some(1), &wt, false).status,
        ParsedStatus::ExitCodeConflict
    );
    assert_eq!(
        adapters::parse_test_report(
            Some(&py_cmd),
            "Ran 0 tests in 0.000s\n\nOK\n",
            Some(0),
            &wt,
            false
        )
        .status,
        ParsedStatus::Incomplete
    );
    assert_eq!(
        adapters::parse_test_report(
            Some(&py_cmd),
            "test_a (t.T) ... skipped 'wip'\nRan 1 test in 0.001s\n\nOK (skipped=1)\n",
            Some(0),
            &wt,
            false
        )
        .status,
        ParsedStatus::Skipped
    );
    assert_eq!(
        adapters::parse_test_report(
            Some(&py_cmd),
            "ModuleNotFoundError: No module named 'foo'",
            Some(1),
            &wt,
            false
        )
        .status,
        ParsedStatus::EnvironmentUnavailable
    );
    assert_eq!(
        adapters::parse_test_report(Some(&py_cmd), py_pass, Some(0), &wt, true).status,
        ParsedStatus::Incomplete
    );

    // node_tap: skipped, zero, truncated, env unavailable
    let tap_skip = "TAP version 13\n# Subtest: s1\nok 1 - s1 # SKIP\n  ---\n  duration_ms: 0.1\n  type: 'test'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n# duration_ms 1.0\n";
    assert_eq!(
        adapters::parse_test_report(Some(&tap_cmd), tap_skip, Some(0), &wt, false).status,
        ParsedStatus::Skipped
    );
    assert_eq!(
        adapters::parse_test_report(
            Some(&tap_cmd),
            "TAP version 13\n1..0\n# tests 0\n",
            Some(0),
            &wt,
            false
        )
        .status,
        ParsedStatus::Incomplete
    );
    assert_eq!(
        adapters::parse_test_report(
            Some(&tap_cmd),
            "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'",
            Some(1),
            &wt,
            false
        )
        .status,
        ParsedStatus::EnvironmentUnavailable
    );

    // cargo_test: skipped/ignored, truncated, exit conflict, zero
    let cargo_ignored = "running 1 test\ntest t::a ... ignored\n\ntest result: ok. 0 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out";
    assert_eq!(
        adapters::parse_test_report(Some(&cargo_cmd), cargo_ignored, Some(0), &wt, false).status,
        ParsedStatus::Skipped
    );
    assert_eq!(
        adapters::parse_test_report(Some(&cargo_cmd), cargo_pass_text, Some(0), &wt, true).status,
        ParsedStatus::Incomplete
    );

    // playwright: skipped, zero, exit conflict, failed, env unavailable
    let pw_skip = json!({"suites":[{"title":"a.spec.ts","specs":[{"title":"s1","tests":[{"projectName":"chromium","status":"skipped","results":[{"status":"skipped"}]}]}]}],"stats":{"expected":0,"unexpected":0,"skipped":1,"flaky":0}}).to_string();
    assert_eq!(
        adapters::parse_test_report(Some(&playwright_cmd), &pw_skip, Some(0), &wt, false).status,
        ParsedStatus::Skipped
    );
    let pw_zero = json!({"suites":[],"stats":{"expected":0,"unexpected":0,"skipped":0,"flaky":0}})
        .to_string();
    assert_eq!(
        adapters::parse_test_report(Some(&playwright_cmd), &pw_zero, Some(0), &wt, false).status,
        ParsedStatus::Incomplete
    );
    let pw_fail = json!({"suites":[{"title":"a.spec.ts","specs":[{"title":"s1","tests":[{"projectName":"chromium","status":"unexpected","results":[{"status":"failed","error":{"message":"boom"}}]}]}]}],"stats":{"expected":0,"unexpected":1,"skipped":0,"flaky":0}}).to_string();
    assert_eq!(
        adapters::parse_test_report(Some(&playwright_cmd), &pw_fail, Some(1), &wt, false).status,
        ParsedStatus::Failed
    );
    assert_eq!(
        adapters::parse_test_report(Some(&playwright_cmd), &pw_fail, Some(0), &wt, false).status,
        ParsedStatus::ExitCodeConflict
    );
}
