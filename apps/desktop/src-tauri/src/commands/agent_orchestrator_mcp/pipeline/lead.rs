//! The desktop UI is the only caller. Deliberately absent from the MCP tool registry.
use super::{
    AppHandle, AppState, Deserialize, HashSet, LocalSnapshotStore, Manager, McpInner,
    OrchestratorContext, Path, ReviewState, Serialize, State, Uuid, Value, checkout_identity,
    compute_workspace_fingerprint, emit_change, ensure_remote_ai_allowed, json, normalize_path,
    safe_store_error, verify_project,
};
use crate::code_view::github_git::{
    CreateManagedWorktreeInput, code_review_create_managed_worktree,
};
use sha2::{Digest, Sha256};
use snapshot_store::lead_requests::{Confirmation, LeadRequest};
use std::sync::LazyLock;

static OWNER: LazyLock<String> = LazyLock::new(|| Uuid::new_v4().to_string());
const STALE: &str = "lead_changed";

// Match the canonical field order of the Zod schema used for M2 receipts.
#[derive(Deserialize, Serialize)]
struct Baseline {
    head: Option<String>,
    fingerprint: String,
}
#[derive(Deserialize, Serialize)]
struct Candidate {
    title: String,
    goal: String,
    scope: String,
    approach: String,
    evidence: String,
    checks: Vec<Check>,
    risk: String,
    delivery: String,
    decisions: String,
    focus: String,
}
#[derive(Deserialize, Serialize)]
struct Check {
    id: String,
    condition: String,
    method: String,
}

fn sha(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn validate(
    p: &Value,
    display: Option<&str>,
    digest: &str,
    document: Option<&str>,
) -> Result<Option<String>, String> {
    let baseline: Baseline =
        serde_json::from_value(p["baseline"].clone()).map_err(|_| "baseline")?;
    let body: Candidate = serde_json::from_value(p["candidate"].clone()).map_err(|_| STALE)?;
    let revision = p["revision"].as_u64().ok_or(STALE)?;
    let topic = p["topic"].as_str().ok_or(STALE)?;
    let sources = p["sources"].as_array().ok_or(STALE)?;
    let path = format!("Nodal-Plans/{topic}/v{revision:03}.md");
    let d = &p["document"];
    // Chat confirms the stored snapshot directly. A linked Docs copy, if present,
    // is still part of that snapshot and must pass all the same disk checks.
    if let Some(id) = display
        && (document.is_none()
            || p["display"]["id"] != id
            || p["display"]["digest"] != digest
            || p["display"]["document"] != json!(document))
    {
        return Err(STALE.into());
    }
    match document {
        Some(hash) if d["draft"] == false && d["path"] == path && d["digest"] == hash => (),
        None if d.is_null() => (),
        _ => return Err(STALE.into()),
    }
    let r = &p["review"];
    let bytes =
        serde_json::to_vec(&(topic, revision, sources, &baseline, &body)).map_err(|_| STALE)?;
    let mut ids = HashSet::new();
    if revision == 0
        || Uuid::parse_str(topic).is_err()
        || sources.is_empty()
        || sources
            .iter()
            .filter_map(Value::as_str)
            .collect::<HashSet<_>>()
            .len()
            != sources.len()
        || p["status"] != "passed"
        || p["digest"] != digest
        || sha(bytes) != digest
        || r["request"] != p["reviewRequest"]
        || p["request"] == r["request"]
        || r["request"].as_str().is_none()
        || r["digest"] != digest
        || r["verdict"] != "pass"
        || r["evidence"].as_str().is_none_or(|s| s.trim().is_empty())
        || r["issues"] != json!([])
        || !(1..=30).contains(&body.checks.len())
        || body.checks.iter().any(|c| {
            !ids.insert(&c.id)
                || !c.id.starts_with("AC-")
                || !(5..=7).contains(&c.id.len())
                || !c.id[3..].bytes().all(|b| b.is_ascii_digit())
                || c.condition.trim().is_empty()
                || c.method.trim().is_empty()
        })
    {
        return Err(STALE.into());
    }
    Ok(document.map(|_| path))
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Action {
    Review {
        display: Option<String>,
        chat: Option<String>,
        #[serde(default)]
        standalone: bool,
        digest: String,
        document: Option<String>,
        ticket: Option<String>,
        level: String,
        policy: i64,
        cross: bool,
        online: bool,
        previous: Option<String>,
    },
    Start {
        project: String,
        retry: bool,
    },
    Finish {
        run: String,
        waiting: bool,
    },
    Freeze,
}

pub(super) async fn requests(
    store: &LocalSnapshotStore,
    repo: &str,
) -> Result<Vec<LeadRequest>, String> {
    let mut rows = store.lead_requests(repo).await.map_err(safe_store_error)?;
    if rows.is_empty() {
        return Ok(rows);
    }
    let policy = store
        .pipeline_policy(repo)
        .await
        .map_err(safe_store_error)?;
    for row in &mut rows {
        let proof: Value = serde_json::from_str(&row.proof).map_err(|_| STALE)?;
        if row.state != "frozen" && proof["policy"] != policy.revision {
            row.state = "settings".into();
        } else if matches!(row.state.as_str(), "planning" | "waiting")
            && row.owner.as_ref() != Some(&*OWNER)
        {
            row.state = "blocked".into();
        }
    }
    Ok(rows)
}

// A new project can run in a managed worktree without touching the user's
// HEAD or index. Both halves of the ticket must resolve the same empty tree.
fn empty_base(root: &str) -> Result<String, String> {
    let repo = git2::Repository::open(root).map_err(|_| "baseline")?;
    if repo.is_bare()
        || repo.is_worktree()
        || !repo.index().map_err(|_| "baseline")?.is_empty()
        || !matches!(repo.head(), Err(e) if e.code() == git2::ErrorCode::UnbornBranch)
        || !repo
            .find_reference("HEAD")
            .map_err(|_| "baseline")?
            .symbolic_target()
            .map_err(|_| "baseline")?
            .is_some_and(|name| name.starts_with("refs/heads/"))
    {
        return Err("baseline".into());
    }
    let tree = repo
        .treebuilder(None)
        .and_then(|b| b.write())
        .and_then(|id| repo.find_tree(id))
        .map_err(|_| "baseline")?;
    let author = git2::Signature::new("Nodal Studio", "nodal@localhost", &git2::Time::new(0, 0))
        .map_err(|_| "baseline")?;
    // libgit2's is_empty also requires HEAD to match its own default branch,
    // which may differ from system Git. Check actual refs instead. Previously
    // isolated Lead worktrees at this exact empty base may coexist.
    let message = "Empty task baseline";
    let buffer = repo
        .commit_create_buffer(&author, &author, message, &tree, &[])
        .map_err(|_| "baseline")?;
    let expected =
        git2::Oid::hash_object(git2::ObjectType::Commit, &buffer).map_err(|_| "baseline")?;
    for reference in repo.references().map_err(|_| "baseline")? {
        let reference = reference.map_err(|_| "baseline")?;
        let name = reference
            .name()
            .ok()
            .and_then(|r| r.strip_prefix("refs/heads/nodal/"))
            .ok_or("baseline")?;
        if reference.target() != Some(expected)
            || name
                .strip_prefix("lead-")
                .is_none_or(|id| Uuid::parse_str(id).is_err())
            || repo
                .find_worktree(name)
                .and_then(|tree| tree.validate())
                .is_err()
        {
            return Err("baseline".into());
        }
    }
    let id = repo
        .odb()
        .and_then(|odb| odb.write(git2::ObjectType::Commit, &buffer))
        .map_err(|_| "baseline")?;
    let short = std::process::Command::new("git")
        .args(["rev-parse", "--short", &id.to_string()])
        .current_dir(root)
        .output()
        .map_err(|_| "baseline")?;
    let hash = String::from_utf8_lossy(&short.stdout).trim().to_owned();
    if !short.status.success() || hash.is_empty() || !id.to_string().starts_with(&hash) {
        return Err("baseline".into());
    }
    Ok(hash)
}

fn plan_file(path: &str) -> bool {
    let Some((topic, file)) = path
        .strip_prefix("docs/")
        .unwrap_or(path)
        .strip_prefix("Nodal-Plans/")
        .and_then(|p| p.split_once('/'))
    else {
        return false;
    };
    Uuid::parse_str(topic).is_ok()
        && file
            .strip_prefix("draft-")
            .unwrap_or(file)
            .strip_prefix('v')
            .and_then(|v| v.strip_suffix(".md"))
            .is_some_and(|n| n.len() >= 3 && n.bytes().all(|b| b.is_ascii_digit()))
}

// Only a one-turn opt-in can leave nonempty untracked files in an unborn
// repo. The index and references are still checked by empty_base.
fn isolated_input(root: &Path, path: &str, unborn: bool, standalone: bool) -> bool {
    let Ok(meta) = root.join(path).symlink_metadata() else {
        return false;
    };
    meta.is_file() && (plan_file(path) || (unborn && (standalone || meta.len() == 0)))
}

fn checked_files(
    app: &AppHandle,
    root: &str,
    p: &Value,
    path: Option<&str>,
    prior: Option<&str>,
    standalone: bool,
) -> Result<(Value, Option<String>), String> {
    let base = if let Some(path) = path {
        let d = &p["document"];
        let (absolute, text, version) =
            crate::docs::lead_document(app, d["folder"].as_str().ok_or("access")?, path)?;
        if d["version"] != version || d["digest"] != sha(&text) {
            return Err("conflict".into());
        }
        super::super::proposal_baseline(root, &absolute)
    } else {
        super::super::fingerprint::compute_workspace_fingerprint_sync(root)
    };
    if base.issue.is_some()
        || (standalone && base.head_commit.is_some())
        || (base.head_commit.is_none() && prior.is_some())
        || base.fingerprint == "unavailable"
        || p["baseline"]["head"] != json!(base.head_commit)
        || p["baseline"]["fingerprint"] != base.fingerprint
    {
        return Err("baseline".into());
    }
    // A new managed checkout starts at HEAD. Do not silently lose uncommitted source changes.
    if base
        .dirty_files
        .iter()
        .any(|f| !isolated_input(Path::new(root), f, base.head_commit.is_none(), standalone))
    {
        return Err("dirty".into());
    }
    if let Some(tree) = prior {
        let fp = super::super::fingerprint::compute_workspace_fingerprint_sync(tree);
        if fp.issue.is_some()
            || fp.head_commit != base.head_commit
            || fp.fingerprint == "unavailable"
        {
            return Err("baseline".into());
        }
        return Ok((
            json!({"fingerprint":fp.fingerprint,"files":fp.dirty_files}),
            None,
        ));
    }
    Ok((
        Value::Null,
        base.head_commit
            .is_none()
            .then(|| empty_base(root))
            .transpose()?,
    ))
}

#[tauri::command]
#[allow(clippy::too_many_lines)] // Keep receipt validation and confirmation in one command flow.
pub(crate) async fn lead_execution(
    app: AppHandle,
    window: tauri::WebviewWindow,
    app_state: State<'_, AppState>,
    project_path: String,
    repo_key: String,
    proposal: String,
    action: Action,
) -> Result<Value, String> {
    let active_root = verify_project(&app, &project_path, &repo_key)?;
    let store = &app_state.store;
    let repo = &repo_key;
    let id = &proposal;
    let result = match action {
        Action::Freeze => {
            store
                .freeze_lead(repo, id)
                .await
                .map_err(safe_store_error)?;
            Value::Null
        }
        Action::Finish { run, waiting } => {
            store
                .finish_lead(repo, id, &run, waiting)
                .await
                .map_err(safe_store_error)?;
            Value::Null
        }
        Action::Start { project, retry } => {
            ensure_remote_ai_allowed(store, None).await?;
            let row = store
                .claim_lead(repo, id, &OWNER, retry)
                .await
                .map_err(|_| STALE)?;
            match prepare(&app, store, &project_path, repo, &project, &row).await {
                Ok(task) => json!({"task":task,"run":row.run}),
                Err(err) => {
                    store
                        .finish_lead(repo, id, row.run.as_deref().ok_or(STALE)?, false)
                        .await
                        .map_err(safe_store_error)?;
                    emit_change(&app, repo);
                    return Err(err);
                }
            }
        }
        Action::Review {
            display,
            chat,
            standalone,
            digest,
            document,
            ticket,
            level,
            policy,
            cross,
            online,
            previous,
        } => {
            ensure_remote_ai_allowed(store, None).await?;
            let current = store
                .pipeline_policy(repo)
                .await
                .map_err(safe_store_error)?;
            if !matches!(level.as_str(), "L1" | "L2" | "L3" | "L4")
                || ((level != "L4" || current.rollout != "auto") && (cross || online))
                || current.revision != policy
                || current.autonomy.is_some_and(|ceiling| level > ceiling)
            {
                return Err(STALE.into());
            }
            let scope = json!([repo, project_path]).to_string();
            let row = store
                .list_workspace_records(Some("agent_proposal"), Some(&scope), false)
                .await
                .map_err(safe_store_error)?
                .into_iter()
                .find(|r| r.workspace_id == "personal" && r.record_key == proposal)
                .ok_or(STALE)?;
            let p: Value = serde_json::from_str(&row.payload_json).map_err(|_| STALE)?;
            // Only a fresh desktop chat command can authorize without the
            // advanced settings UI. Never opt into extra permissions or replace work.
            match (&chat, &display) {
                (Some(id), None)
                    if Uuid::parse_str(id).is_ok() && !cross && !online && previous.is_none() => {}
                (None, Some(_)) if !standalone => {}
                _ => return Err(STALE.into()),
            }
            if !app
                .state::<ReviewState>()
                .is_active_lead_project(&app, &active_root, repo)
            {
                return Err(STALE.into());
            }
            let path = validate(&p, display.as_deref(), &digest, document.as_deref())?;
            let prior = store
                .lead_requests(repo)
                .await
                .map_err(safe_store_error)?
                .into_iter()
                .find(|r| r.topic == p["topic"]);
            if standalone && prior.is_some() {
                return Err(STALE.into());
            }
            let tree = prior
                .as_ref()
                .and_then(|old| serde_json::from_str::<Value>(&old.task).ok())
                .and_then(|t| t["deviceWorktreePath"].as_str().map(str::to_owned));
            if let Some(t) = &tree {
                checkout_identity(&app, &project_path, repo, Path::new(t)).await?;
            }
            let root = project_path.clone();
            let handle = app.clone();
            let (checkout, empty_base) = tokio::task::spawn_blocking(move || {
                checked_files(
                    &handle,
                    &root,
                    &p,
                    path.as_deref(),
                    tree.as_deref(),
                    standalone,
                )
            })
            .await
            .map_err(|_| STALE)??;
            let proof=json!({"root":project_path,"window":window.label(),"display":display,"digest":digest,
                "document":document,"level":level,"policy":policy,"cross":cross,"online":online,"previous":previous,
                "snapshot":sha(&row.payload_json),"checkout":checkout,"chat":chat,"standalone":standalone,"emptyBase":empty_base}).to_string();
            if !app
                .state::<ReviewState>()
                .is_active_lead_project(&app, &active_root, repo)
            {
                return Err(STALE.into());
            }
            let key = store
                .authorize_lead(Confirmation {
                    repo,
                    scope: &scope,
                    proposal: id,
                    snapshot: &row.payload_json,
                    proof: &proof,
                    ticket: ticket.as_deref(),
                })
                .await
                .map_err(|_| STALE)?;
            if ticket.is_none() {
                return Ok(json!({"ticket":key,"files":checkout["files"]}));
            }
            json!({"taskId":key})
        }
    };
    emit_change(&app, repo);
    Ok(result)
}

async fn prepare(
    app: &AppHandle,
    store: &LocalSnapshotStore,
    root: &str,
    repo: &str,
    project: &str,
    row: &LeadRequest,
) -> Result<Value, String> {
    let task: Value = serde_json::from_str(&row.task).map_err(|_| STALE)?;
    let proof: Value = serde_json::from_str(&row.proof).map_err(|_| STALE)?;
    if proof["root"] != root
        || !app.state::<ReviewState>().is_active_lead_project(
            app,
            &normalize_path(Path::new(root)),
            repo,
        )
    {
        return Err(STALE.into());
    }
    let base = task["baseCommit"].as_str().ok_or("baseline")?;
    let path = if let Some(path) = task["deviceWorktreePath"].as_str() {
        path.to_owned()
    } else {
        let name = &row.task_id;
        let input = CreateManagedWorktreeInput {
            worktree_name: name.clone(),
            branch_name: Some(format!("nodal/{name}")),
            detached: false,
            base_ref: Some(base.to_owned()),
            target_sha: None,
        };
        code_review_create_managed_worktree(
            app.clone(),
            project.to_owned(),
            input,
            Some(true),
            app.state(),
        )
        .await?
        .path
    };
    let identity = checkout_identity(app, root, repo, Path::new(&path)).await?;
    let actual = compute_workspace_fingerprint(&path).await;
    if actual.head_commit.as_deref() != Some(base)
        || actual.issue.is_some()
        || actual.fingerprint == "unavailable"
        || if proof["checkout"].is_null() {
            !actual.dirty_files.is_empty()
        } else {
            proof["checkout"]["fingerprint"] != actual.fingerprint
        }
    {
        return Err("baseline".into());
    }
    store
        .bind_lead(repo, row, &path, &identity)
        .await
        .map_err(safe_store_error)
}

pub(in crate::commands::agent_orchestrator_mcp) async fn planning_checks(
    state: &McpInner,
    ctx: &OrchestratorContext,
    checks: Vec<String>,
) -> Result<Vec<String>, String> {
    let Some(id) = ctx
        .config
        .task_id
        .as_ref()
        .filter(|id| id.starts_with("lead-"))
    else {
        return Ok(checks);
    };
    let store = state.store.read().await.clone().ok_or(STALE)?;
    let row = store
        .lead_requests(&ctx.config.repo_key)
        .await
        .map_err(safe_store_error)?
        .into_iter()
        .find(|r| &r.task_id == id)
        .ok_or(STALE)?;
    if row.state != "planning"
        || row.run.is_none()
        || row.run != ctx.config.lead_run_id
        || ctx.config.background_task_revision != u64::try_from(row.task_revision).ok()
        || ctx.config.background_project_path.is_none()
    {
        return Err(STALE.into());
    }
    let task: Value = serde_json::from_str(&row.task).map_err(|_| STALE)?;
    if task["deviceWorktreePath"] != ctx.worktree_path
        || task["options"]["autonomy"] != json!(ctx.config.autonomy_level)
    {
        return Err(STALE.into());
    }
    // The model chooses steps. The ordered mandatory requirements belong to the user.
    Ok(task["acceptanceCriteria"]
        .as_str()
        .ok_or(STALE)?
        .lines()
        .map(str::to_owned)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticket_requires_the_reviewed_js_snapshot_and_correct_display() {
        let topic = "e5f2f615-9db4-40db-aed2-3c4b4b147f9b";
        // Same UTF-8 bytes and field order as JSON.stringify in lead-proposal.ts.
        let wire = r#"["e5f2f615-9db4-40db-aed2-3c4b4b147f9b",1,["turn"],{"head":"abc","fingerprint":"fp"},{"title":"首页","goal":"Login","scope":"Home","approach":"CSS","evidence":"File","checks":[{"id":"AC-01","condition":"Login","method":"Test"}],"risk":"none","delivery":"HTML","decisions":"yes","focus":"UX"}]"#;
        let data: Value = serde_json::from_str(wire).unwrap();
        let hash = sha(wire);
        let mut p = json!({"topic":topic,"revision":1,"sources":data[2],"baseline":data[3],"candidate":data[4],
            "digest":hash,"request":"author","reviewRequest":"reviewer","status":"passed",
            "review":{"request":"reviewer","verdict":"pass","issues":[],"evidence":"checked","digest":hash},
            "display":{"id":"display","digest":hash,"document":"doc"},
            "document":{"draft":false,"digest":"doc","path":format!("Nodal-Plans/{topic}/v001.md")}});
        assert!(validate(&p, Some("display"), &hash, Some("doc")).is_ok());
        assert!(validate(&p, Some("old"), &hash, Some("doc")).is_err());
        assert!(validate(&p, Some("display"), &hash, Some("other")).is_err());
        assert!(validate(&p, None, &hash, None).is_err());
        assert!(validate(&p, None, &hash, Some("doc")).is_ok());
        p.as_object_mut().unwrap().remove("document");
        assert!(validate(&p, None, &hash, None).unwrap().is_none());
        assert!(validate(&p, Some("display"), &hash, None).is_err());
        p["candidate"]["checks"][0]["method"] = json!("changed");
        assert!(validate(&p, None, &hash, None).is_err());
    }

    #[test]
    fn empty_task_has_a_reusable_base_without_committing_project_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        let repo = git2::Repository::init(&root).unwrap();
        repo.set_head("refs/heads/custom-initial-branch").unwrap();
        let path = root.to_str().unwrap();
        let base = empty_base(path).unwrap();
        assert_eq!(empty_base(path).unwrap(), base);
        assert!(repo.head().is_err());
        let name = format!("lead-{}", Uuid::new_v4());
        let tree = crate::code_view::github_git::create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                worktree_name: name.clone(),
                branch_name: Some(format!("nodal/{name}")),
                detached: false,
                base_ref: Some(base.clone()),
                target_sha: None,
            },
        )
        .unwrap();
        assert_eq!(
            super::super::super::fingerprint::compute_workspace_fingerprint_sync(&tree.path)
                .head_commit,
            Some(base.clone())
        );
        assert!(repo.head().is_err());
        assert_eq!(empty_base(path).unwrap(), base);
        repo.reference(
            "refs/heads/other",
            repo.revparse_single(&base).unwrap().id(),
            false,
            "test",
        )
        .unwrap();
        assert!(empty_base(path).is_err());
    }

    #[test]
    fn only_empty_placeholders_and_generated_documents_can_stay_behind() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::write(root.join("placeholder"), "").unwrap();
        assert!(isolated_input(root, "placeholder", true, false));
        assert!(!isolated_input(root, "placeholder", false, false));
        std::fs::write(root.join("placeholder"), "edited").unwrap();
        assert!(!isolated_input(root, "placeholder", true, false));
        assert!(isolated_input(root, "placeholder", true, true));
        assert!(!isolated_input(root, "placeholder", false, true));
        assert!(!isolated_input(root, ".", true, true));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("placeholder", root.join("link")).unwrap();
            assert!(!isolated_input(root, "link", true, true));
        }
        assert!(plan_file(&format!(
            "docs/Nodal-Plans/{}/draft-v001.md",
            Uuid::new_v4()
        )));
        assert!(!plan_file("docs/Nodal-Plans/user/notes.md"));
        assert!(!isolated_input(root, "missing", true, true));
    }

    #[test]
    fn staged_files_block_empty_task_baselines() {
        let temp = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(temp.path()).unwrap();
        std::fs::write(temp.path().join("user.txt"), "pending").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("user.txt")).unwrap();
        index.write().unwrap();
        assert!(empty_base(temp.path().to_str().unwrap()).is_err());
        assert!(repo.head().is_err());
    }
}
