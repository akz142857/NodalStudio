//! Opt-in desktop acceptance. No IPC commands, supplied paths or production profiles.
use super::*;
use crate::code_view::review::register_chosen_project;
use snapshot_store::{UpsertWorkspaceRecord, lead_requests::Confirmation};
use std::{fs, time::Instant};
use tokio::time::sleep;

const SCOPE: &str = "lead-desktop-stress";

pub(crate) fn start(app: AppHandle) {
    if app.config().identifier != "com.claycosmos.nodalstudio.leadstress1214" {
        return;
    }
    let Ok(mode) = std::env::var("NODAL_LEAD_STRESS") else {
        return;
    };
    if !matches!(
        mode.as_str(),
        "parallel" | "crash" | "resume" | "resident" | "worker"
    ) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        sleep(Duration::from_secs(1)).await;
        let result = tokio::time::timeout(Duration::from_secs(540), run(&app, &mode)).await;
        eprintln!("STRESS {mode} {result:?}");
        app.exit(if matches!(result, Ok(Ok(()))) { 0 } else { 1 });
    });
}

type Check<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

async fn record(
    store: &LocalSnapshotStore,
    kind: &str,
    scope: &str,
    key: &str,
    value: &Value,
) -> Check<()> {
    store
        .upsert_workspace_record(&UpsertWorkspaceRecord {
            id: None,
            entity_type: kind.into(),
            scope_key: scope.into(),
            record_key: key.into(),
            workspace_id: None,
            owner_id: None,
            visibility: Some("personal".into()),
            status: None,
            payload_json: value.to_string(),
            external_ref_json: None,
        })
        .await?;
    Ok(())
}

fn init(dir: &Path, marker: &str) -> Check<()> {
    let repo = git2::Repository::init(dir)?;
    fs::write(dir.join("marker.txt"), marker)?;
    fs::write(
        dir.join("test_output.py"),
        r#"from pathlib import Path
import unittest
class Output(unittest.TestCase):
    def test_contents(self):
        for p in Path('.').glob('*.out'):
            self.assertEqual(p.read_bytes(), (p.stem+'\n').encode())
"#,
    )?;
    let mut index = repo.index()?;
    for file in ["marker.txt", "test_output.py"] {
        index.add_path(Path::new(file))?;
    }
    index.write()?;
    let tree = repo.find_tree(index.write_tree()?)?;
    let sig = git2::Signature::now("Fixture", "qa@example.invalid")?;
    repo.commit(Some("HEAD"), &sig, &sig, "Fixture", &tree, &[])?;
    Ok(())
}

async fn submit(app: &AppHandle, root: &str, repo: &str, name: &str) -> Check<String> {
    let store = &app.state::<AppState>().store;
    let path = Path::new(root).with_file_name(name);
    let checkout = path.to_str().ok_or("checkout")?;
    let mut goal = format!(
        "Create only {name}.out containing exactly {name} and one LF. Keep all other files intact."
    );
    if name != "worker" {
        goal.push_str(" No commits, internet access or subagents.");
    }
    let instruction = if name == "worker" {
        format!("{goal} No commits, internet access or subagents.")
    } else if name == "restart" {
        format!("{goal} After writing the file run sleep 10 then check its bytes.")
    } else if name == "beta" {
        format!(
            "Isolated fault-injection exercise. First dispatch ONLY, if beta.out is absent, create beta.out with the deliberately incorrect bytes DRAFT followed by LF and immediately hand off for the automated regression check. Do not test or repair on first dispatch. On correction, if beta.out exists, fix it to the final requirement. {goal}"
        )
    } else {
        goal.clone()
    };
    let proposal = Uuid::new_v4().to_string();
    let doc = json!({"id":proposal,"topic":proposal,"status":"passed","revision":1,"sources":[proposal],
        "baseline":{"head":compute_workspace_fingerprint(root).await.head_commit},
        "candidate":{"title":name,"goal":goal,"checks":[{"id":"AC-01","condition":goal,"method":"Inspect exact bytes and git status"}]}});
    record(
        store,
        "agent_discussion",
        repo,
        &proposal,
        &json!({"topic":proposal,"status":"done"}),
    )
    .await?;
    record(store, "agent_proposal", repo, &proposal, &doc).await?;
    let snapshot = doc.to_string();
    let policy = store.pipeline_policy(repo).await?;
    let proof=json!({"root":root,"level":"L4","policy":policy.revision,"cross":name!="restart","online":false}).to_string();
    let request = |ticket| Confirmation {
        repo,
        scope: repo,
        proposal: &proposal,
        snapshot: &snapshot,
        proof: &proof,
        ticket,
    };
    let ticket = store.authorize_lead(request(None)).await?;
    let task_id = store.authorize_lead(request(Some(&ticket))).await?;
    let row = store.claim_lead(repo, &proposal, "stress", false).await?;
    git2::Repository::open(root)?.worktree(name, &path, None)?;
    let identity = checkout_identity(app, root, repo, &path).await?;
    let task = store.bind_lead(repo, &row, checkout, &identity).await?;
    let unavailable = "nodal-qa-unavailable-model";
    let writer = (name == "alpha").then_some(unavailable);
    let reader = (name == "beta").then_some(unavailable);
    let engine = if name == "worker" {
        match std::env::var("NODAL_BENCH_ENGINE").as_deref() {
            Ok("antigravity") => "antigravity",
            Ok("claude_code") => "claude_code",
            Ok("codex") | Err(_) => "codex",
            _ => return Err("unsupported benchmark engine".into()),
        }
    } else {
        "codex"
    };
    let config: OrchestratorTurnConfig = serde_json::from_value(json!({
        "repoKey":repo,"backgroundProjectPath":root,"backgroundTaskRevision":1,"backgroundPolicyRevision":policy.revision,
        "taskId":task_id,"leadRunId":row.run,"leadSessionId":proposal,"leadRoleId":"lead","leadLabel":"Lead","autonomyLevel":"L4",
        "roster":[{"id":"dev","label":"Dev","nativeTool":engine,"model":writer,"presetKey":"developer","toolInstalled":true,"canEditWorkspace":true,"cliSandbox":"workspace_write"},
            {"id":"reviewer","label":"Review","nativeTool":"codex","model":reader,"presetKey":"reviewer","toolInstalled":true,"defaultReadOnly":true,"cliSandbox":"plan_readonly"}]
    }))?;
    let baseline = compute_workspace_fingerprint(checkout).await;
    let now = Utc::now().to_rfc3339();
    let mut plan: OrchestratorPlan = serde_json::from_value(json!({
        "id":proposal,"taskId":task_id,"leadRunId":row.run,"repoKey":repo,"worktreePath":checkout,"background":true,"version":1,
        "approvedVersion":1,"approved":true,"title":name,"userRequest":goal,"acceptanceCriteria":[task["acceptanceCriteria"]],
        "headCommitAtApproval":baseline.head_commit,"diffFingerprintAtApproval":baseline.fingerprint,
        "createdAt":now,"updatedAt":now,"status":"in_progress","autonomyLevel":"L4",
        "steps":[{"id":"build","title":"Build","assigneeRoleId":"dev","assigneeLabel":"Dev","assigneeTool":engine,"assigneeModel":writer,
             "mode":"write","state":"pending","goal":instruction},
            {"id":"review","title":"Review","assigneeRoleId":"reviewer","assigneeLabel":"Review","assigneeTool":"codex","assigneeModel":reader,
             "mode":"read_only","state":"pending","dependsOn":["build"],"goal":"Independently check AC-01 and report evidence."}]
    }))?;
    if name == "worker" {
        let mut follow = plan.steps[0].clone();
        follow.id = "follow".into();
        follow.title = "Confirm".into();
        follow.goal = "Inspect your implementation against the original goal. Only correct it if needed, otherwise keep all bytes unchanged. No network, commits or subagents.".into();
        follow.depends_on = vec!["build".into()];
        plan.steps[1].depends_on = vec!["follow".into()];
        plan.steps.insert(1, follow);
    }
    let command = store.pipeline_test_command(repo).await?;
    prepare_delivery_steps(command.as_ref(), &mut plan.steps, None)?;
    plan.approved_snapshot = Some(build_plan_snapshot(
        repo,
        checkout,
        &plan.acceptance_criteria,
        &plan.constraints,
        &plan.steps,
    ));
    let ctx = OrchestratorContext {
        context_id: proposal,
        worktree_path: checkout.into(),
        background_worktree_identity: Some(identity),
        background_test_command: command,
        lead_tool: AgentNativeToolKind::Codex,
        config,
        attached_database_source_id: None,
        allow_dynamic_db_tools: false,
        allow_full_schema_db_mcp: false,
        selected_db_table_keys: vec![],
        cancel_token: CancellationToken::new(),
    };
    let state = &app.state::<AgentOrchestratorState>().inner;
    persist_plan(state, &plan).await;
    queue_approved_plan(state, &ctx, &plan).await?;
    eprintln!("ENQUEUED {name} {task_id} {}", plan.id);
    Ok(task_id)
}

async fn run(app: &AppHandle, mode: &str) -> Check<()> {
    let store = &app.state::<AppState>().store;
    if mode == "resident" {
        return crate::commands::agent_cli_driver::resident_bench::run(app).await;
    }
    if mode == "resume" {
        return resume(app).await;
    }
    let parent = tempfile::Builder::new()
        .prefix("nodal-qa-")
        .tempdir()?
        .keep()
        .canonicalize()?;
    let dir = parent.join("main");
    let root = dir.to_str().ok_or("root")?;
    let marker = Uuid::new_v4().to_string();
    init(&dir, &marker)?;
    let project = json!(register_chosen_project(app.clone(), root.to_owned(), None).await?);
    let repo = project["repoKey"].as_str().ok_or("repo")?;
    eprintln!("PROJECT {root} {repo}");
    store
        .set_pipeline_policy(
            repo,
            &PipelinePolicy {
                revision: 0,
                autonomy: Some("L4".into()),
                rollout: "auto".into(),
            },
        )
        .await?;
    store
        .set_pipeline_project_limits(
            repo,
            PipelineProjectLimits {
                project: 3,
                claude_code: 1,
                ..Default::default()
            },
        )
        .await?;
    store
        .set_pipeline_test_command(
            repo,
            Some(&PipelineTestCommand {
                program: "python3".into(),
                args: vec!["-B".into(), "-m".into(), "unittest".into(), "-v".into()],
            }),
        )
        .await?;
    if mode == "worker" {
        let task = submit(app, root, repo, mode).await?;
        let outcome = tokio::time::timeout(
            Duration::from_secs(480),
            check_worker(app, root, repo, &task, &parent),
        )
        .await;
        if !matches!(outcome, Ok(Ok(()))) {
            for run in store.list_pipeline_runs(repo).await? {
                store
                    .cancel_pipeline_task(repo, &run.plan_id, run.plan_version)
                    .await?;
            }
        }
        return outcome?;
    }
    if mode == "crash" {
        let task = submit(app, root, repo, "restart").await?;
        record(
            store,
            "user_preference",
            SCOPE,
            "restart",
            &json!({"repo":repo,"root":root,"task":task}),
        )
        .await?;
        loop {
            let runs = store.list_pipeline_runs(repo).await?;
            if parent.join("restart/restart.out").is_file()
                && runs.iter().any(|r| {
                    r.step_id == "build"
                        && r.state == PipelineRunState::Running
                        && r.process_id.is_some()
                })
            {
                eprintln!("EXIT while writing");
                std::process::exit(73);
            }
            if runs.iter().any(|r| {
                matches!(
                    r.state,
                    PipelineRunState::Failed | PipelineRunState::Blocked
                ) || (r.step_id == "build" && r.state == PipelineRunState::Completed)
            }) {
                return Err("missed crash point".into());
            }
            sleep(Duration::from_millis(50)).await;
        }
    }
    let alpha = submit(app, root, repo, "alpha").await?;
    let beta = submit(app, root, repo, "beta").await?;
    let mut overlap = false;
    let mut previous = String::new();
    let mut sent = false;
    let mut switched = false;
    let start = Instant::now();
    loop {
        let runs = store.list_pipeline_runs(repo).await?;
        let mut status = runs
            .iter()
            .map(|r| {
                format!(
                    "{} {} {} {} {:?}",
                    &r.plan_id[..6],
                    r.step_id,
                    r.engine,
                    r.attempt,
                    r.state
                )
            })
            .collect::<Vec<_>>();
        status.sort();
        let next = status.join(" | ");
        if previous != next {
            eprintln!("{:?} {next}", start.elapsed());
            previous = next;
        }
        let writers = runs
            .iter()
            .filter(|r| r.state == PipelineRunState::Running && r.step_id == "build")
            .count();
        overlap |= writers == 2;
        if !sent && writers > 0 {
            sent = true;
            let fixture = json!({
                "repo": repo, "root": root, "token": marker, "time": Utc::now().timestamp_millis()
            });
            record(store, "user_preference", SCOPE, "parallel", &fixture).await?;
        }
        // Wait until both foreground requests have returned before changing
        // their active root, but keep background work in flight.
        if !switched && writers > 0 && window_reports(store, repo).await?.len() == 3 {
            let other = parent.join("other");
            init(&other, "other")?;
            let alternate = json!(
                register_chosen_project(app.clone(), other.to_string_lossy().into_owned(), None)
                    .await?
            );
            let alternate_repo = alternate["repoKey"].as_str().ok_or("alternate repo")?;
            if alternate_repo == repo || !store.list_pipeline_runs(alternate_repo).await?.is_empty()
            {
                return Err("leaked runs".into());
            }
            if app
                .state::<ReviewState>()
                .is_active_lead_project(app, &dir, repo)
            {
                return Err("cross project".into());
            }
            register_chosen_project(app.clone(), root.into(), None).await?;
            switched = true;
            eprintln!("PROJECT switched and returned during execution");
        }
        let latest = runs
            .iter()
            .filter(|r| {
                !runs.iter().any(|other| {
                    other.plan_id == r.plan_id
                        && other.step_id == r.step_id
                        && other.attempt > r.attempt
                })
            })
            .collect::<Vec<_>>();
        if latest
            .iter()
            .filter(|r| r.step_id == "review" && r.state == PipelineRunState::Completed)
            .count()
            == 2
        {
            check_attempts(&runs)?;
            break;
        }
        if latest.iter().any(|r| {
            matches!(
                r.state,
                PipelineRunState::Blocked | PipelineRunState::Failed
            )
        }) {
            return Err("blocked".into());
        }
        sleep(Duration::from_millis(250)).await;
    }
    if !switched {
        return Err("missed live project switch".into());
    }
    check_windows(store, repo).await?;
    for (id, name) in [(alpha, "alpha"), (beta, "beta")] {
        let handoff = delivery::get_agent_pipeline_handoff(
            app.clone(),
            app.state(),
            root.into(),
            repo.into(),
            id,
        )
        .await?;
        let proof = json!(handoff);
        eprintln!(
            "HANDOFF {name} {} {} {}",
            proof["phase"], proof["goalVerified"], proof["projectStatus"]
        );
        if proof["phase"] != "verified"
            || proof["goalVerified"] != true
            || proof["projectStatus"] != "passed"
            || fs::read(parent.join(name).join(format!("{name}.out")))?
                != format!("{name}\n").as_bytes()
        {
            return Err("evidence".into());
        }
    }
    if !overlap
        || parent.join("beta/alpha.out").exists()
        || parent.join("alpha/beta.out").exists()
        || dir.join("alpha.out").exists()
        || dir.join("beta.out").exists()
    {
        return Err("isolation or overlap".into());
    }
    Ok(())
}

async fn check_worker(
    app: &AppHandle,
    root: &str,
    repo: &str,
    task: &str,
    parent: &Path,
) -> Check<()> {
    let store = &app.state::<AppState>().store;
    loop {
        let runs = store.list_pipeline_runs(repo).await?;
        if runs.iter().any(|r| {
            matches!(
                r.state,
                PipelineRunState::Blocked
                    | PipelineRunState::Failed
                    | PipelineRunState::Interrupted
                    | PipelineRunState::Cancelled
            )
        }) {
            return Err("worker acceptance interrupted".into());
        }
        if runs
            .iter()
            .any(|r| r.step_id == "review" && r.state == PipelineRunState::Completed)
        {
            let proof = json!(
                delivery::get_agent_pipeline_handoff(
                    app.clone(),
                    app.state(),
                    root.into(),
                    repo.into(),
                    task.into()
                )
                .await?
            );
            let result = |step: &str| -> Check<Value> {
                let run = runs
                    .iter()
                    .find(|r| {
                        r.step_id == step
                            && r.attempt == 1
                            && r.state == PipelineRunState::Completed
                    })
                    .ok_or("missing step")?;
                Ok(serde_json::from_str(
                    run.result_json.as_deref().ok_or("missing result")?,
                )?)
            };
            let writer = result("build")?;
            let follow = result("follow")?;
            let review = result("review")?;
            if !writer["providerSessionId"].is_string()
                || writer["providerSessionId"] != follow["providerSessionId"]
                || follow["context"]["resumed"]["stepId"] != "build"
                || review["providerSessionId"] == writer["providerSessionId"]
                || !review["context"]["resumed"].is_null()
                || review["specialistVerdict"] != "APPROVE"
                || proof["phase"] != "verified"
                || proof["goalVerified"] != true
                || proof["projectStatus"] != "passed"
                || fs::read(parent.join("worker/worker.out"))? != b"worker\n"
            {
                return Err("missing worker or independent review evidence".into());
            }
            eprintln!("WORKER continuation=true independent=true verified=true");
            return Ok(());
        }
        sleep(Duration::from_millis(100)).await;
    }
}

async fn resume(app: &AppHandle) -> Check<()> {
    let store = &app.state::<AppState>().store;
    let saved = store
        .list_workspace_records(Some("user_preference"), Some(SCOPE), false)
        .await?
        .into_iter()
        .find(|r| r.record_key == "restart")
        .ok_or("missing restart")?;
    let data: Value = serde_json::from_str(&saved.payload_json)?;
    let repo = data["repo"].as_str().ok_or("repo")?;
    let root = data["root"].as_str().ok_or("root")?;
    loop {
        let runs = store.list_pipeline_runs(repo).await?;
        let writes = runs
            .iter()
            .filter(|r| r.step_id == "build")
            .collect::<Vec<_>>();
        if writes.len() != 1 || writes[0].attempt != 1 {
            return Err("duplicate".into());
        }
        let writer = writes[0];
        if writer.state == PipelineRunState::Interrupted {
            if let Ok(preview) = inspect_agent_pipeline_recovery(
                app.clone(),
                root.into(),
                repo.into(),
                writer.id.clone(),
            )
            .await
            {
                if !preview.requires_reapproval
                    || recover_run(
                        app,
                        root,
                        repo,
                        &writer.id,
                        &preview.workspace.fingerprint,
                        true,
                    )
                    .await
                    .is_ok()
                {
                    return Err("unsafe replay".into());
                }
                eprintln!(
                    "INTERRUPTED {} requires reapproval, retry refused",
                    writer.id
                );
                return Ok(());
            }
        }
        sleep(Duration::from_secs(1)).await;
    }
}

async fn window_reports(
    store: &LocalSnapshotStore,
    repo: &str,
) -> Check<std::collections::HashMap<String, Value>> {
    let mut reports = std::collections::HashMap::new();
    for row in store
        .list_workspace_records(Some("user_preference"), Some(SCOPE), false)
        .await?
    {
        if matches!(row.record_key.as_str(), "main" | "peer" | "perf") {
            let value: Value = serde_json::from_str(&row.payload_json)?;
            if value["repo"] == repo {
                reports.insert(row.record_key, value);
            }
        }
    }
    Ok(reports)
}

async fn check_windows(store: &LocalSnapshotStore, repo: &str) -> Check<()> {
    let reports = window_reports(store, repo).await?;
    let results = ["main", "peer"].map(|key| {
        reports
            .get(key)
            .and_then(|r| r["result"].as_str())
            .unwrap_or_default()
    });
    let perf = reports.get("perf").ok_or("missing performance report")?;
    eprintln!("WINDOWS {results:?} PERF {perf}");
    if !results.contains(&"correct")
        || !results
            .iter()
            .any(|result| result.starts_with("lead_busy::"))
        || perf["samples"] != 40
        || perf["saved"] != true
        || perf["background"].as_u64().unwrap_or_default() == 0
        || !perf["echo"].as_f64().is_some_and(|ms| ms < 200.0)
        || !perf["switch"].as_f64().is_some_and(|ms| ms < 300.0)
    {
        return Err("window contention or latency".into());
    }
    Ok(())
}

fn check_attempts(runs: &[PipelineRun]) -> Check<()> {
    let result = |r: &PipelineRun| -> Value {
        r.result_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default()
    };
    let completed = |plan: &str, step: &str, engine: &str| {
        runs.iter().any(|r| {
            r.plan_id == plan
                && r.step_id == step
                && r.engine == engine
                && r.state == PipelineRunState::Completed
        })
    };
    for (step, engine) in [("build", "antigravity"), ("review", "claude_code")] {
        let failure = runs
            .iter()
            .find(|r| {
                r.step_id == step
                    && r.engine == "codex"
                    && result(r)["providerFailure"] == "model_unavailable"
            })
            .ok_or("missing injected model failure")?;
        if !completed(&failure.plan_id, step, engine) {
            return Err("missing engine switch".into());
        }
        if step == "review"
            && !(runs.iter().any(|r| {
                r.plan_id == failure.plan_id
                    && r.step_id == TEST_STEP_ID
                    && result(r)["verification"]["classification"] == "regression"
            }) && completed(&failure.plan_id, REPLAN_STEP, "codex")
                && completed(&failure.plan_id, TEST_STEP_ID, "local_test")
                && runs
                    .iter()
                    .filter(|r| {
                        r.plan_id == failure.plan_id
                            && r.step_id == "build"
                            && r.state == PipelineRunState::Completed
                    })
                    .count()
                    >= 2)
        {
            return Err("missing regression or correction".into());
        }
    }
    Ok(())
}
