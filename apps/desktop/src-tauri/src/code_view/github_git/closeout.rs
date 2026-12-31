//! Explicit, one-step-at-a-time closeout of a verified same-repository PR.
//! A preview never changes refs. Every action re-reads both GitHub and Git.
use super::{
    Oid, ReviewState, STALE, UNAVAILABLE, canonicalize_or_normalize, count_worktree_status,
    ensure_online, inspect_worktree_safety_in_repo, open_git, parse_github_remote_url,
    read_head_branch_and_sha, resolve_active_project, run_git_network_command,
    validate_git_branch_name, validate_git_remote_name, verify_managed_worktree_target,
};
use crate::{
    code_view::{managed_worktree::WORKTREE_ACTIVITY_GATE, review::normalize_local_path},
    github::{
        GitHubState, client::closeout::MergedPull, commands::verify_merged_pull,
        types::GitHubManagedWorktreeRecord,
    },
};
use git2::Repository;
use serde::{Deserialize, Serialize};
use snapshot_store::LocalSnapshotStore;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};
use tauri::State;

const VERIFY: &str = "closeout_unverified";
const CHANGED: &str = "closeout_changed";
const GIT: &str = "closeout_git";
const UNKNOWN: &str = "closeout_unknown";

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Availability {
    Ready,
    Repair,
    Done,
    Dirty,
    Occupied,
    Unverified,
    Changed,
    SyncFirst,
    WrongBranch,
    NotMerged,
    RemoveFirst,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preview {
    account: String,
    merge_sha: String,
    current_branch: String,
    current_head: String,
    local_base: String,
    remote_base: String,
    remote_head: Option<String>,
    local_head: Option<String>,
    worktree_path: Option<String>,
    binding: Option<GitHubManagedWorktreeRecord>,
    task_checkout: Option<(String, i64, String)>,
    sync: Availability,
    worktree: Availability,
    local: Availability,
    remote: Availability,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Action {
    Sync,
    Worktree,
    Repair,
    Local,
    Remote,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    project_id: String,
    repo_key: String,
    remote: String,
    pull: MergedPull,
    action: Option<Action>,
    expected: Option<Preview>,
    confirm_remote_ref: Option<String>,
}

impl Request {
    fn validate(&self) -> Result<(), String> {
        validate_git_branch_name(&self.pull.head_ref)?;
        validate_git_branch_name(&self.pull.base_ref)?;
        if validate_git_remote_name(&self.remote)? != self.remote
            || self.pull.number == 0
            || self.action.is_some() != self.expected.is_some()
        {
            return Err(VERIFY.to_owned());
        }
        if self.action == Some(Action::Remote)
            && self.confirm_remote_ref.as_deref() != Some(self.pull.head_ref.as_str())
        {
            return Err(VERIFY.to_owned());
        }
        Ok(())
    }
}

async fn git(root: &Path, args: &[&str]) -> Result<String, String> {
    // Never forward arbitrary Git output (which can contain remote URLs) to the webview.
    run_git_network_command(root, args, GIT)
        .await
        .map_err(|_| GIT.to_owned())
}

fn matches_remote(url: &str, pull: &MergedPull) -> bool {
    !url.contains(['\n', '\r'])
        && !url.starts_with("http://")
        && parse_github_remote_url(url).is_some_and(|(host, owner, repo)| {
            host.eq_ignore_ascii_case(&pull.host)
                && owner.eq_ignore_ascii_case(&pull.owner)
                && repo.eq_ignore_ascii_case(&pull.repo)
        })
}

async fn check_urls(root: &Path, request: &Request) -> Result<(), String> {
    // get-url expands insteadOf and pushInsteadOf. Reject multi-destination pushes.
    let remote = &request.remote;
    for args in [
        &["remote", "get-url", "--all", "--", remote.as_str()][..],
        &[
            "remote",
            "get-url",
            "--all",
            "--push",
            "--",
            remote.as_str(),
        ][..],
    ] {
        let url = git(root, args).await?;
        if !matches_remote(&url, &request.pull) {
            return Err("closeout_remote".to_owned());
        }
    }
    Ok(())
}

struct Refs {
    base: String,
    head: Option<String>,
}

async fn remote_refs(root: &Path, request: &Request) -> Result<Refs, String> {
    let base = format!("refs/heads/{}", request.pull.base_ref);
    let head = format!("refs/heads/{}", request.pull.head_ref);
    let refs = git(
        root,
        &["ls-remote", "--refs", "--", &request.remote, &base, &head],
    )
    .await?;
    let mut found_base = None;
    let mut found_head = None;
    for row in refs.lines() {
        let (sha, name) = row.split_once('\t').ok_or(VERIFY)?;
        if sha.len() != 40 || Oid::from_str(sha).is_err() {
            return Err(VERIFY.into());
        }
        let slot = if name == base {
            &mut found_base
        } else if name == head {
            &mut found_head
        } else {
            return Err(VERIFY.into());
        };
        if slot.replace(sha.to_owned()).is_some() {
            return Err(VERIFY.into());
        }
    }
    Ok(Refs {
        base: found_base.ok_or(VERIFY)?,
        head: found_head,
    })
}

fn ref_oid(repo: &Repository, name: &str) -> Result<Option<String>, String> {
    match repo.find_reference(&format!("refs/heads/{name}")) {
        Ok(reference) => Ok(Some(reference.target().ok_or(VERIFY)?.to_string())),
        Err(e) if e.code() == git2::ErrorCode::NotFound => Ok(None),
        Err(_) => Err(VERIFY.into()),
    }
}

fn contains(repo: &Repository, descendant: &str, ancestor: &str) -> bool {
    let (Ok(d), Ok(a)) = (Oid::from_str(descendant), Oid::from_str(ancestor)) else {
        return false;
    };
    repo.find_commit(d).is_ok() && (a == d || repo.graph_descendant_of(d, a).unwrap_or(false))
}

// Keep canonical paths for identity checks. Git for Windows cannot consume
// the verbatim prefix returned by std::fs::canonicalize as a worktree argument.
fn git_worktree_path(path: &Path) -> Result<String, String> {
    let normalized = normalize_local_path(path.to_owned());
    if !normalized.is_absolute() {
        return Err(VERIFY.into());
    }
    normalized
        .into_os_string()
        .into_string()
        .map_err(|_| VERIFY.into())
}

fn matches_recorded_path(canonical: &Path, recorded: &Path) -> bool {
    canonical == recorded || normalize_local_path(canonical.to_owned()) == recorded
}

// Git detaches HEAD during rebase and bisect but still reserves the branch.
// update-ref checks the expected oid, not whether a linked checkout needs it.
fn branch_reserved(checkout: &Repository, branch: &str) -> Result<bool, String> {
    let reference = format!("refs/heads/{branch}");
    for name in [
        "rebase-merge/head-name",
        "rebase-apply/head-name",
        "rebase-merge/update-refs",
        "BISECT_START",
    ] {
        let path = checkout.path().join(name);
        match std::fs::symlink_metadata(&path) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(meta) if meta.is_file() && meta.len() <= 256 * 1024 => {}
            _ => return Err(VERIFY.into()),
        }
        let contents = std::fs::read_to_string(path).map_err(|_| VERIFY)?;
        if contents
            .lines()
            .any(|line| line == reference || (name == "BISECT_START" && line == branch))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn linked_path(repo: &Repository, branch: &str) -> Result<Option<PathBuf>, String> {
    let mut selected = None;
    for entry in &repo.worktrees().map_err(|_| VERIFY)? {
        let name = entry.map_err(|_| VERIFY)?.ok_or(VERIFY)?;
        let worktree = repo.find_worktree(name).map_err(|_| VERIFY)?;
        let checkout = Repository::open_from_worktree(&worktree).map_err(|_| VERIFY)?;
        if branch_reserved(&checkout, branch)? {
            return Err(VERIFY.into());
        }
        if read_head_branch_and_sha(&checkout).0.as_deref() == Some(branch) {
            if selected.is_some() {
                return Err(VERIFY.into());
            }
            selected = Some(worktree.path().canonicalize().map_err(|_| VERIFY)?);
        }
    }
    Ok(selected)
}

// A missing directory alone is insufficient. Keep registrations, including a
// detached or broken checkout that Git still knows about, entirely untouched.
fn verify_removed(repo: &Repository, path: &Path, pull: &MergedPull) -> Result<(), String> {
    let root = repo.workdir().ok_or(VERIFY)?;
    let canonical = verify_managed_worktree_target(root, path)?;
    if !matches_recorded_path(&canonical, path)
        || !matches!(std::fs::symlink_metadata(path), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
        || linked_path(repo, &pull.head_ref)?.is_some()
    {
        return Err(CHANGED.into());
    }
    // libgit2 can skip incomplete registrations in Repository::worktrees().
    let registrations = match std::fs::read_dir(repo.commondir().join("worktrees")) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(VERIFY.into()),
    };
    for entry in registrations {
        let entry = entry.map_err(|_| VERIFY)?;
        let name = entry.file_name();
        let wt = repo
            .find_worktree(name.to_str().ok_or(VERIFY)?)
            .map_err(|_| VERIFY)?;
        if canonicalize_or_normalize(wt.path()) == canonical {
            return Err(CHANGED.into());
        }
    }
    Ok(())
}

// Git normally ignores generated files, empty directories, assume-unchanged
// modifications and nested repositories. Removing the checkout would not.
fn only_tracked_files(root: &Path) -> Result<(), String> {
    let repo = Repository::open(root).map_err(|_| VERIFY)?;
    if repo.state() != git2::RepositoryState::Clean
        || [
            "sequencer",
            "rebase-merge",
            "rebase-apply",
            "index.lock",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "MERGE_HEAD",
        ]
        .iter()
        .any(|name| repo.path().join(name).try_exists().unwrap_or(true))
    {
        return Err(VERIFY.into());
    }
    let index = repo.index().map_err(|_| VERIFY)?;
    let mut dirs = vec![root.to_owned()];
    let mut seen = 0;
    while let Some(dir) = dirs.pop() {
        let mut empty = true;
        for entry in std::fs::read_dir(&dir).map_err(|_| VERIFY)? {
            let entry = entry.map_err(|_| VERIFY)?;
            let path = entry.path();
            let rel = path.strip_prefix(root).map_err(|_| VERIFY)?;
            let ty = entry.file_type().map_err(|_| VERIFY)?;
            if rel == Path::new(".git") && ty.is_file() {
                continue;
            }
            empty = false;
            seen += 1;
            if seen > 100_000
                || entry
                    .file_name()
                    .as_encoded_bytes()
                    .eq_ignore_ascii_case(b".git")
            {
                return Err(VERIFY.into());
            }
            if ty.is_dir() {
                dirs.push(path);
                continue;
            }
            let tracked = index.get_path(rel, 0).ok_or(VERIFY)?;
            if !ty.is_file()
                || !matches!(tracked.mode, 0o100_644 | 0o100_755)
                || tracked.flags & 0x8000 != 0
                || tracked.flags_extended & 0x4000 != 0
            {
                return Err(VERIFY.into());
            }
        }
        if empty && dir != root {
            return Err(VERIFY.into());
        }
    }
    Ok(())
}

#[derive(Default)]
struct Activity {
    occupied: Vec<PathBuf>,
    bindings: Vec<GitHubManagedWorktreeRecord>,
    keys: HashSet<String>,
    task_checkout: Option<(String, i64, String)>,
    shared: HashSet<PathBuf>,
    ambiguous: bool,
}

impl Activity {
    fn busy(&self, path: &Path) -> bool {
        self.occupied
            .iter()
            .any(|cwd| canonicalize_or_normalize(cwd).starts_with(path))
    }

    fn worktree(
        &self,
        repo: &Repository,
        root: &Path,
        pull: &MergedPull,
    ) -> Result<Option<(PathBuf, &GitHubManagedWorktreeRecord)>, String> {
        let mut candidates = self.bindings.iter().filter(|entry| {
            self.keys.contains(&entry.external_key.to_lowercase())
                && ((entry.purpose == "develop" && entry.branch.as_ref() == Some(&pull.head_ref))
                    || (entry.purpose == "review"
                        && entry.head_sha.as_ref() == Some(&pull.head_sha)))
        });
        let linked = linked_path(repo, &pull.head_ref)?;
        let Some(binding) = candidates.next() else {
            return if linked.is_some() {
                Err(VERIFY.into())
            } else {
                Ok(None)
            };
        };
        if candidates.next().is_some() {
            return Err(VERIFY.into());
        }
        let path = verify_managed_worktree_target(root, Path::new(&binding.worktree_path))?;
        let exists = path.try_exists().map_err(|_| VERIFY)?;
        if !matches_recorded_path(&path, Path::new(&binding.worktree_path))
            || self
                .bindings
                .iter()
                .filter(|entry| canonicalize_or_normalize(Path::new(&entry.worktree_path)) == path)
                .count()
                != 1
            || (exists && binding.purpose == "develop" && linked.as_ref() != Some(&path))
            || ((!exists || binding.purpose == "review") && linked.is_some())
            || (!exists
                && self
                    .task_checkout
                    .as_ref()
                    .is_some_and(|(_, _, p)| !matches_recorded_path(&path, Path::new(p))))
        {
            return Err(VERIFY.into());
        }
        Ok(Some((path, binding)))
    }
}

fn worktree_state(
    repo: &Repository,
    activity: &Activity,
    path: &Path,
    pull: &MergedPull,
) -> Availability {
    if activity.busy(path) || activity.shared.contains(path) {
        return Availability::Occupied;
    }
    if verify_removed(repo, path, pull).is_ok() {
        return Availability::Repair;
    }
    let Ok(report) = inspect_worktree_safety_in_repo(repo, path) else {
        return Availability::Unverified;
    };
    if report.is_primary
        || !report.exists
        || report.head_sha.as_ref() != Some(&pull.head_sha)
        || report
            .branch
            .as_ref()
            .is_some_and(|branch| branch != &pull.head_ref)
    {
        return Availability::Changed;
    }
    if !report.safe_to_remove || only_tracked_files(path).is_err() {
        return Availability::Dirty;
    }
    Availability::Ready
}

fn preview(
    root: &Path,
    request: &Request,
    refs: Refs,
    merge_sha: String,
    account: String,
    activity: &Activity,
) -> Result<Preview, String> {
    let repo = Repository::open(root).map_err(|_| VERIFY)?;
    if repo.is_worktree()
        || repo.is_bare()
        || repo
            .config()
            .map_err(|_| VERIFY)?
            .get_bool(&format!("remote.{}.mirror", request.remote))
            .unwrap_or(false)
    {
        return Err(VERIFY.into());
    }
    let pull = &request.pull;
    let (Some(branch), Some(head)) = read_head_branch_and_sha(&repo) else {
        return Err(VERIFY.into());
    };
    let local_base = ref_oid(&repo, &pull.base_ref)?.ok_or("closeout_base")?;
    let local_head = ref_oid(&repo, &pull.head_ref)?;
    let sync = if branch != pull.base_ref && (branch != pull.head_ref || head != pull.head_sha) {
        Availability::WrongBranch
    } else if activity.busy(root)
        || activity.ambiguous
        || !matches!(linked_path(&repo, &pull.base_ref), Ok(None))
    {
        Availability::Occupied
    } else if repo.state() != git2::RepositoryState::Clean
        || count_worktree_status(&repo)? != (0, 0)
    {
        Availability::Dirty
    } else if head == refs.base && branch == pull.base_ref {
        Availability::Done
    } else {
        Availability::Ready
    };
    let eligible = if sync != Availability::Done {
        if sync == Availability::Ready {
            Availability::SyncFirst
        } else {
            sync
        }
    } else if !contains(&repo, &refs.base, &merge_sha)
        || !contains(&repo, &merge_sha, &pull.head_sha)
    {
        Availability::NotMerged
    } else if local_head.as_ref().is_some_and(|oid| oid != &pull.head_sha)
        || refs.head.as_ref().is_some_and(|oid| oid != &pull.head_sha)
    {
        Availability::Changed
    } else {
        Availability::Ready
    };
    let checkout = activity.worktree(&repo, root, pull);
    let worktree = match &checkout {
        Err(_) => Availability::Unverified,
        Ok(None) => Availability::Done,
        Ok(Some(_)) if eligible != Availability::Ready => eligible,
        Ok(Some((path, _))) => worktree_state(&repo, activity, path, pull),
    };
    let branch_action = if eligible != Availability::Ready {
        eligible
    } else if worktree != Availability::Done {
        Availability::RemoveFirst
    } else {
        Availability::Ready
    };
    let (path, binding) = checkout.ok().flatten().unzip();
    Ok(Preview {
        account,
        merge_sha,
        current_branch: branch,
        current_head: head,
        local_base,
        remote_base: refs.base,
        sync,
        worktree,
        task_checkout: activity.task_checkout.clone().filter(|(_, _, task_path)| {
            path.as_ref() == Some(&canonicalize_or_normalize(Path::new(task_path)))
        }),
        worktree_path: path.map(|p| p.to_string_lossy().into_owned()),
        binding: binding.cloned(),
        local: if local_head.is_some() {
            branch_action
        } else {
            Availability::Done
        },
        remote: if refs.head.is_some() {
            branch_action
        } else {
            Availability::Done
        },
        remote_head: refs.head,
        local_head,
    })
}

async fn activity(
    store: &LocalSnapshotStore,
    github: &GitHubState,
    request: &Request,
    mut occupied: Vec<PathBuf>,
) -> Result<Activity, String> {
    let repo = &request.repo_key;
    let target = &request.pull;
    let full = format!("{}/{}/{}", target.host, target.owner, target.repo).to_lowercase();
    let mut keys = HashSet::from([format!("{full}#pr:{}", target.number)]);
    let mut links = 0;
    let mut active = false;
    let mut shared = HashSet::new();
    let mut task_checkout = None;
    let tasks = store
        .list_workspace_records(Some("agent_task"), Some(repo), false)
        .await
        .map_err(|_| VERIFY)?;
    for task in tasks {
        let value: serde_json::Value =
            serde_json::from_str(&task.payload_json).map_err(|_| VERIFY)?;
        let fallback: Option<serde_json::Value> = task
            .external_ref_json
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| VERIFY)?;
        let reference = value
            .get("externalRef")
            .filter(|v| !v.is_null())
            .or(fallback.as_ref())
            .unwrap_or(&serde_json::Value::Null);
        let kind = reference["kind"].as_str().unwrap_or_default();
        let number = reference["number"].as_u64();
        let bound = reference["host"]
            .as_str()
            .is_some_and(|v| v.eq_ignore_ascii_case(&target.host))
            && reference["owner"]
                .as_str()
                .is_some_and(|v| v.eq_ignore_ascii_case(&target.owner))
            && reference["repo"]
                .as_str()
                .is_some_and(|v| v.eq_ignore_ascii_case(&target.repo))
            && ((kind == "pr" && number == Some(target.number))
                || (kind == "issue"
                    && reference["linkedPrNumber"].as_u64() == Some(target.number)));
        let done = value["stage"] == "done"
            && task.status == "resolved"
            && task.workspace_id == "personal";
        if bound {
            links += 1;
            active |= !done;
            if let Some(n) = number {
                keys.insert(format!("{full}#{kind}:{n}"));
            }
        }
        if let Some(path) = value["deviceWorktreePath"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            let normalized = canonicalize_or_normalize(Path::new(path));
            if !done {
                occupied.push(normalized);
            } else if !bound {
                shared.insert(normalized);
            } else {
                task_checkout = Some((task.id, task.version, path.to_owned()));
            }
        }
    }
    occupied.extend(
        store
            .occupied_pipeline_checkouts(repo)
            .await
            .map_err(|_| VERIFY)?
            .into_iter()
            .map(PathBuf::from),
    );
    let bindings = github.list_managed_worktrees(repo).await?;
    Ok(Activity {
        occupied,
        bindings,
        keys,
        ambiguous: links > 1 || active,
        task_checkout,
        shared,
    })
}

async fn sync(root: &Path, request: &Request, current: &Preview) -> Result<(), String> {
    let base = &request.pull.base_ref;
    // Fetch just the base commit. No implicit mappings, tags, pruning or submodules.
    git(
        root,
        &[
            "fetch",
            "--no-tags",
            "--no-prune",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--refmap=",
            "--",
            &request.remote,
            &format!("refs/heads/{base}:refs/remotes/{}/{base}", request.remote),
        ],
    )
    .await?;
    {
        let repo = Repository::open(root).map_err(|_| VERIFY)?;
        let destination = repo
            .refname_to_id(&format!("refs/remotes/{}/{base}", request.remote))
            .map_err(|_| VERIFY)?;
        if destination.to_string() != current.remote_base
            || ref_oid(&repo, base)?.as_ref() != Some(&current.local_base)
            || read_head_branch_and_sha(&repo)
                != (
                    Some(current.current_branch.clone()),
                    Some(current.current_head.clone()),
                )
            || repo.state() != git2::RepositoryState::Clean
            || count_worktree_status(&repo)? != (0, 0)
            || !contains(&repo, &current.remote_base, &current.local_base)
            || !contains(&repo, &current.remote_base, &current.merge_sha)
        {
            return Err(CHANGED.into());
        }
    }
    if current.current_branch != *base {
        git(
            root,
            &[
                "checkout",
                "--no-guess",
                "--no-overwrite-ignore",
                base,
                "--",
            ],
        )
        .await?;
    }
    {
        let repo = Repository::open(root).map_err(|_| VERIFY)?;
        if read_head_branch_and_sha(&repo) != (Some(base.clone()), Some(current.local_base.clone()))
            || count_worktree_status(&repo)? != (0, 0)
        {
            return Err(CHANGED.into());
        }
    }
    git(
        root,
        &[
            "merge",
            "--ff-only",
            "--no-autostash",
            "--no-overwrite-ignore",
            "--no-edit",
            "--",
            &current.remote_base,
        ],
    )
    .await?;
    Ok(())
}

async fn delete_remote(root: &Path, request: &Request) -> Result<(), String> {
    let name = format!("refs/heads/{}", request.pull.head_ref);
    let lease = format!("--force-with-lease={name}:{}", request.pull.head_sha);
    git(
        root,
        &[
            "push",
            "--no-follow-tags",
            "--no-recurse-submodules",
            &lease,
            "--",
            &request.remote,
            &format!(":{name}"),
        ],
    )
    .await
    .map_err(|_| UNKNOWN.to_owned())?;
    Ok(())
}

async fn execute(
    root: &Path,
    request: &Request,
    current: &Preview,
    action: Action,
) -> Result<(), String> {
    if Some(current) != request.expected.as_ref() {
        return Err(CHANGED.into());
    }
    let ready = Availability::Ready;
    match action {
        Action::Sync if current.sync == ready => sync(root, request, current).await?,
        Action::Worktree if current.worktree == ready => {
            let path = current.worktree_path.as_deref().ok_or(VERIFY)?;
            {
                let repo = Repository::open(root).map_err(|_| VERIFY)?;
                if worktree_state(&repo, &Activity::default(), Path::new(path), &request.pull)
                    != Availability::Ready
                {
                    return Err(CHANGED.into());
                }
            }
            let arg = git_worktree_path(Path::new(path))?;
            if Path::new(&arg).canonicalize().map_err(|_| VERIFY)? != Path::new(path) {
                return Err(CHANGED.into());
            }
            git(root, &["worktree", "remove", "--", &arg]).await?;
            let _ = crate::file_access::forget(Path::new(path));
        }
        Action::Repair if current.worktree == Availability::Repair => {
            let repo = Repository::open(root).map_err(|_| VERIFY)?;
            let path = Path::new(current.worktree_path.as_deref().ok_or(VERIFY)?);
            verify_removed(&repo, path, &request.pull)?;
        }
        Action::Local if current.local == ready => {
            // Verified reachable from the merge. Delete only this exact ref and oid.
            git(
                root,
                &[
                    "update-ref",
                    "--no-deref",
                    "-d",
                    &format!("refs/heads/{}", request.pull.head_ref),
                    &request.pull.head_sha,
                ],
            )
            .await?;
        }
        Action::Remote if current.remote == ready => {
            check_urls(root, request).await?;
            delete_remote(root, request).await?;
        }
        _ => return Err(CHANGED.into()),
    }
    Ok(())
}

async fn finish_worktree_removal(
    root: &Path,
    input: &Request,
    current: &Preview,
    store: &LocalSnapshotStore,
    github: &GitHubState,
) -> Result<(), String> {
    let binding = current.binding.as_ref().ok_or(VERIFY)?;
    let path = Path::new(&binding.worktree_path);
    if !github
        .list_managed_worktrees(&input.repo_key)
        .await?
        .contains(binding)
    {
        return Err(CHANGED.into());
    }
    let check_absence = || {
        let repo = Repository::open(root).map_err(|_| VERIFY)?;
        verify_removed(&repo, path, &input.pull)
    };
    check_absence()?;
    if let Some((id, version, checkout)) = &current.task_checkout {
        if !store
            .detach_completed_task_checkout(&input.repo_key, id, *version, checkout)
            .await
            .map_err(|_| UNKNOWN)?
        {
            return Err(CHANGED.into());
        }
        check_absence()?;
    }
    if !github
        .delete_matching_managed_worktree(binding)
        .await
        .map_err(|_| UNKNOWN)?
    {
        return Err(CHANGED.into());
    }
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn code_review_pr_closeout(
    input: Request,
    app: tauri::AppHandle,
    state: State<'_, ReviewState>,
    github: State<'_, GitHubState>,
    app_state: State<'_, crate::AppState>,
    cli_state: State<'_, crate::commands::agent_cli_driver::AgentCliState>,
    terminal_state: State<'_, crate::terminal::TerminalState>,
) -> Result<Option<Preview>, String> {
    input.validate()?;
    ensure_online(&app_state)?;
    let _access = github.begin_operation().await?;
    let project = resolve_active_project(&state, &input.project_id)?;
    if !state.matches_agent_project(&app, &project.root, &input.repo_key) {
        return Err(STALE.into());
    }
    let root = {
        let repo = open_git(&project.directory()?, &project.root)?;
        if repo.is_worktree() || repo.is_bare() {
            return Err(VERIFY.into());
        }
        project.root.canonicalize().map_err(|_| UNAVAILABLE)?
    };
    let (account, merge) = verify_merged_pull(&github, &input.pull).await?;
    check_urls(&root, &input).await?;
    let refs = remote_refs(&root, &input).await?;
    // Serialize local destructive operations with agent and terminal startup.
    let _gate = if input.action.is_some() {
        Some(WORKTREE_ACTIVITY_GATE.lock().await)
    } else {
        None
    };
    let mut occupied = cli_state.active_worktree_paths();
    occupied.extend(terminal_state.active_session_cwds());
    let activity = activity(&app_state.store, &github, &input, occupied).await?;
    let input = std::sync::Arc::new(input);
    let request = input.clone();
    let dir = root.clone();
    let current = tokio::task::spawn_blocking(move || {
        preview(&dir, &request, refs, merge, account.id, &activity)
    })
    .await
    .map_err(|_| UNAVAILABLE)??;
    let Some(action) = input.action else {
        return Ok(Some(current));
    };
    ensure_online(&app_state)?;
    resolve_active_project(&state, &input.project_id)?.directory()?;
    execute(&root, &input, &current, action).await?;
    if matches!(action, Action::Worktree | Action::Repair) {
        finish_worktree_removal(&root, &input, &current, &app_state.store, &github).await?;
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[cfg(windows)]
    #[test]
    fn worktree_arguments_drop_only_the_windows_verbatim_prefix() {
        for (canonical, argument) in [
            (r"\\?\C:\Users\demo\工作树 1", r"C:\Users\demo\工作树 1"),
            (r"\\?\UNC\server\share\task", r"\\server\share\task"),
        ] {
            let path = Path::new(canonical);
            assert_eq!(git_worktree_path(path).unwrap(), argument);
            assert!(matches_recorded_path(path, Path::new(argument)));
            assert!(matches_recorded_path(path, path));
            assert!(!matches_recorded_path(path, Path::new(r"C:\other\task")));
        }
    }

    fn run(root: &Path, args: &[&str]) -> String {
        let result = std::process::Command::new("git")
            .current_dir(root)
            .args([
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{args:?} {}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout).unwrap().trim().to_owned()
    }

    fn setup(strategy: &str) -> (tempfile::TempDir, PathBuf, Request, String) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap().join("work");
        fs::create_dir(&root).unwrap();
        run(&root, &["init", "--initial-branch=main"]);
        run(&root, &["init", "--bare", "../upstream"]);
        run(&root, &["remote", "add", "origin", "../upstream"]);
        fs::write(root.join(".gitignore"), "output\n").unwrap();
        run(&root, &["add", "."]);
        run(&root, &["commit", "-m", "base"]);
        let base = run(&root, &["rev-parse", "HEAD"]);
        run(&root, &["checkout", "-b", "feature"]);
        fs::write(root.join("example"), "a\n").unwrap();
        run(&root, &["add", "."]);
        run(&root, &["commit", "-m", "feature"]);
        let head_sha = run(&root, &["rev-parse", "HEAD"]);
        run(&root, &["checkout", "main"]);
        if strategy == "merge" {
            run(&root, &["merge", "--no-ff", "feature", "-m", "merge"]);
        } else if strategy == "squash" {
            run(&root, &["merge", "--squash", "feature"]);
            run(&root, &["commit", "-m", "squashed"]);
        } else {
            run(&root, &["commit", "--allow-empty", "-m", "another"]);
            run(&root, &["cherry-pick", &head_sha]);
        }
        let merged = run(&root, &["rev-parse", "HEAD"]);
        run(&root, &["push", "origin", "feature", "main"]);
        run(&root, &["checkout", "feature"]);
        run(&root, &["update-ref", "refs/heads/main", &base]);
        let request = Request {
            project_id: "work".to_owned(),
            repo_key: "test".to_owned(),
            remote: "origin".to_owned(),
            pull: MergedPull {
                host: "github.com".into(),
                owner: "team".into(),
                repo: "demo".into(),
                account_id: None,
                head_sha,
                head_ref: "feature".into(),
                base_ref: "main".into(),
                number: 9,
            },
            action: None,
            expected: None,
            confirm_remote_ref: None,
        };
        (tmp, root, request, merged)
    }

    async fn inspect(root: &Path, request: &Request, merged: &str, activity: &Activity) -> Preview {
        preview(
            root,
            request,
            remote_refs(root, request).await.unwrap(),
            merged.to_owned(),
            "test".to_owned(),
            activity,
        )
        .unwrap()
    }

    async fn checked_out(strategy: &str) -> (tempfile::TempDir, PathBuf, Request, String) {
        let (tmp, root, mut request, merged) = setup(strategy);
        let current = inspect(&root, &request, &merged, &Activity::default()).await;
        assert_eq!(current.local, Availability::SyncFirst);
        request.expected = Some(current.clone());
        execute(&root, &request, &current, Action::Sync)
            .await
            .unwrap();
        assert_eq!(run(&root, &["rev-parse", "HEAD"]), merged);
        assert_eq!(run(&root, &["branch", "--show-current"]), "main");
        (tmp, root, request, merged)
    }

    #[tokio::test]
    async fn sync_then_remove_only_reachable_unchanged_heads() {
        let (_tmp, root, mut request, merged) = checked_out("merge").await;
        let current = inspect(&root, &request, &merged, &Activity::default()).await;
        assert_eq!(current.local, Availability::Ready);
        assert!(
            execute(&root, &request, &current, Action::Local)
                .await
                .is_err()
        );
        request.expected = Some(current.clone());
        execute(&root, &request, &current, Action::Local)
            .await
            .unwrap();
        request.action = Some(Action::Remote);
        assert!(request.validate().is_err());
        request.confirm_remote_ref = Some("feature".into());
        request.validate().unwrap();
        delete_remote(&root, &request).await.unwrap();
        let next = inspect(&root, &request, &merged, &Activity::default()).await;
        assert_eq!(next.local, Availability::Done);
        assert_eq!(next.remote, Availability::Done);
    }

    #[tokio::test]
    async fn closeout_preserves_branch_reserved_by_a_paused_rebase() {
        let (_tmp, root, request, merged) = checked_out("merge").await;
        let path = root.parent().unwrap().join("unmanaged");
        run(
            &root,
            &[
                "worktree",
                "add",
                &git_worktree_path(&path).unwrap(),
                "feature",
            ],
        );
        let paused = std::process::Command::new("git")
            .current_dir(&path)
            .args([
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "rebase",
                "--force-rebase",
                "--exec",
                "false",
                "HEAD~1",
            ])
            .output()
            .unwrap();
        assert!(!paused.status.success());
        assert_eq!(run(&path, &["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD");
        let dir = Repository::open(&path).unwrap();
        assert_eq!(
            fs::read_to_string(dir.path().join("rebase-merge/head-name"))
                .unwrap()
                .trim(),
            "refs/heads/feature"
        );
        let state = inspect(&root, &request, &merged, &Activity::default()).await;
        assert_ne!(state.local, Availability::Ready);
        assert_ne!(state.remote, Availability::Ready);
    }

    #[tokio::test]
    async fn retains_rewritten_and_squashed_heads() {
        for mode in ["squash", "rebase"] {
            let (_tmp, root, request, merged) = checked_out(mode).await;
            let current = inspect(&root, &request, &merged, &Activity::default()).await;
            assert_eq!(current.remote, Availability::NotMerged);
            assert_eq!(current.local, Availability::NotMerged);
        }
    }

    #[tokio::test]
    async fn lease_rejects_a_new_remote_commit_and_checks_actual_push_urls() {
        let (_tmp, root, request, merged) = checked_out("merge").await;
        run(&root, &["push", "origin", "HEAD:feature"]);
        assert!(delete_remote(&root, &request).await.is_err());
        let current = inspect(&root, &request, &merged, &Activity::default()).await;
        assert_eq!(current.remote_head, Some(merged));
        assert_eq!(current.remote, Availability::Changed);
        run(
            &root,
            &[
                "remote",
                "set-url",
                "origin",
                "https://github.com/team/demo.git",
            ],
        );
        check_urls(&root, &request).await.unwrap();
        run(
            &root,
            &[
                "remote",
                "set-url",
                "--push",
                "origin",
                "git@github.com:team/other.git",
            ],
        );
        assert!(check_urls(&root, &request).await.is_err());
        run(
            &root,
            &[
                "remote",
                "set-url",
                "--push",
                "--add",
                "origin",
                "git@github.com:team/demo.git",
            ],
        );
        assert!(check_urls(&root, &request).await.is_err());
    }

    fn develop_binding(path: &Path) -> GitHubManagedWorktreeRecord {
        GitHubManagedWorktreeRecord {
            repo_key: "test".into(),
            external_key: "github.com/team/demo#pr:9".into(),
            worktree_path: path.display().to_string(),
            branch: Some("feature".into()),
            purpose: "develop".into(),
            head_sha: None,
            updated_at: String::new(),
        }
    }

    #[tokio::test]
    async fn repair_retries_only_the_interrupted_metadata_step() {
        let (tmp, root, mut request, merged) = checked_out("merge").await;
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let github = GitHubState::new(tmp.path());
        let path = super::super::managed_worktrees_root(&root)
            .unwrap()
            .join("task");
        run(
            &root,
            &[
                "worktree",
                "add",
                &git_worktree_path(&path).unwrap(),
                "feature",
            ],
        );
        let mut binding = github
            .record_managed_worktree(develop_binding(Path::new(
                &git_worktree_path(&path).unwrap(),
            )))
            .await
            .unwrap();
        let task = snapshot_store::UpsertWorkspaceRecord {
            id: None, entity_type: "agent_task".into(), scope_key: request.repo_key.clone(),
            record_key: "task".into(), workspace_id: None, owner_id: None, visibility: None,
            status: Some("resolved".into()), external_ref_json: None,
            payload_json: serde_json::json!({
                "stage":"done", "deviceWorktreePath":path,
                "externalRef":{"kind":"pr","number":9,"host":"github.com","owner":"team","repo":"demo"}
            }).to_string(),
        };
        store.upsert_workspace_record(&task).await.unwrap();
        let active = activity(&store, &github, &request, vec![]).await.unwrap();
        let current = inspect(&root, &request, &merged, &active).await;
        request.expected = Some(current.clone());
        execute(&root, &request, &current, Action::Worktree)
            .await
            .unwrap();
        assert!(!path.exists());

        // Git succeeded, but a newer task revision wins the first conditional write.
        store.upsert_workspace_record(&task).await.unwrap();
        assert!(
            finish_worktree_removal(&root, &request, &current, &store, &github)
                .await
                .is_err()
        );
        let stale = activity(&store, &github, &request, vec![]).await.unwrap();
        let retry = inspect(&root, &request, &merged, &stale).await;
        assert_eq!(retry.worktree, Availability::Repair);
        assert_eq!(retry.local, Availability::RemoveFirst);
        assert!(
            execute(&root, &request, &retry, Action::Repair)
                .await
                .is_err()
        );
        request.expected = Some(retry.clone());
        assert!(
            execute(&root, &request, &retry, Action::Worktree)
                .await
                .is_err()
        );
        execute(&root, &request, &retry, Action::Repair)
            .await
            .unwrap();

        // Interruption between stores: task detached, binding not yet deleted.
        let (id, version, checkout) = retry.task_checkout.as_ref().unwrap();
        assert!(
            store
                .detach_completed_task_checkout(&request.repo_key, id, *version, checkout)
                .await
                .unwrap()
        );
        let old = binding.clone();
        binding.updated_at = "2026-12-30T00:00:00Z".into();
        github.record_managed_worktree(binding).await.unwrap();
        assert!(!github.delete_matching_managed_worktree(&old).await.unwrap());
        let partial = activity(&store, &github, &request, vec![]).await.unwrap();
        let last = inspect(&root, &request, &merged, &partial).await;
        assert_eq!(last.worktree, Availability::Repair);
        assert!(last.task_checkout.is_none());
        assert!(
            execute(&root, &request, &last, Action::Repair)
                .await
                .is_err()
        );
        request.expected = Some(last.clone());
        execute(&root, &request, &last, Action::Repair)
            .await
            .unwrap();
        finish_worktree_removal(&root, &request, &last, &store, &github)
            .await
            .unwrap();
        let cleared = activity(&store, &github, &request, vec![]).await.unwrap();
        let next = inspect(&root, &request, &merged, &cleared).await;
        assert_eq!(next.worktree, Availability::Done);
        assert_eq!(next.local, Availability::Ready);
        assert_eq!(next.remote, Availability::Ready);
        assert!(
            execute(&root, &request, &next, Action::Repair)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn repair_rejects_a_registered_reoccupied_or_recreated_worktree() {
        let (_tmp, root, mut request, merged) = checked_out("merge").await;
        let path = super::super::managed_worktrees_root(&root)
            .unwrap()
            .join("review");
        let mut active = Activity::default();
        active.keys.insert("pr".into());
        active.bindings.push(GitHubManagedWorktreeRecord {
            repo_key: request.repo_key.clone(),
            external_key: "pr".into(),
            worktree_path: path.display().to_string(),
            branch: None,
            purpose: "review".into(),
            head_sha: Some(request.pull.head_sha.clone()),
            updated_at: String::new(),
        });
        let name = git_worktree_path(&path).unwrap();
        run(&root, &["worktree", "add", "--detach", &name, "feature"]);
        let moved = path.with_file_name("moved");
        fs::rename(&path, &moved).unwrap();
        assert_ne!(
            inspect(&root, &request, &merged, &active).await.worktree,
            Availability::Repair
        );
        fs::rename(&moved, &path).unwrap();
        run(&root, &["worktree", "remove", &name]);
        active.shared.insert(path.clone());
        assert_eq!(
            inspect(&root, &request, &merged, &active).await.worktree,
            Availability::Occupied
        );
        active.shared.clear();
        let retry = inspect(&root, &request, &merged, &active).await;
        assert_eq!(retry.worktree, Availability::Repair);
        request.expected = Some(retry.clone());
        run(
            &root,
            &[
                "worktree",
                "add",
                &git_worktree_path(&moved).unwrap(),
                "feature",
            ],
        );
        assert!(
            execute(&root, &request, &retry, Action::Repair)
                .await
                .is_err()
        );
        run(
            &root,
            &["worktree", "remove", &git_worktree_path(&moved).unwrap()],
        );
        fs::create_dir(&path).unwrap();
        fs::write(path.join("notes"), "keep").unwrap();
        assert!(
            execute(&root, &request, &retry, Action::Repair)
                .await
                .is_err()
        );
        assert_eq!(fs::read_to_string(path.join("notes")).unwrap(), "keep");
    }

    #[tokio::test]
    async fn keeps_dirty_ignored_nested_unmanaged_and_occupied_worktrees() {
        let (_tmp, root, mut request, merged) = checked_out("merge").await;
        let path = super::super::managed_worktrees_root(&root)
            .unwrap()
            .join("task");
        run(
            &root,
            &[
                "worktree",
                "add",
                &git_worktree_path(&path).unwrap(),
                "feature",
            ],
        );
        let mut activity = Activity::default();
        let state = inspect(&root, &request, &merged, &activity).await;
        assert_eq!(state.worktree, Availability::Unverified);
        assert_eq!(state.local, Availability::RemoveFirst);
        let binding = develop_binding(&path);
        activity.keys.insert(binding.external_key.clone());
        activity.bindings.push(binding);
        let clean = inspect(&root, &request, &merged, &activity).await;
        assert_eq!(clean.worktree, Availability::Ready);
        activity.occupied.push(path.clone());
        assert_eq!(
            inspect(&root, &request, &merged, &activity).await.worktree,
            Availability::Occupied
        );
        activity.occupied.clear();
        let marker = Repository::open(&path)
            .unwrap()
            .path()
            .join("CHERRY_PICK_HEAD");
        fs::write(&marker, format!("{}\n", request.pull.head_sha)).unwrap();
        assert_eq!(
            inspect(&root, &request, &merged, &activity).await.worktree,
            Availability::Dirty
        );
        fs::remove_file(marker).unwrap();
        let output = path.join("output");
        fs::write(&output, "ignored").unwrap();
        request.expected = Some(clean.clone());
        assert!(
            execute(&root, &request, &clean, Action::Worktree)
                .await
                .is_err()
        );
        assert_eq!(fs::read_to_string(&output).unwrap(), "ignored");
        fs::remove_file(&output).unwrap();
        run(&path, &["init", "output"]);
        assert_eq!(
            inspect(&root, &request, &merged, &activity).await.worktree,
            Availability::Dirty
        );
        fs::rename(&output, root.parent().unwrap().join("backup")).unwrap();
        fs::write(path.join("example"), "modified").unwrap();
        assert_eq!(
            inspect(&root, &request, &merged, &activity).await.worktree,
            Availability::Dirty
        );
        // Restore Git's checkout bytes, including CRLF when core.autocrlf is enabled.
        run(&path, &["restore", "--worktree", "--", "example"]);
        let fresh = inspect(&root, &request, &merged, &activity).await;
        assert_eq!(fresh, clean);
        execute(&root, &request, &fresh, Action::Worktree)
            .await
            .unwrap();
        assert!(!path.exists());
    }
}
