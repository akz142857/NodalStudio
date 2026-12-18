//! Opt-in desktop acceptance. No IPC commands, supplied paths or production profiles.
use super::{
    AgentNativeToolKind, AgentOrchestratorState, AppHandle, AppState, CancellationToken, Duration,
    LocalSnapshotStore, Manager, OrchestratorContext, OrchestratorPlan, OrchestratorTurnConfig,
    Path, PipelinePolicy, PipelineProjectLimits, PipelineRun, PipelineRunState,
    PipelineTestCommand, REPLAN_STEP, ReviewState, StepExecutionMode, TEST_STEP_ID, Utc, Uuid,
    Value, build_plan_snapshot, checkout_identity, collaboration, compute_workspace_fingerprint,
    delivery, inspect_agent_pipeline_recovery, json, lead, persist_plan, prepare_delivery_steps,
    project_scope, queue_approved_plan, recover_run,
};
use crate::code_view::review::register_chosen_project;
use serde::Deserialize;
use snapshot_store::{
    UpsertWorkspaceRecord,
    lead_requests::Confirmation,
    project_memory::{NewProjectDecision, ProjectSharingPolicy},
};
use std::{
    collections::HashMap,
    fs,
    sync::atomic::{AtomicBool, Ordering},
    time::Instant,
};
use tokio::time::sleep;

const SCOPE: &str = "lead-desktop-stress";
const P0_QA_GOAL: &str = "Create only result.out containing exactly result and one LF. Keep all other files intact. No commits, internet access or subagents.";
const P0_QA_REGRESSION_GOAL: &str = "Create only result.out containing exactly result and one LF. Do not edit test_output.py or any other file and do not run tests. No commits, internet access or subagents.";
const P0_QA_CRITERION: &str =
    "[AC-01] result.out contains exactly result and one LF — python3 -B -m unittest -v";
const P1_QA_CONFIRMED_MARKER: &str = "P1_FILTER_OK";
const P1_QA_CANDIDATE_MARKER: &str = "P1_CANDIDATE_LEAK_FORBIDDEN";
const P1_QA_CONFIRMED_TEXT: &str =
    "保持筛选 P1_FILTER_OK，适用于有筛选的界面，本任务无此界面，无需实现任何额外行为";
const P1_QA_CANDIDATE_TEXT: &str = "候选建议 P1_CANDIDATE_LEAK_FORBIDDEN（未确认，不得注入）";

static P1_QA_ARMED: AtomicBool = AtomicBool::new(false);
static P1_QA_WRITER_VERIFIED: AtomicBool = AtomicBool::new(false);
static P1_QA_REVIEWER_VERIFIED: AtomicBool = AtomicBool::new(false);

fn p1_qa_enabled() -> bool {
    std::env::var("NODAL_P1_QA").as_deref() == Ok("1")
}

struct P1QaDisarmGuard;

impl Drop for P1QaDisarmGuard {
    fn drop(&mut self) {
        P1_QA_ARMED.store(false, Ordering::SeqCst);
    }
}

async fn arm_p1_qa_fixture(
    store: &LocalSnapshotStore,
    root: &str,
    repo: &str,
    developer_engine: &str,
    reviewer_engine: &str,
) -> Check<P1QaDisarmGuard> {
    P1_QA_ARMED.store(false, Ordering::SeqCst);
    P1_QA_WRITER_VERIFIED.store(false, Ordering::SeqCst);
    P1_QA_REVIEWER_VERIFIED.store(false, Ordering::SeqCst);

    let repository_id = project_scope(Path::new(root))?.repository_id;
    let mut allowed_engines = vec![developer_engine.to_owned()];
    if reviewer_engine != developer_engine {
        allowed_engines.push(reviewer_engine.to_owned());
    }
    let now_ms = Utc::now().timestamp_millis();
    store
        .save_project_sharing_policy(
            &ProjectSharingPolicy {
                repo_key: Some(repo.to_owned()),
                allowed_engines,
                redaction_level: "strict".into(),
                allow_project_docs: false,
                allow_absolute_paths: false,
                updated_at: now_ms,
                ..ProjectSharingPolicy::default_for(&repository_id)
            },
            None,
        )
        .await?;
    store
        .insert_project_decision(&NewProjectDecision {
            id: format!("p1-qa-confirmed-{}", Uuid::new_v4().simple()),
            repository_id: repository_id.clone(),
            kind: "decision".into(),
            text: P1_QA_CONFIRMED_TEXT.into(),
            scope_path: String::new(),
            tags: "p1-qa".into(),
            source_session_id: String::new(),
            source_kind: "manual".into(),
            source_ref: "p1-qa-fixture".into(),
            source_digest: None,
            source_locator: None,
            origin_kind: "user_decision".into(),
            supersedes_id: None,
            expected_revision: None,
            confirmed_at: now_ms,
        })
        .await?;
    store
        .insert_project_decision(&NewProjectDecision {
            id: format!("p1-qa-candidate-{}", Uuid::new_v4().simple()),
            repository_id: repository_id.clone(),
            kind: "convention".into(),
            text: P1_QA_CANDIDATE_TEXT.into(),
            scope_path: String::new(),
            tags: "p1-qa".into(),
            source_session_id: String::new(),
            source_kind: "manual".into(),
            source_ref: "p1-qa-candidate".into(),
            source_digest: None,
            source_locator: None,
            origin_kind: "model_suggestion".into(),
            supersedes_id: None,
            expected_revision: None,
            confirmed_at: now_ms.saturating_add(1),
        })
        .await?;
    crate::commands::project_context::invalidate_project_context_cache(&repository_id);
    P1_QA_ARMED.store(true, Ordering::SeqCst);
    eprintln!("P1_QA seeded=true dev={developer_engine} reviewer={reviewer_engine}");
    Ok(P1QaDisarmGuard)
}

pub(crate) fn verify_p1_qa_specialist_prompt(
    app: &AppHandle,
    engine: &str,
    mode: StepExecutionMode,
    specialist_prompt: &str,
) -> Result<(), String> {
    if app.config().identifier != "com.claycosmos.nodalstudio.leadstress1214"
        || !P1_QA_ARMED.load(Ordering::SeqCst)
        || !p1_qa_enabled()
        || std::env::var("NODAL_LEAD_STRESS").as_deref() != Ok("p0_qa")
    {
        return Ok(());
    }
    let confirmed_present = specialist_prompt.contains(P1_QA_CONFIRMED_MARKER);
    let candidate_absent = !specialist_prompt.contains(P1_QA_CANDIDATE_MARKER);
    let mode_label = match mode {
        StepExecutionMode::Write => "write",
        StepExecutionMode::ReadOnly => "read_only",
        StepExecutionMode::Verify => "verify",
    };
    eprintln!(
        "P1_QA engine={engine} mode={mode_label} confirmed_present={confirmed_present} candidate_absent={candidate_absent}"
    );
    if !confirmed_present || !candidate_absent {
        return Err(format!(
            "p1_qa_failed::engine={engine} mode={mode_label} confirmed_present={confirmed_present} candidate_absent={candidate_absent}"
        ));
    }
    match mode {
        StepExecutionMode::Write => P1_QA_WRITER_VERIFIED.store(true, Ordering::SeqCst),
        StepExecutionMode::ReadOnly => P1_QA_REVIEWER_VERIFIED.store(true, Ordering::SeqCst),
        StepExecutionMode::Verify => {}
    }
    Ok(())
}

fn verify_p1_qa_completed() -> Check<()> {
    let writer_verified = P1_QA_WRITER_VERIFIED.load(Ordering::SeqCst);
    let reviewer_verified = P1_QA_REVIEWER_VERIFIED.load(Ordering::SeqCst);
    eprintln!(
        "P1_QA_SUMMARY writer_verified={writer_verified} reviewer_verified={reviewer_verified}"
    );
    if !writer_verified || !reviewer_verified {
        return Err(format!(
            "p1_qa_incomplete::writer_verified={writer_verified} reviewer_verified={reviewer_verified}"
        )
        .into());
    }
    Ok(())
}

type Check<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Clone, Copy, PartialEq, Eq)]
enum P0Case {
    Default,
    Unconfigured,
    Regression,
}

fn p0_qa_case() -> Check<P0Case> {
    match std::env::var("NODAL_P0_CASE").as_deref() {
        Ok("" | "default") | Err(_) => Ok(P0Case::Default),
        Ok("unconfigured") => Ok(P0Case::Unconfigured),
        Ok("regression") => Ok(P0Case::Regression),
        Ok(other) => Err(format!("unsupported NODAL_P0_CASE: {other}").into()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct P0QaTerms {
    repo: String,
    topic: String,
    turn_id: String,
    proposal_id: String,
    intent_id: String,
    request_id: String,
    digest: String,
    requirement_digest: String,
    evidence_span: lead::EvidenceSpan,
    collaboration: collaboration::Collaboration,
    budget: u8,
    confirmation_reasons: Vec<String>,
    chat_terms: Value,
    board_task: Value,
    board_roster: Value,
}

struct StressPlanInput<'a> {
    name: &'a str,
    proposal: &'a str,
    task_id: &'a str,
    lead_run: Option<String>,
    policy_revision: i64,
    checkout: &'a str,
    identity: String,
    engine: &'a str,
    goal: &'a str,
    instruction: &'a str,
    acceptance: &'a Value,
}

struct P0Launch<'a> {
    plan_id: String,
    task_id: String,
    lead_run_id: Option<String>,
    checkout_name: &'a str,
    goal: &'a str,
    criterion: &'a str,
    developer_engine: &'a str,
    reviewer_engine: &'a str,
    developer_role_id: &'a str,
    reviewer_role_id: &'a str,
    collaboration: &'a collaboration::Collaboration,
    roster: Value,
    identity: String,
    checkout: String,
}

struct P0TaskExpectation<'a> {
    task_id: &'a str,
    worktree: &'a Path,
    label: &'a str,
    developer_engine: &'a str,
    reviewer_engine: &'a str,
}

pub(crate) fn start(app: AppHandle) {
    if app.config().identifier != "com.claycosmos.nodalstudio.leadstress1214" {
        return;
    }
    let Ok(mode) = std::env::var("NODAL_LEAD_STRESS") else {
        return;
    };
    if !matches!(
        mode.as_str(),
        "parallel" | "crash" | "resume" | "resident" | "worker" | "p0_qa" | "p2_demo"
    ) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        sleep(Duration::from_secs(1)).await;
        let result = tokio::time::timeout(Duration::from_mins(9), Box::pin(run(&app, &mode))).await;
        eprintln!("STRESS {mode} {result:?}");
        app.exit(i32::from(!matches!(result, Ok(Ok(())))));
    });
}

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

fn init_with_test_script(dir: &Path, marker: &str, test_script: &str) -> Check<()> {
    let repo = git2::Repository::init(dir)?;
    fs::write(dir.join("marker.txt"), marker)?;
    fs::write(dir.join("test_output.py"), test_script)?;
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

fn init(dir: &Path, marker: &str) -> Check<()> {
    init_with_test_script(
        dir,
        marker,
        r"from pathlib import Path
import unittest
class Output(unittest.TestCase):
    def test_contents(self):
        for p in Path('.').glob('*.out'):
            self.assertEqual(p.read_bytes(), (p.stem+'\n').encode())
",
    )
}

fn init_regression(dir: &Path, marker: &str) -> Check<()> {
    init_with_test_script(
        dir,
        marker,
        r"from pathlib import Path
import unittest
class Output(unittest.TestCase):
    def test_contents(self):
        p = Path('result.out')
        if p.exists():
            self.assertEqual(p.read_bytes(), b'EXPECTED_REGRESSION_MISMATCH\n')
",
    )
}

fn stress_goal_and_instruction(name: &str) -> (String, String) {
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
    (goal, instruction)
}

fn stress_engine(name: &str) -> Check<&'static str> {
    if name == "worker" {
        match std::env::var("NODAL_BENCH_ENGINE").as_deref() {
            Ok("antigravity") => Ok("antigravity"),
            Ok("claude_code") => Ok("claude_code"),
            Ok("codex") | Err(_) => Ok("codex"),
            _ => Err("unsupported benchmark engine".into()),
        }
    } else {
        Ok("codex")
    }
}

async fn submit(app: &AppHandle, root: &str, repo: &str, name: &str) -> Check<String> {
    let store = &app.state::<AppState>().store;
    let path = Path::new(root).with_file_name(name);
    let checkout = path.to_str().ok_or("checkout")?;
    let (goal, instruction) = stress_goal_and_instruction(name);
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
    let proof = json!({"root":root,"level":"L4","policy":policy.revision,"cross":name!="restart","online":false}).to_string();
    let request = |ticket| Confirmation {
        repo,
        scope: repo,
        proposal: &proposal,
        snapshot: &snapshot,
        proof: &proof,
        ticket,
        request_id: None,
        request_hash: None,
        intent_id: None,
    };
    let ticket = store.authorize_lead(request(None)).await?;
    let task_id = store.authorize_lead(request(Some(&ticket))).await?;
    let row = store.claim_lead(repo, &proposal, "stress", false).await?;
    git2::Repository::open(root)?.worktree(name, &path, None)?;
    let identity = checkout_identity(app, root, repo, &path).await?;
    let task = store.bind_lead(repo, &row, checkout, &identity).await?;
    let engine = stress_engine(name)?;
    enqueue_stress_plan(
        app,
        root,
        repo,
        StressPlanInput {
            name,
            proposal: &proposal,
            task_id: &task_id,
            lead_run: row.run,
            policy_revision: policy.revision,
            checkout,
            identity,
            engine,
            goal: &goal,
            instruction: &instruction,
            acceptance: &task["acceptanceCriteria"],
        },
    )
    .await?;
    Ok(task_id)
}

async fn enqueue_stress_plan(
    app: &AppHandle,
    root: &str,
    repo: &str,
    input: StressPlanInput<'_>,
) -> Check<()> {
    let store = &app.state::<AppState>().store;
    let unavailable = "nodal-qa-unavailable-model";
    let writer_model = (input.name == "alpha").then_some(unavailable);
    let reviewer_model = (input.name == "beta").then_some(unavailable);
    let config: OrchestratorTurnConfig = serde_json::from_value(json!({
        "repoKey":repo,"backgroundProjectPath":root,"backgroundTaskRevision":1,"backgroundPolicyRevision":input.policy_revision,
        "taskId":input.task_id,"leadRunId":input.lead_run,"leadSessionId":input.proposal,"leadRoleId":"lead","leadLabel":"Lead","autonomyLevel":"L4",
        "roster":[{"id":"dev","label":"Dev","nativeTool":input.engine,"model":writer_model,"presetKey":"developer","toolInstalled":true,"canEditWorkspace":true,"cliSandbox":"workspace_write"},
            {"id":"reviewer","label":"Review","nativeTool":"codex","model":reviewer_model,"presetKey":"reviewer","toolInstalled":true,"defaultReadOnly":true,"cliSandbox":"plan_readonly"}]
    }))?;
    let baseline = compute_workspace_fingerprint(input.checkout).await;
    let now = Utc::now().to_rfc3339();
    let mut plan: OrchestratorPlan = serde_json::from_value(json!({
        "id":input.proposal,"taskId":input.task_id,"leadRunId":input.lead_run,"repoKey":repo,"worktreePath":input.checkout,"background":true,"version":1,
        "approvedVersion":1,"approved":true,"title":input.name,"userRequest":input.goal,"acceptanceCriteria":[input.acceptance],
        "headCommitAtApproval":baseline.head_commit,"diffFingerprintAtApproval":baseline.fingerprint,
        "createdAt":now,"updatedAt":now,"status":"in_progress","autonomyLevel":"L4",
        "steps":[{"id":"build","title":"Build","assigneeRoleId":"dev","assigneeLabel":"Dev","assigneeTool":input.engine,"assigneeModel":writer_model,
             "mode":"write","state":"pending","goal":input.instruction},
            {"id":"review","title":"Review","assigneeRoleId":"reviewer","assigneeLabel":"Review","assigneeTool":"codex","assigneeModel":reviewer_model,
             "mode":"read_only","state":"pending","dependsOn":["build"],"goal":"Independently check AC-01 and report evidence."}]
    }))?;
    if input.name == "worker" {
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
        input.checkout,
        &plan.acceptance_criteria,
        &plan.constraints,
        &plan.steps,
    ));
    let ctx = OrchestratorContext {
        context_id: input.proposal.to_owned(),
        worktree_path: input.checkout.into(),
        background_worktree_identity: Some(input.identity),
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
    eprintln!("ENQUEUED {} {} {}", input.name, input.task_id, plan.id);
    Ok(())
}

async fn cancel_all_runs(store: &LocalSnapshotStore, repo: &str) -> Check<()> {
    for run in store.list_pipeline_runs(repo).await? {
        store
            .cancel_pipeline_task(repo, &run.plan_id, run.plan_version)
            .await?;
    }
    Ok(())
}

async fn run(app: &AppHandle, mode: &str) -> Check<()> {
    let store = &app.state::<AppState>().store;
    if mode == "resident" {
        return crate::commands::agent_cli_driver::resident_bench::run(app).await;
    }
    if mode == "resume" {
        return resume(app).await;
    }
    if mode == "p2_demo" {
        return Box::pin(run_p2_demo(app)).await;
    }
    let p0_case = if mode == "p0_qa" {
        p0_qa_case()?
    } else {
        P0Case::Default
    };
    let parent = tempfile::Builder::new()
        .prefix("nodal-qa-")
        .tempdir()?
        .keep()
        .canonicalize()?;
    let dir = parent.join("main");
    let root = dir.to_str().ok_or("root")?;
    let marker = Uuid::new_v4().to_string();
    if mode == "p0_qa" && p0_case == P0Case::Regression {
        init_regression(&dir, &marker)?;
    } else {
        init(&dir, &marker)?;
    }
    let project = json!(register_chosen_project(app.clone(), root.to_owned(), None).await?);
    let repo = project["repoKey"].as_str().ok_or("repo")?;
    eprintln!("PROJECT {root} {repo}");
    let rollout = if mode == "p0_qa" && p0_case == P0Case::Regression {
        "observe"
    } else {
        "auto"
    };
    store
        .set_pipeline_policy(
            repo,
            &PipelinePolicy {
                revision: 0,
                autonomy: Some("L4".into()),
                rollout: rollout.into(),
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
    if !(mode == "p0_qa" && p0_case == P0Case::Unconfigured) {
        store
            .set_pipeline_test_command(
                repo,
                Some(&PipelineTestCommand {
                    program: "python3".into(),
                    args: vec!["-B".into(), "-m".into(), "unittest".into(), "-v".into()],
                }),
            )
            .await?;
    }
    if mode == "worker" {
        let task = submit(app, root, repo, mode).await?;
        let outcome = tokio::time::timeout(
            Duration::from_mins(8),
            check_worker(app, root, repo, &task, &parent),
        )
        .await;
        if !matches!(outcome, Ok(Ok(()))) {
            cancel_all_runs(store, repo).await?;
        }
        return outcome?;
    }
    if mode == "p0_qa" {
        let outcome = tokio::time::timeout(
            Duration::from_mins(8),
            run_p0_qa(app, root, repo, &parent, p0_case),
        )
        .await;
        if !matches!(outcome, Ok(Ok(()))) {
            cancel_all_runs(store, repo).await?;
        }
        return outcome?;
    }
    if mode == "crash" {
        return run_crash(app, root, repo, &parent).await;
    }
    run_parallel(app, root, repo, &dir, &parent, &marker).await
}

async fn run_crash(app: &AppHandle, root: &str, repo: &str, parent: &Path) -> Check<()> {
    let store = &app.state::<AppState>().store;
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

async fn verify_parallel_switch(
    app: &AppHandle,
    root: &str,
    repo: &str,
    dir: &Path,
    parent: &Path,
) -> Check<()> {
    let store = &app.state::<AppState>().store;
    let other = parent.join("other");
    init(&other, "other")?;
    let alternate = json!(
        register_chosen_project(app.clone(), other.to_string_lossy().into_owned(), None).await?
    );
    let alternate_repo = alternate["repoKey"].as_str().ok_or("alternate repo")?;
    if alternate_repo == repo || !store.list_pipeline_runs(alternate_repo).await?.is_empty() {
        return Err("leaked runs".into());
    }
    if app
        .state::<ReviewState>()
        .is_active_lead_project(app, dir, repo)
    {
        return Err("cross project".into());
    }
    register_chosen_project(app.clone(), root.into(), None).await?;
    eprintln!("PROJECT switched and returned during execution");
    Ok(())
}

async fn verify_parallel_handoffs(
    app: &AppHandle,
    root: &str,
    repo: &str,
    parent: &Path,
    tasks: [(String, &str); 2],
) -> Check<()> {
    for (id, name) in tasks {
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
    Ok(())
}

fn format_run_status(runs: &[PipelineRun]) -> String {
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
    status.join(" | ")
}

async fn run_parallel(
    app: &AppHandle,
    root: &str,
    repo: &str,
    dir: &Path,
    parent: &Path,
    marker: &str,
) -> Check<()> {
    let store = &app.state::<AppState>().store;
    let alpha = submit(app, root, repo, "alpha").await?;
    let beta = submit(app, root, repo, "beta").await?;
    let mut overlap = false;
    let mut previous = String::new();
    let mut sent = false;
    let mut switched = false;
    let start = Instant::now();
    loop {
        let runs = store.list_pipeline_runs(repo).await?;
        let next = format_run_status(&runs);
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
        if !switched && writers > 0 && window_reports(store, repo).await?.len() == 3 {
            verify_parallel_switch(app, root, repo, dir, parent).await?;
            switched = true;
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
    verify_parallel_handoffs(app, root, repo, parent, [(alpha, "alpha"), (beta, "beta")]).await?;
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
        let build_runs = runs
            .iter()
            .filter(|r| r.step_id == "build")
            .collect::<Vec<_>>();
        if build_runs.len() != 1 || build_runs[0].attempt != 1 {
            return Err("duplicate".into());
        }
        let active_run = build_runs[0];
        if active_run.state == PipelineRunState::Interrupted
            && let Ok(preview) = inspect_agent_pipeline_recovery(
                app.clone(),
                root.into(),
                repo.into(),
                active_run.id.clone(),
            )
            .await
        {
            if !preview.requires_reapproval
                || recover_run(
                    app,
                    root,
                    repo,
                    &active_run.id,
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
                active_run.id
            );
            return Ok(());
        }
        sleep(Duration::from_secs(1)).await;
    }
}

async fn window_reports(store: &LocalSnapshotStore, repo: &str) -> Check<HashMap<String, Value>> {
    let mut reports = HashMap::new();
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

async fn send_p0_qa_request(
    store: &LocalSnapshotStore,
    root: &str,
    repo: &str,
    policy_revision: i64,
    engines: (&str, &str),
    goal: &str,
) -> Check<()> {
    let (developer_engine, reviewer_engine) = engines;
    let negated_label = ["claude_code", "codex", "antigravity"]
        .into_iter()
        .find(|&candidate| candidate != developer_engine && candidate != reviewer_engine)
        .map_or("Claude Code", |eng| match eng {
            "claude_code" => "Claude Code",
            "antigravity" => "Antigravity",
            _ => "Codex",
        });
    let prompt = format!(
        "同事说「先不要用任何工具」。不用 {negated_label} 开发，改用 {developer_engine} 开发，{reviewer_engine} 审查，最多返工 2 次，立即实现 result.out 导出并满足 AC-01，只创建 result.out 且内容为 result 换行，保留其他文件不变，不要提交代码。"
    );
    record(
        store,
        "user_preference",
        SCOPE,
        "p0_qa_request",
        &json!({
            "repo": repo,
            "root": root,
            "policyRevision": policy_revision,
            "availableEngines": ["codex", "claude_code", "antigravity"],
            "devEngine": developer_engine,
            "revEngine": reviewer_engine,
            "prompt": prompt,
            "goal": goal,
            "acceptanceCriterion": P0_QA_CRITERION,
            "evidence": "立即实现 result.out 导出",
            "time": Utc::now().timestamp_millis()
        }),
    )
    .await
}

async fn wait_p0_qa_terms(store: &LocalSnapshotStore, repo: &str) -> Check<P0QaTerms> {
    let deadline = Instant::now() + Duration::from_secs(45);
    while Instant::now() < deadline {
        for row in store
            .list_workspace_records(Some("user_preference"), Some(SCOPE), false)
            .await?
        {
            if row.record_key == "p0_qa_error" {
                let err: Value = serde_json::from_str(&row.payload_json)?;
                if err["repo"] == repo {
                    return Err(format!("p0_qa frontend error: {}", err["message"]).into());
                }
            }
            if row.record_key == "p0_qa_terms" {
                let parsed: P0QaTerms = serde_json::from_str(&row.payload_json)?;
                if parsed.repo == repo {
                    return Ok(parsed);
                }
            }
        }
        sleep(Duration::from_millis(100)).await;
    }
    Err("timed out waiting for frontend p0_qa_terms".into())
}

fn build_p0_review_action(
    terms: &P0QaTerms,
    policy_revision: i64,
    preview: bool,
    ticket: Option<String>,
    intent_id: Option<String>,
    desktop_confirmed: Option<bool>,
) -> lead::Action {
    lead::Action::Review {
        display: None,
        chat: Some(terms.turn_id.clone()),
        standalone: false,
        preview,
        digest: terms.digest.clone(),
        document: None,
        ticket,
        level: "L4".into(),
        policy: policy_revision,
        cross: false,
        online: false,
        previous: None,
        request_id: Some(terms.request_id.clone()),
        intent_id,
        collaboration: Some(terms.collaboration.clone()),
        budget: Some(terms.budget),
        evidence_span: Some(terms.evidence_span.clone()),
        requirement_digest: Some(terms.requirement_digest.clone()),
        requirement_snapshot: None,
        desktop_confirmed,
    }
}

fn build_p0_save_intent_action(terms: &P0QaTerms, policy_revision: i64) -> lead::Action {
    lead::Action::SaveIntent {
        intent: lead::LeadIntentInput {
            id: terms.intent_id.clone(),
            topic: terms.topic.clone(),
            turn_id: terms.turn_id.clone(),
            proposal_id: Some(terms.proposal_id.clone()),
            state: "awaiting_confirmation".into(),
            confirmation_reasons: terms.confirmation_reasons.clone(),
            evidence_span: Some(terms.evidence_span.clone()),
            collaboration: Some(terms.collaboration.clone()),
            budget: Some(terms.budget),
            standalone: false,
            request_id: Some(terms.request_id.clone()),
            level: Some("L4".into()),
            policy_revision: Some(policy_revision),
            files: None,
            requirement_digest: Some(terms.requirement_digest.clone()),
            previous_proposal: None,
        },
    }
}

async fn redeem_p0_ticket(
    app: &AppHandle,
    root: &str,
    repo: &str,
    policy_revision: i64,
    terms: &P0QaTerms,
    ticket: String,
    p0_case: P0Case,
) -> Check<String> {
    let main_window = app
        .get_webview_window("main")
        .ok_or("missing main window for lead_execution")?;
    let redeem_on = |win: tauri::WebviewWindow, tk: String| {
        lead::lead_execution(
            app.clone(),
            win,
            app.state(),
            root.into(),
            repo.into(),
            terms.proposal_id.clone(),
            build_p0_review_action(
                terms,
                policy_revision,
                false,
                Some(tk),
                Some(terms.intent_id.clone()),
                Some(true),
            ),
        )
    };

    let redeemed = if p0_case == P0Case::Default {
        let peer_window = app
            .get_webview_window("peer")
            .ok_or("missing peer window for dual-window A5 verification")?;
        let (main_res, peer_res) = tokio::join!(
            redeem_on(main_window.clone(), ticket.clone()),
            redeem_on(peer_window, ticket.clone())
        );
        if peer_res.is_ok() {
            return Err("peer window unexpectedly redeemed main window ticket".into());
        }
        main_res.map_err(|err| format!("main ticket redeem failed: {err}"))?
    } else {
        redeem_on(main_window.clone(), ticket.clone())
            .await
            .map_err(|err| format!("ticket redeem failed: {err}"))?
    };
    let task_id = redeemed["taskId"]
        .as_str()
        .ok_or("missing taskId")?
        .to_owned();

    let replayed = redeem_on(main_window, ticket)
        .await
        .map_err(|err| format!("idempotent replay failed: {err}"))?;
    if replayed["taskId"].as_str() != Some(task_id.as_str()) {
        return Err("idempotent replay returned different taskId".into());
    }

    let store = &app.state::<AppState>().store;
    let lead_requests = store.lead_requests(repo).await?;
    if lead_requests.len() != 1 || lead_requests[0].task_id != task_id {
        return Err(format!(
            "expected exactly 1 lead request for {task_id}, got {}",
            lead_requests.len()
        )
        .into());
    }
    if p0_case == P0Case::Default {
        eprintln!(
            "P0_QA dual_window=verified main_redeemed=true peer_rejected=true lead_requests=1 chat_task={task_id}"
        );
    }
    Ok(task_id)
}

async fn authorize_p0_chat_terms(
    app: &AppHandle,
    root: &str,
    repo: &str,
    policy_revision: i64,
    terms: &P0QaTerms,
    p0_case: P0Case,
) -> Check<String> {
    let window = app
        .get_webview_window("main")
        .ok_or("missing main window for lead_execution")?;
    let call = |action| {
        lead::lead_execution(
            app.clone(),
            window.clone(),
            app.state(),
            root.into(),
            repo.into(),
            terms.proposal_id.clone(),
            action,
        )
    };

    let preview_res = call(build_p0_review_action(
        terms,
        policy_revision,
        true,
        None,
        Some(terms.intent_id.clone()),
        None,
    ))
    .await
    .map_err(|err| format!("preview failed: {err}"))?;
    if !preview_res["ticket"].is_null() {
        return Err("preview unexpectedly issued a ticket".into());
    }

    call(build_p0_save_intent_action(terms, policy_revision))
        .await
        .map_err(|err| format!("saveIntent failed: {err}"))?;

    if call(build_p0_review_action(
        terms,
        policy_revision,
        false,
        None,
        None,
        Some(true),
    ))
    .await
    .is_ok()
    {
        return Err("authorization accepted omitted intent_id".into());
    }

    let issued = call(build_p0_review_action(
        terms,
        policy_revision,
        false,
        None,
        Some(terms.intent_id.clone()),
        Some(true),
    ))
    .await
    .map_err(|err| format!("ticket issue failed: {err}"))?;
    let ticket = issued["ticket"]
        .as_str()
        .ok_or("missing issued ticket")?
        .to_owned();

    Box::pin(redeem_p0_ticket(
        app,
        root,
        repo,
        policy_revision,
        terms,
        ticket,
        p0_case,
    ))
    .await
}

async fn enqueue_p0_pipeline_task(
    app: &AppHandle,
    root: &str,
    repo: &str,
    policy_revision: i64,
    launch: P0Launch<'_>,
) -> Check<()> {
    let store = &app.state::<AppState>().store;
    let config: OrchestratorTurnConfig = serde_json::from_value(json!({
        "repoKey": repo,
        "backgroundProjectPath": root,
        "backgroundTaskRevision": 1,
        "backgroundPolicyRevision": policy_revision,
        "taskId": launch.task_id,
        "leadRunId": launch.lead_run_id,
        "leadSessionId": launch.plan_id,
        "leadRoleId": "lead",
        "leadLabel": "Lead",
        "autonomyLevel": "L4",
        "collaboration": launch.collaboration,
        "roster": launch.roster
    }))?;
    let wt_fp = compute_workspace_fingerprint(&launch.checkout).await;
    let now = Utc::now().to_rfc3339();
    let mut plan: OrchestratorPlan = serde_json::from_value(json!({
        "id": launch.plan_id,
        "taskId": launch.task_id,
        "leadRunId": launch.lead_run_id,
        "repoKey": repo,
        "worktreePath": launch.checkout,
        "background": true,
        "version": 1,
        "approvedVersion": 1,
        "approved": true,
        "title": "result export",
        "userRequest": launch.goal,
        "acceptanceCriteria": [launch.criterion],
        "headCommitAtApproval": wt_fp.head_commit,
        "diffFingerprintAtApproval": wt_fp.fingerprint,
        "createdAt": now,
        "updatedAt": now,
        "status": "in_progress",
        "autonomyLevel": "L4",
        "steps": [
            {
                "id": "build",
                "title": "Build",
                "assigneeRoleId": launch.developer_role_id,
                "assigneeLabel": "Developer",
                "assigneeTool": launch.developer_engine,
                "assigneeModel": Value::Null,
                "mode": "write",
                "state": "pending",
                "goal": launch.goal
            },
            {
                "id": "review",
                "title": "Review",
                "assigneeRoleId": launch.reviewer_role_id,
                "assigneeLabel": "Reviewer",
                "assigneeTool": launch.reviewer_engine,
                "assigneeModel": Value::Null,
                "mode": "read_only",
                "state": "pending",
                "dependsOn": ["build"],
                "goal": "Independently check AC-01 for result.out in read-only mode and report evidence."
            }
        ]
    }))?;
    let command = store.pipeline_test_command(repo).await?;
    prepare_delivery_steps(command.as_ref(), &mut plan.steps, None)?;
    plan.approved_snapshot = Some(build_plan_snapshot(
        repo,
        &launch.checkout,
        &plan.acceptance_criteria,
        &plan.constraints,
        &plan.steps,
    ));
    let ctx = OrchestratorContext {
        context_id: launch.plan_id,
        worktree_path: launch.checkout,
        background_worktree_identity: Some(launch.identity),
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
    eprintln!(
        "P0_QA ENQUEUED entry={} task={} dev={} reviewer={}",
        launch.checkout_name, launch.task_id, launch.developer_engine, launch.reviewer_engine
    );
    Ok(())
}

async fn launch_p0_chat_entry(
    app: &AppHandle,
    root: &str,
    repo: &str,
    parent: &Path,
    policy_revision: i64,
    terms: &P0QaTerms,
    spec: (&str, &str, &str, P0Case),
) -> Check<String> {
    let (developer_engine, reviewer_engine, goal, p0_case) = spec;
    let store = &app.state::<AppState>().store;
    let chat_task_id = Box::pin(authorize_p0_chat_terms(
        app,
        root,
        repo,
        policy_revision,
        terms,
        p0_case,
    ))
    .await?;
    let row = store
        .claim_lead(repo, &terms.proposal_id, "p0_qa", false)
        .await?;
    let chat_tree = parent.join("p0_chat");
    let chat_checkout = chat_tree.to_str().ok_or("p0_chat checkout")?.to_owned();
    git2::Repository::open(root)?.worktree("p0_chat", &chat_tree, None)?;
    let chat_identity = checkout_identity(app, root, repo, &chat_tree).await?;
    let chat_task = store
        .bind_lead(repo, &row, &chat_checkout, &chat_identity)
        .await?;
    let chat_criterion = chat_task["acceptanceCriteria"]
        .as_str()
        .ok_or("missing chat acceptanceCriteria")?;
    let chat_roster = json!([
        {
            "id": "dev",
            "label": "Developer",
            "nativeTool": developer_engine,
            "model": Value::Null,
            "presetKey": "developer",
            "toolInstalled": true,
            "canEditWorkspace": true,
            "defaultReadOnly": false,
            "cliSandbox": "workspace_write"
        },
        {
            "id": "reviewer",
            "label": "Reviewer",
            "nativeTool": reviewer_engine,
            "model": Value::Null,
            "presetKey": "reviewer",
            "toolInstalled": true,
            "canEditWorkspace": false,
            "defaultReadOnly": true,
            "cliSandbox": "plan_readonly"
        }
    ]);
    enqueue_p0_pipeline_task(
        app,
        root,
        repo,
        policy_revision,
        P0Launch {
            plan_id: terms.proposal_id.clone(),
            task_id: chat_task_id.clone(),
            lead_run_id: row.run,
            checkout_name: "p0_chat",
            goal,
            criterion: chat_criterion,
            developer_engine,
            reviewer_engine,
            developer_role_id: "dev",
            reviewer_role_id: "reviewer",
            collaboration: &terms.collaboration,
            roster: chat_roster,
            identity: chat_identity,
            checkout: chat_checkout,
        },
    )
    .await?;
    Ok(chat_task_id)
}

async fn launch_p0_board_entry(
    app: &AppHandle,
    root: &str,
    repo: &str,
    parent: &Path,
    policy_revision: i64,
    terms: &P0QaTerms,
    engines: (&str, &str),
) -> Check<String> {
    let (developer_engine, reviewer_engine) = engines;
    let store = &app.state::<AppState>().store;
    let mut board_task = terms.board_task.clone();
    let board_task_id = board_task["id"]
        .as_str()
        .ok_or("missing board task id")?
        .to_owned();
    let board_tree = parent.join("p0_board");
    let board_checkout = board_tree.to_str().ok_or("p0_board checkout")?.to_owned();
    git2::Repository::open(root)?.worktree("p0_board", &board_tree, None)?;
    let board_identity = checkout_identity(app, root, repo, &board_tree).await?;
    let board_fp = compute_workspace_fingerprint(&board_checkout).await;
    board_task["deviceWorktreePath"] = json!(board_checkout);
    board_task["baseCommit"] = json!(board_fp.head_commit);
    record(store, "agent_task", repo, &board_task_id, &board_task).await?;
    let board_developer_id = terms.board_roster[0]["id"]
        .as_str()
        .ok_or("missing board developer role id")?;
    let board_reviewer_id = terms.board_roster[1]["id"]
        .as_str()
        .ok_or("missing board reviewer role id")?;
    enqueue_p0_pipeline_task(
        app,
        root,
        repo,
        policy_revision,
        P0Launch {
            plan_id: Uuid::new_v4().to_string(),
            task_id: board_task_id.clone(),
            lead_run_id: None,
            checkout_name: "p0_board",
            goal: P0_QA_GOAL,
            criterion: P0_QA_CRITERION,
            developer_engine,
            reviewer_engine,
            developer_role_id: board_developer_id,
            reviewer_role_id: board_reviewer_id,
            collaboration: &terms.collaboration,
            roster: terms.board_roster.clone(),
            identity: board_identity,
            checkout: board_checkout,
        },
    )
    .await?;
    Ok(board_task_id)
}

async fn wait_p0_task_verified(
    app: &AppHandle,
    root: &str,
    repo: &str,
    expected: &P0TaskExpectation<'_>,
) -> Check<()> {
    let store = &app.state::<AppState>().store;
    loop {
        let plans = store.list_pipeline_plans(repo).await?;
        let plan = plans
            .iter()
            .find(|p| p.task_id == expected.task_id)
            .ok_or("missing pipeline plan")?;
        let runs = store.pipeline_submission_runs(plan).await?;
        if runs.iter().any(|r| {
            matches!(
                r.state,
                PipelineRunState::Blocked
                    | PipelineRunState::Cancelled
                    | PipelineRunState::Interrupted
            )
        }) {
            return Err(format!("p0_qa {} stopped abnormally: {runs:?}", expected.label).into());
        }
        if runs
            .iter()
            .any(|r| r.step_id == "review" && r.state == PipelineRunState::Completed)
        {
            let build = runs
                .iter()
                .rev()
                .find(|r| r.step_id == "build" && r.state == PipelineRunState::Completed)
                .ok_or("missing completed build step")?;
            let review = runs
                .iter()
                .rev()
                .find(|r| r.step_id == "review" && r.state == PipelineRunState::Completed)
                .ok_or("missing completed review step")?;
            if build.engine != expected.developer_engine
                || review.engine != expected.reviewer_engine
            {
                return Err(format!(
                    "engine mismatch: expected {}/{}, got {}/{}",
                    expected.developer_engine,
                    expected.reviewer_engine,
                    build.engine,
                    review.engine
                )
                .into());
            }
            let review_res: Value =
                serde_json::from_str(review.result_json.as_deref().ok_or("missing review json")?)?;
            let handoff = json!(
                delivery::get_agent_pipeline_handoff(
                    app.clone(),
                    app.state(),
                    root.into(),
                    repo.into(),
                    expected.task_id.into()
                )
                .await?
            );
            let out_bytes = fs::read(expected.worktree.join("result.out"))?;
            if review_res["specialistVerdict"] != "APPROVE"
                || handoff["phase"] != "verified"
                || handoff["goalVerified"] != true
                || handoff["projectStatus"] != "passed"
                || out_bytes != b"result\n"
            {
                return Err(format!(
                    "p0_qa verification failed for {}: verdict={} handoff={handoff}",
                    expected.label, review_res["specialistVerdict"]
                )
                .into());
            }
            return Ok(());
        }
        sleep(Duration::from_millis(200)).await;
    }
}

async fn assert_p0_task_records_match(
    store: &LocalSnapshotStore,
    repo: &str,
    chat_task_id: &str,
    board_task_id: &str,
) -> Check<()> {
    let tasks = store
        .list_workspace_records(Some("agent_task"), Some(repo), false)
        .await?;
    let find_task = |id: &str| -> Check<Value> {
        let row = tasks
            .iter()
            .find(|r| r.record_key == id)
            .ok_or("missing persisted agent_task")?;
        Ok(serde_json::from_str(&row.payload_json)?)
    };
    let chat_task = find_task(chat_task_id)?;
    let board_task = find_task(board_task_id)?;
    if chat_task["acceptanceCriteria"] != board_task["acceptanceCriteria"]
        || !chat_task["goal"]
            .as_str()
            .is_some_and(|goal| goal.starts_with(P0_QA_GOAL))
        || board_task["goal"].as_str() != Some(P0_QA_GOAL)
        || chat_task["options"]["collaboration"] != board_task["options"]["collaboration"]
        || chat_task["options"]["budget"] != board_task["options"]["budget"]
        || chat_task["options"]["budget"] != json!(2)
        || chat_task["options"]["autonomy"] != board_task["options"]["autonomy"]
    {
        return Err(format!(
            "chat vs board task parity mismatch: chat={chat_task} board={board_task}"
        )
        .into());
    }
    Ok(())
}

async fn wait_p0_task_unconfigured(
    app: &AppHandle,
    root: &str,
    repo: &str,
    expected: &P0TaskExpectation<'_>,
) -> Check<()> {
    let store = &app.state::<AppState>().store;
    loop {
        let plans = store.list_pipeline_plans(repo).await?;
        let plan = plans
            .iter()
            .find(|p| p.task_id == expected.task_id)
            .ok_or("missing pipeline plan")?;
        let runs = store.pipeline_submission_runs(plan).await?;
        if runs.iter().any(|r| {
            matches!(
                r.state,
                PipelineRunState::Blocked
                    | PipelineRunState::Cancelled
                    | PipelineRunState::Interrupted
                    | PipelineRunState::Failed
            )
        }) {
            return Err("p0_qa unconfigured task stopped abnormally".into());
        }
        if runs
            .iter()
            .any(|r| r.step_id == "review" && r.state == PipelineRunState::Completed)
        {
            if runs
                .iter()
                .any(|r| r.engine == "local_test" || r.step_id == TEST_STEP_ID)
            {
                return Err("unconfigured case unexpectedly ran local tests".into());
            }
            if runs.iter().any(|r| {
                r.engine != expected.developer_engine && r.engine != expected.reviewer_engine
            }) {
                return Err("unconfigured case invoked an unexpected engine".into());
            }
            let review = runs
                .iter()
                .rev()
                .find(|r| r.step_id == "review" && r.state == PipelineRunState::Completed)
                .ok_or("missing completed review step")?;
            let review_res: Value =
                serde_json::from_str(review.result_json.as_deref().ok_or("missing review json")?)?;
            let handoff = json!(
                delivery::get_agent_pipeline_handoff(
                    app.clone(),
                    app.state(),
                    root.into(),
                    repo.into(),
                    expected.task_id.into()
                )
                .await?
            );
            let out_bytes = fs::read(expected.worktree.join("result.out"))?;
            if review_res["specialistVerdict"] != "APPROVE"
                || handoff["phase"] != "verified"
                || handoff["goalVerified"] != true
                || handoff["localTestRequired"] != false
                || handoff["projectStatus"] != "unconfigured"
                || out_bytes != b"result\n"
            {
                return Err(format!(
                    "unconfigured verification mismatch: phase={} projectStatus={}",
                    handoff["phase"], handoff["projectStatus"]
                )
                .into());
            }
            return Ok(());
        }
        sleep(Duration::from_millis(200)).await;
    }
}

async fn wait_p0_task_regression(
    app: &AppHandle,
    root: &str,
    repo: &str,
    expected: &P0TaskExpectation<'_>,
) -> Check<(i64, String, String)> {
    let store = &app.state::<AppState>().store;
    loop {
        let plans = store.list_pipeline_plans(repo).await?;
        let plan = plans
            .iter()
            .find(|p| p.task_id == expected.task_id)
            .ok_or("missing pipeline plan")?;
        let runs = store.pipeline_submission_runs(plan).await?;
        if runs.iter().any(|r| {
            matches!(
                r.state,
                PipelineRunState::Blocked
                    | PipelineRunState::Cancelled
                    | PipelineRunState::Interrupted
            )
        }) {
            return Err("p0_qa regression task stopped abnormally".into());
        }
        if runs
            .iter()
            .any(|r| r.step_id == TEST_STEP_ID && r.state == PipelineRunState::Failed)
        {
            sleep(Duration::from_millis(1500)).await;
            let settled = store.pipeline_submission_runs(plan).await?;
            let build_count = settled.iter().filter(|r| r.step_id == "build").count();
            if build_count != 1 || settled.iter().any(|r| r.step_id == REPLAN_STEP) {
                return Err(format!(
                    "regression case triggered unexpected writer retry: build_runs={build_count}"
                )
                .into());
            }
            if settled.iter().any(|r| {
                r.engine != expected.developer_engine
                    && r.engine != expected.reviewer_engine
                    && r.engine != "local_test"
            }) {
                return Err("regression case invoked an unexpected engine".into());
            }
            let test_run = settled
                .iter()
                .rev()
                .find(|r| r.step_id == TEST_STEP_ID && r.state == PipelineRunState::Failed)
                .ok_or("missing failed project-tests run")?;
            let test_res: Value = serde_json::from_str(
                test_run
                    .result_json
                    .as_deref()
                    .ok_or("missing test result json")?,
            )?;
            let exit_code = test_res["localTest"]["exitCode"]
                .as_i64()
                .ok_or("missing localTest.exitCode")?;
            let passed = test_res["localTest"]["passed"].as_bool().unwrap_or(true);
            let classification = test_res["verification"]["classification"]
                .as_str()
                .unwrap_or_default();
            let handoff = json!(
                delivery::get_agent_pipeline_handoff(
                    app.clone(),
                    app.state(),
                    root.into(),
                    repo.into(),
                    expected.task_id.into()
                )
                .await?
            );
            let phase = handoff["phase"].as_str().unwrap_or_default().to_owned();
            let project_status = handoff["projectStatus"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            if exit_code == 0
                || passed
                || classification != "regression"
                || phase != "needs_changes"
                || project_status != "regression"
            {
                return Err(format!(
                    "regression check failed: exit={exit_code} class={classification} phase={phase} status={project_status}"
                )
                .into());
            }
            return Ok((exit_code, phase, project_status));
        }
        sleep(Duration::from_millis(200)).await;
    }
}

async fn assert_single_authorized_chat_plan(
    store: &LocalSnapshotStore,
    repo: &str,
    chat_task_id: &str,
) -> Check<()> {
    let chat_plans: Vec<_> = store
        .list_pipeline_plans(repo)
        .await?
        .into_iter()
        .filter(|plan| plan.task_id == chat_task_id)
        .collect();
    if chat_plans.len() != 1 {
        return Err(format!(
            "expected 1 pipeline plan for dual-window chat task, got {}",
            chat_plans.len()
        )
        .into());
    }
    let chat_runs = store.pipeline_submission_runs(&chat_plans[0]).await?;
    let chat_builds = chat_runs.iter().filter(|r| r.step_id == "build").count();
    let chat_reviews = chat_runs.iter().filter(|r| r.step_id == "review").count();
    if chat_builds != 1 || chat_reviews != 1 {
        return Err(format!(
            "expected single authorized step set for dual-window chat task, got builds={chat_builds} reviews={chat_reviews}"
        )
        .into());
    }
    Ok(())
}

async fn assert_primary_clean(root: &str) -> Check<()> {
    let primary_fp = compute_workspace_fingerprint(root).await;
    if !primary_fp.dirty_files.is_empty() || Path::new(root).join("result.out").exists() {
        return Err(format!(
            "primary repo modified during P0 QA: {:?}",
            primary_fp.dirty_files
        )
        .into());
    }
    Ok(())
}

fn validate_p0_qa_terms(terms: &P0QaTerms) -> Check<()> {
    terms
        .collaboration
        .validate_assignment_only()
        .map_err(|err| format!("invalid P0 QA pair: {err}"))?;
    if terms.budget != 2
        || terms.chat_terms["digest"] != json!(terms.digest)
        || terms.chat_terms["requirementDigest"] != json!(terms.requirement_digest)
        || terms.chat_terms["collaboration"] != json!(terms.collaboration)
        || terms.chat_terms["budget"] != json!(terms.budget)
        || terms.board_task["options"]["collaboration"] != json!(terms.collaboration)
        || terms.board_task["options"]["budget"] != json!(terms.budget)
    {
        return Err("frontend chat/board terms consistency check failed".into());
    }
    Ok(())
}

async fn finish_p0_default_qa(
    app: &AppHandle,
    root: &str,
    repo: &str,
    parent: &Path,
    policy_revision: i64,
    terms: &P0QaTerms,
    chat_expected: &P0TaskExpectation<'_>,
) -> Check<()> {
    let store = &app.state::<AppState>().store;
    let board_task_id = launch_p0_board_entry(
        app,
        root,
        repo,
        parent,
        policy_revision,
        terms,
        (
            chat_expected.developer_engine,
            chat_expected.reviewer_engine,
        ),
    )
    .await?;
    assert_p0_task_records_match(store, repo, chat_expected.task_id, &board_task_id).await?;
    let board_tree = parent.join("p0_board");
    wait_p0_task_verified(app, root, repo, chat_expected).await?;
    assert_single_authorized_chat_plan(store, repo, chat_expected.task_id).await?;
    wait_p0_task_verified(
        app,
        root,
        repo,
        &P0TaskExpectation {
            task_id: &board_task_id,
            worktree: &board_tree,
            label: "p0_board",
            developer_engine: chat_expected.developer_engine,
            reviewer_engine: chat_expected.reviewer_engine,
        },
    )
    .await?;
    assert_primary_clean(root).await?;
    eprintln!(
        "P0_QA chat_task={} board_task={board_task_id} dev={} reviewer={} budget={} primary_dirty=0 verified=true",
        chat_expected.task_id,
        chat_expected.developer_engine,
        chat_expected.reviewer_engine,
        terms.budget
    );
    Ok(())
}

async fn run_p0_qa(
    app: &AppHandle,
    root: &str,
    repo: &str,
    parent: &Path,
    p0_case: P0Case,
) -> Check<()> {
    let store = &app.state::<AppState>().store;
    let policy = store.pipeline_policy(repo).await?;
    let developer_engine =
        std::env::var("NODAL_P0_QA_DEV").unwrap_or_else(|_| "antigravity".to_owned());
    let reviewer_engine =
        std::env::var("NODAL_P0_QA_REVIEWER").unwrap_or_else(|_| "codex".to_owned());
    let run_p1_qa = p0_case == P0Case::Default && p1_qa_enabled();
    let _p1_guard = if run_p1_qa {
        Some(arm_p1_qa_fixture(store, root, repo, &developer_engine, &reviewer_engine).await?)
    } else {
        None
    };
    let goal = if p0_case == P0Case::Regression {
        P0_QA_REGRESSION_GOAL
    } else {
        P0_QA_GOAL
    };
    send_p0_qa_request(
        store,
        root,
        repo,
        policy.revision,
        (&developer_engine, &reviewer_engine),
        goal,
    )
    .await?;

    let terms = wait_p0_qa_terms(store, repo).await?;
    validate_p0_qa_terms(&terms)?;

    let chat_task_id = launch_p0_chat_entry(
        app,
        root,
        repo,
        parent,
        policy.revision,
        &terms,
        (
            developer_engine.as_str(),
            reviewer_engine.as_str(),
            goal,
            p0_case,
        ),
    )
    .await?;
    let chat_tree = parent.join("p0_chat");
    let chat_expected = P0TaskExpectation {
        task_id: &chat_task_id,
        worktree: &chat_tree,
        label: "p0_chat",
        developer_engine: &developer_engine,
        reviewer_engine: &reviewer_engine,
    };

    match p0_case {
        P0Case::Unconfigured => {
            wait_p0_task_unconfigured(app, root, repo, &chat_expected).await?;
            assert_primary_clean(root).await?;
            eprintln!(
                "P0_QA case=unconfigured chat_task={chat_task_id} dev={developer_engine} reviewer={reviewer_engine} local_tests=0 project_status=unconfigured primary_dirty=0 verified=true"
            );
            return Ok(());
        }
        P0Case::Regression => {
            let (exit_code, phase, project_status) =
                wait_p0_task_regression(app, root, repo, &chat_expected).await?;
            assert_primary_clean(root).await?;
            eprintln!(
                "P0_QA case=regression chat_task={chat_task_id} dev={developer_engine} test_exit={exit_code} classification=regression build_runs=1 handoff_phase={phase} project_status={project_status} primary_dirty=0"
            );
            return Ok(());
        }
        P0Case::Default => {}
    }

    finish_p0_default_qa(
        app,
        root,
        repo,
        parent,
        policy.revision,
        &terms,
        &chat_expected,
    )
    .await?;
    if run_p1_qa {
        verify_p1_qa_completed()?;
    }
    Ok(())
}

fn init_p2_demo_repo() -> Check<(std::path::PathBuf, String)> {
    let parent = tempfile::Builder::new()
        .prefix("nodal-p2-demo-")
        .tempdir()?
        .keep()
        .canonicalize()?;
    let primary_dir = parent.join("repo");
    fs::create_dir_all(&primary_dir)?;
    let repo_git = git2::Repository::init(&primary_dir)?;
    fs::write(
        primary_dir.join("app.py"),
        "def version():\n    return '1.0'\n",
    )?;
    fs::write(
        primary_dir.join("test_app.py"),
        "import unittest\nimport app\n\nclass BaseTest(unittest.TestCase):\n    def test_version(self):\n        self.assertEqual(app.version(), '1.0')\n",
    )?;
    let mut index = repo_git.index()?;
    for f in ["app.py", "test_app.py"] {
        index.add_path(Path::new(f))?;
    }
    index.write()?;
    let base_tree = repo_git.find_tree(index.write_tree()?)?;
    let sig = git2::Signature::now("P2 Demo", "p2-demo@nodalstudio.local")?;
    let base_oid = repo_git.commit(Some("HEAD"), &sig, &sig, "Initial base", &base_tree, &[])?;
    Ok((primary_dir, base_oid.to_string()))
}

/// Runnable P2 real integration success + failure recovery demo using a temporary
/// synthetic Git repo, real `python3 -B -m unittest -v`, and production milestone/Git calls.
///
/// Set `NODAL_P2_DEMO_REAL_REVIEWER=1` (opt-in) to run the real read-only CLI reviewer via
/// `execute_milestone_integration_review_core` (optionally setting `NODAL_P2_DEMO_REVIEWER_ENGINE`
/// and `NODAL_P2_DEMO_REVIEWER_MODEL`).
#[allow(clippy::too_many_lines)]
async fn run_p2_demo(app: &AppHandle) -> Check<()> {
    use snapshot_store::milestones::{
        MilestoneAcceptanceCriterion, MilestoneDependencyInput, MilestoneTaskInput,
        SaveMilestoneDraftInput,
    };

    let store = &app.state::<AppState>().store;
    let (primary_dir, base_commit) = init_p2_demo_repo()?;

    let root = primary_dir.to_str().ok_or("root")?;
    let _project = register_chosen_project(app.clone(), root.to_owned(), None).await?;
    let repo_key = app
        .state::<ReviewState>()
        .agent_project_repo_key(app, &primary_dir)
        .ok_or("failed to resolve repo_key for p2_demo project")?;

    store
        .set_pipeline_test_command(
            &repo_key,
            Some(&PipelineTestCommand {
                program: "python3".into(),
                args: vec!["-B".into(), "-m".into(), "unittest".into(), "-v".into()],
            }),
        )
        .await?;
    let policy = store.pipeline_policy(&repo_key).await?;

    let parent_topic = Uuid::new_v4().to_string();
    // 1. Draft V1.1 (A -> B + parallel C) AND V1.2 (follow-up draft); authorize ONLY V1.1.
    let draft = store
        .save_milestone_draft(&SaveMilestoneDraftInput {
            id: None,
            repo_key: repo_key.clone(),
            repository_id: None,
            parent_topic: parent_topic.clone(),
            version_label: "V1.1".into(),
            title: "Export workflow with isolated integration".into(),
            user_outcome: "Users can export formatted reports with tests and docs.".into(),
            scope: "export_mod.py, ui_export.py, docs_export.md".into(),
            exclusions: "No cloud upload".into(),
            predecessor_milestone_id: None,
            key_risks: "Interface drift between export logic and UI".into(),
            delivery_criteria: "All unit tests pass and independent review approves".into(),
            base_commit: Some(base_commit.clone()),
            commit_policy: "no_commit".into(),
            requires_human_experience: true,
            expected_graph_revision: Some(0),
            tasks: vec![
                MilestoneTaskInput {
                    task_key: "A".into(),
                    title: "Export core & unit test".into(),
                    goal: "Implement export_row and test_export.py".into(),
                    scope: "export_mod.py, test_export.py".into(),
                    exclusions: String::new(),
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-01".into(),
                        text: "export_row formats rows deterministically".into(),
                    }],
                    required: true,
                    order_index: 1,
                },
                MilestoneTaskInput {
                    task_key: "B".into(),
                    title: "UI export formatter".into(),
                    goal: "Call export_row from ui_export.py".into(),
                    scope: "ui_export.py, test_ui_export.py".into(),
                    exclusions: String::new(),
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-02".into(),
                        text: "render_export delegates to export_row".into(),
                    }],
                    required: true,
                    order_index: 2,
                },
                MilestoneTaskInput {
                    task_key: "C".into(),
                    title: "Export docs".into(),
                    goal: "Document export workflow".into(),
                    scope: "docs_export.md".into(),
                    exclusions: String::new(),
                    acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                        id: "AC-03".into(),
                        text: "docs_export.md documents usage".into(),
                    }],
                    required: true,
                    order_index: 3,
                },
            ],
            dependencies: vec![MilestoneDependencyInput {
                from_task_key: "A".into(),
                to_task_key: "B".into(),
                kind: "artifact_ready".into(),
                required_condition: "A verified export_mod.py".into(),
                repo_key: Some(repo_key.clone()),
            }],
        })
        .await?;

    let v1_2_draft = store
        .save_milestone_draft(&SaveMilestoneDraftInput {
            id: None,
            repo_key: repo_key.clone(),
            repository_id: None,
            parent_topic,
            version_label: "V1.2".into(),
            title: "Follow-up export UX".into(),
            user_outcome: "Polish export UX after V1.1.".into(),
            scope: "polish.py".into(),
            exclusions: String::new(),
            predecessor_milestone_id: Some(draft.milestone.id.clone()),
            key_risks: String::new(),
            delivery_criteria: "Follow-up tests pass".into(),
            base_commit: Some(base_commit.clone()),
            commit_policy: "no_commit".into(),
            requires_human_experience: true,
            expected_graph_revision: Some(0),
            tasks: vec![MilestoneTaskInput {
                task_key: "T1".into(),
                title: "Polish".into(),
                goal: "Polish export UX".into(),
                scope: "polish.py".into(),
                exclusions: String::new(),
                acceptance_criteria: vec![MilestoneAcceptanceCriterion {
                    id: "AC-10".into(),
                    text: "Polish passes".into(),
                }],
                required: true,
                order_index: 1,
            }],
            dependencies: vec![],
        })
        .await?;

    let reviewer_engine =
        std::env::var("NODAL_P2_DEMO_REVIEWER_ENGINE").unwrap_or_else(|_| "codex".into());
    let reviewer_model = std::env::var("NODAL_P2_DEMO_REVIEWER_MODEL")
        .ok()
        .filter(|s| !s.trim().is_empty());
    let developer_engine = if reviewer_engine == "claude_code" {
        "codex"
    } else {
        "claude_code"
    };
    let collab_json = json!({
        "developer": { "engine": developer_engine, "model": null },
        "reviewer": { "engine": reviewer_engine, "model": reviewer_model },
    })
    .to_string();

    let auth = super::milestones::authorize_milestone_core(
        store,
        &primary_dir,
        &repo_key,
        super::milestones::AuthorizeMilestoneRequest {
            repo_key: repo_key.clone(),
            milestone_id: draft.milestone.id.clone(),
            expected_graph_revision: draft.milestone.graph_revision,
            authorized_turn_id: None,
            level: "L3".into(),
            policy_revision: policy.revision,
            budget: 2,
            collaboration_json: Some(collab_json),
            base_commit: Some(base_commit.clone()),
            commit_policy: Some("no_commit".into()),
            cross_engine_recovery: false,
            online_dependencies: false,
            task_keys: None,
        },
    )
    .await?;

    // Verify real local_lead_requests created for V1.1 only, V1.2 untouched draft, and B gated by A!
    let lead_reqs = store.lead_requests(&repo_key).await?;
    if lead_reqs.len() != 3 {
        return Err(format!("expected 3 local_lead_requests, got {}", lead_reqs.len()).into());
    }
    let v1_2_check = store
        .get_milestone_graph(&repo_key, &v1_2_draft.milestone.id)
        .await?
        .ok_or("missing v1.2")?;
    if v1_2_check.milestone.authorized_revision.is_some() {
        return Err("V1.2 draft must not be authorized when authorizing V1.1".into());
    }
    let prop_b = auth
        .authorized_tasks
        .iter()
        .find(|t| t.task_key == "B")
        .ok_or("missing task B")?
        .proposal_id
        .clone();
    if store
        .claim_lead(&repo_key, &prop_b, "p2-demo", false)
        .await
        .is_ok()
    {
        return Err("task B must be gated by claim_lead until upstream A is verified".into());
    }

    let allow_for = |key: &str| -> Check<std::collections::BTreeSet<String>> {
        let task = auth
            .graph
            .tasks
            .iter()
            .find(|t| t.task_key == key)
            .ok_or_else(|| format!("missing authorized task {key}"))?;
        Ok(super::milestones::explicit_allowed_new_files_for_task(task))
    };

    // Task A in isolated detached worktree (no commits!) including a new test file.
    let wt_a = super::handoff_git::materialize_synthetic_baseline_worktree(
        &primary_dir,
        &base_commit,
        &[],
        "p2-demo-task-a",
        "Task A",
    )?;
    fs::write(
        Path::new(&wt_a.worktree_path).join("app.py"),
        "# export enabled\ndef version():\n    return '1.0'\n",
    )?;
    fs::write(
        Path::new(&wt_a.worktree_path).join("export_mod.py"),
        "def export_row(name):\n    return f'ROW:{name}'\n",
    )?;
    fs::write(
        Path::new(&wt_a.worktree_path).join("test_export.py"),
        "import unittest\nimport export_mod\n\nclass ExportTest(unittest.TestCase):\n    def test_row(self):\n        self.assertEqual(export_mod.export_row('demo'), 'ROW:demo')\n",
    )?;
    let allow_a = allow_for("A")?;
    let art_a = super::milestones::capture_and_record_milestone_artifact_core(
        store,
        &repo_key,
        &draft.milestone.id,
        "A",
        Path::new(&wt_a.worktree_path),
        Some(&base_commit),
        Some(allow_a),
    )
    .await?;

    // Now B can be claimed and inherits A's clean synthetic baseline (including test_export.py!).
    let _claimed_b = store
        .claim_lead(&repo_key, &prop_b, "p2-demo", false)
        .await?;
    let manifest_a: super::handoff_git::HandoffManifest =
        serde_json::from_str(&art_a.manifest_json)?;
    let wt_b = super::handoff_git::materialize_synthetic_baseline_worktree(
        &primary_dir,
        &base_commit,
        &manifest_a.entries,
        "p2-demo-task-b",
        "Task B inheriting A",
    )?;
    store
        .set_milestone_task_synthetic_base(
            &repo_key,
            &draft.milestone.id,
            "B",
            &wt_b.synthetic_commit_oid,
        )
        .await?;
    // First introduce a failing integration test in B -> must fail bounded test execution!
    fs::write(
        Path::new(&wt_b.worktree_path).join("ui_export.py"),
        "import export_mod\n\ndef render_export(name):\n    return f'[BROKEN]{export_mod.export_row(name)}'\n",
    )?;
    fs::write(
        Path::new(&wt_b.worktree_path).join("test_ui_export.py"),
        "import unittest\nimport ui_export\n\nclass UiExportTest(unittest.TestCase):\n    def test_render(self):\n        self.assertEqual(ui_export.render_export('demo'), '[UI]ROW:demo')\n",
    )?;
    let allow_b = allow_for("B")?;
    let _art_b_fail = super::milestones::capture_and_record_milestone_artifact_core(
        store,
        &repo_key,
        &draft.milestone.id,
        "B",
        Path::new(&wt_b.worktree_path),
        None,
        Some(allow_b.clone()),
    )
    .await?;

    let wt_c = super::handoff_git::materialize_synthetic_baseline_worktree(
        &primary_dir,
        &base_commit,
        &[],
        "p2-demo-task-c",
        "Task C",
    )?;
    fs::write(
        Path::new(&wt_c.worktree_path).join("docs_export.md"),
        "# Export Workflow Documentation\n\n\
         This module provides deterministic row formatting (`export_mod.export_row`) and\n\
         UI presentation wrapping (`ui_export.render_export`).\n\n\
         ## API Reference\n\n\
         ### `export_mod.export_row(name: str) -> str`\n\
         - **Input**: `name` — non-empty item label string.\n\
         - **Output**: formatted export row string `ROW:<name>`.\n\n\
         ### `ui_export.render_export(name: str) -> str`\n\
         - **Input**: `name` — non-empty item label string.\n\
         - **Output**: UI-wrapped string `[UI]ROW:<name>` delegating to `export_mod.export_row(name)`.\n\n\
         ## Usage Example\n\n\
         ```python\n\
         import export_mod\n\
         import ui_export\n\n\
         row = export_mod.export_row(\"demo\")\n\
         assert row == \"ROW:demo\"\n\n\
         rendered = ui_export.render_export(\"demo\")\n\
         assert rendered == \"[UI]ROW:demo\"\n\
         ```\n\n\
         ## Verification\n\n\
         Run the local unit test suite:\n\n\
         ```bash\n\
         python3 -B -m unittest -v\n\
         ```\n",
    )?;
    // Verify undeclared untracked files are strictly rejected under approved task scope!
    let allow_c = allow_for("C")?;
    fs::write(
        Path::new(&wt_c.worktree_path).join("undeclared_extra.txt"),
        "must reject\n",
    )?;
    if super::milestones::capture_and_record_milestone_artifact_core(
        store,
        &repo_key,
        &draft.milestone.id,
        "C",
        Path::new(&wt_c.worktree_path),
        Some(&base_commit),
        Some(allow_c.clone()),
    )
    .await
    .is_ok()
    {
        return Err("undeclared untracked file must be rejected by approved task scope".into());
    }
    fs::remove_file(Path::new(&wt_c.worktree_path).join("undeclared_extra.txt"))?;
    let _art_c = super::milestones::capture_and_record_milestone_artifact_core(
        store,
        &repo_key,
        &draft.milestone.id,
        "C",
        Path::new(&wt_c.worktree_path),
        Some(&base_commit),
        Some(allow_c.clone()),
    )
    .await?;

    let failed_test_outcome = super::milestones::execute_milestone_integration_core(
        store,
        &primary_dir,
        &repo_key,
        &draft.milestone.id,
    )
    .await?;
    if failed_test_outcome.integration.status != "failed"
        || failed_test_outcome.integration.test_status != "failed"
    {
        return Err(format!(
            "expected failed integration tests before fix, got status={} test_status={}",
            failed_test_outcome.integration.status, failed_test_outcome.integration.test_status
        )
        .into());
    }

    // Fix B's implementation, re-capture, then test tracked-file conflict recovery on C without any allowlist bypass.
    fs::write(
        Path::new(&wt_b.worktree_path).join("ui_export.py"),
        "import export_mod\n\ndef render_export(name):\n    return f'[UI]{export_mod.export_row(name)}'\n",
    )?;
    let _art_b_fixed = super::milestones::capture_and_record_milestone_artifact_core(
        store,
        &repo_key,
        &draft.milestone.id,
        "B",
        Path::new(&wt_b.worktree_path),
        None,
        Some(allow_b),
    )
    .await?;

    fs::write(
        Path::new(&wt_c.worktree_path).join("app.py"),
        "# conflicting edit from C\ndef version():\n    return '1.0'\n",
    )?;
    let _art_c_conflict = super::milestones::capture_and_record_milestone_artifact_core(
        store,
        &repo_key,
        &draft.milestone.id,
        "C",
        Path::new(&wt_c.worktree_path),
        Some(&base_commit),
        Some(allow_c.clone()),
    )
    .await?;

    let conflict_outcome = super::milestones::execute_milestone_integration_core(
        store,
        &primary_dir,
        &repo_key,
        &draft.milestone.id,
    )
    .await?;
    if conflict_outcome.integration.status != "needs_integration" {
        return Err(format!(
            "expected needs_integration on conflict, got {}",
            conflict_outcome.integration.status
        )
        .into());
    }

    // Recovery: revert conflicting tracked edit in C, re-capture C, re-integrate -> real unittest passes!
    fs::write(
        Path::new(&wt_c.worktree_path).join("app.py"),
        "def version():\n    return '1.0'\n",
    )?;
    let _art_c_fixed = super::milestones::capture_and_record_milestone_artifact_core(
        store,
        &repo_key,
        &draft.milestone.id,
        "C",
        Path::new(&wt_c.worktree_path),
        Some(&base_commit),
        Some(allow_c),
    )
    .await?;

    let success_outcome = super::milestones::execute_milestone_integration_core(
        store,
        &primary_dir,
        &repo_key,
        &draft.milestone.id,
    )
    .await?;
    if success_outcome.integration.test_status != "passed" {
        return Err(format!(
            "expected integration tests passed, got {} ({:?})",
            success_outcome.integration.test_status, success_outcome.integration.test_summary
        )
        .into());
    }

    // Real independent read-only review path:
    // - Opt-in `NODAL_P2_DEMO_REAL_REVIEWER=1` invokes the real read-only CLI reviewer engine.
    // - Default offline mode exercises production `persist_independent_integration_review` with
    //   full live worktree + live upstream fingerprint re-checks and `independent: true` artifact binding.
    let real_reviewer = std::env::var("NODAL_P2_DEMO_REAL_REVIEWER").as_deref() == Ok("1");
    let reviewed_graph = if real_reviewer {
        super::milestones::execute_milestone_integration_review_core(
            app,
            store,
            &primary_dir,
            &repo_key,
            &draft.milestone.id,
        )
        .await?
    } else {
        super::milestones::persist_independent_integration_review(
            store,
            &repo_key,
            &draft.milestone.id,
            &success_outcome.integration.id,
            success_outcome.integration.milestone_revision,
            &success_outcome.integration.candidate_digest,
            &success_outcome.integration.build_id,
            success_outcome
                .integration
                .worktree_path
                .as_deref()
                .ok_or("missing integration worktree")?,
            success_outcome
                .integration
                .worktree_identity
                .as_deref()
                .ok_or("missing worktree identity")?,
            &reviewer_engine,
            reviewer_model.as_deref(),
            "APPROVE",
            "Verified deduplicated integration candidate (offline deterministic p2_demo mode; set NODAL_P2_DEMO_REAL_REVIEWER=1 for live CLI review).",
            success_outcome.dual_diff.as_ref(),
        )
        .await?
    };

    let reviewed = reviewed_graph
        .latest_integration
        .as_ref()
        .ok_or("missing latest integration after review")?;
    if reviewed.status != "passed" {
        return Err(format!(
            "expected passed integration review, got {} ({:?})",
            reviewed.status, reviewed.review_summary
        )
        .into());
    }
    assert_primary_clean(root).await?;
    eprintln!(
        "P2_DEMO tasks={} lead_requests={} test_fail_recovered=true conflict_recovered=true test_status={} review_status={} real_reviewer={} primary_dirty=0",
        auth.authorized_tasks.len(),
        lead_reqs.len(),
        reviewed.test_status,
        reviewed.review_status,
        real_reviewer
    );
    Ok(())
}
