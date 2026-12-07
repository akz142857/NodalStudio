//! Pure `git2` managed worktree primitives and 0-Token 3-Check Worktree Hygiene.
//!
//! Unifies managed worktree creation, safety inspection, and cleanup across Code Review
//! and the Multi-Agent Orchestrator without duplicating Git safety invariants.
//!
//! Three-check hygiene verification aggregates:
//! 1. Git working-tree & push safety (`WorktreeSafetyReport`)
//! 2. Live Agent CLI subprocess occupancy (`AgentCliState::active_worktree_paths`)
//! 3. Live embedded terminal PTY CWD occupancy (`TerminalState::active_session_cwds`)

#![cfg_attr(
    feature = "mac-app-store",
    allow(dead_code, unused_variables, clippy::unused_async)
)]

#[cfg(any(test, not(feature = "mac-app-store")))]
use std::collections::HashSet;
#[cfg(any(test, not(feature = "mac-app-store")))]
use std::path::{Path, PathBuf};

#[cfg(any(test, not(feature = "mac-app-store")))]
use git2::{Delta, DiffOptions, Oid, Patch, RepositoryOpenFlags};
use serde::{Deserialize, Serialize};
use tauri::State;

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) use super::github_git::{
    CreateManagedWorktreeInput, canonicalize_or_normalize, create_managed_worktree_in_repo,
    inspect_worktree_safety_in_repo, managed_worktrees_root, open_primary_repo,
    read_head_branch_and_sha, remove_managed_worktree_in_repo, resolve_commit,
    resolve_managed_root_for_lookup, sanitize_worktree_name,
};
use super::worktree_bootstrap::WorktreeBootstrapSummary;
use crate::commands::agent_cli_driver::AgentCliState;
use crate::terminal::TerminalState;

#[cfg(any(test, not(feature = "mac-app-store")))]
const MIN_COMPARE_CANDIDATES: usize = 2;
#[cfg(any(test, not(feature = "mac-app-store")))]
const MAX_COMPARE_CANDIDATES: usize = 3;
#[cfg(any(test, not(feature = "mac-app-store")))]
const MAX_COMPARE_DIFF_FILES: usize = 50;

// Serialize the occupancy check and removal with local process startup.
#[cfg(not(feature = "mac-app-store"))]
pub(crate) static WORKTREE_ACTIVITY_GATE: tokio::sync::Mutex<()> =
    tokio::sync::Mutex::const_new(());

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedWorktreeHygieneEntry {
    pub name: String,
    pub path: String,
    pub branch: Option<String>,
    pub head_sha: Option<String>,
    pub exists: bool,
    pub dirty_files: usize,
    pub untracked_files: usize,
    pub unpushed_commits: usize,
    pub active_cli_sessions: usize,
    pub active_terminal_sessions: usize,
    pub safe_to_clean: bool,
    pub needs_attention: bool,
    pub block_reasons: Vec<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedWorktreeHygieneSummary {
    pub repo_root: String,
    pub managed_root: String,
    pub entries: Vec<ManagedWorktreeHygieneEntry>,
    pub cleanable_count: usize,
    pub warning_count: usize,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn path_is_inside_or_equal(candidate: &Path, root: &Path) -> bool {
    let norm_cand = canonicalize_or_normalize(candidate);
    let norm_root = canonicalize_or_normalize(root);
    norm_cand == norm_root || norm_cand.starts_with(&norm_root)
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn build_hygiene_entry(
    name: &str,
    report: super::github_git::WorktreeSafetyReport,
    wt_path: &Path,
    active_workspace_dir: &Path,
    active_cli_paths: &[PathBuf],
    active_terminal_cwds: &[PathBuf],
) -> ManagedWorktreeHygieneEntry {
    let is_active_workspace = wt_path == active_workspace_dir;
    let active_cli_sessions = active_cli_paths
        .iter()
        .filter(|p| path_is_inside_or_equal(p, wt_path))
        .count();
    let active_terminal_sessions = active_terminal_cwds
        .iter()
        .filter(|cwd| path_is_inside_or_equal(cwd, wt_path))
        .count();

    let mut block_reasons = Vec::new();
    if is_active_workspace {
        block_reasons.push("active_workspace".to_string());
    }
    if !report.exists && !report.safe_to_remove && report.head_sha.is_none() {
        block_reasons.push("unverified_head".to_string());
    }
    if report.dirty_files > 0 {
        block_reasons.push("dirty_files".to_string());
    }
    if report.untracked_files > 0 {
        block_reasons.push("untracked_files".to_string());
    }
    if report.unpushed_commits > 0 {
        block_reasons.push("unpushed_commits".to_string());
    }
    if active_cli_sessions > 0 {
        block_reasons.push("active_cli_session".to_string());
    }
    if active_terminal_sessions > 0 {
        block_reasons.push("active_terminal_session".to_string());
    }

    let safe_to_clean = !is_active_workspace
        && report.safe_to_remove
        && active_cli_sessions == 0
        && active_terminal_sessions == 0;
    let has_git_warning =
        report.dirty_files > 0 || report.untracked_files > 0 || report.unpushed_commits > 0;
    let needs_attention = has_git_warning || !report.exists;

    ManagedWorktreeHygieneEntry {
        name: name.to_string(),
        path: report.path,
        branch: report.branch,
        head_sha: report.head_sha,
        exists: report.exists,
        dirty_files: report.dirty_files,
        untracked_files: report.untracked_files,
        unpushed_commits: report.unpushed_commits,
        active_cli_sessions,
        active_terminal_sessions,
        safe_to_clean,
        needs_attention,
        block_reasons,
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn inspect_managed_worktree_hygiene_in_repo(
    repo_path: &Path,
    active_cli_paths: &[PathBuf],
    active_terminal_cwds: &[PathBuf],
) -> Result<ManagedWorktreeHygieneSummary, String> {
    let repo =
        git2::Repository::discover(repo_path).map_err(|err| format!("git_open_failed::{err}"))?;
    let (primary_repo, primary_root, _) = open_primary_repo(&repo)?;
    let managed_root = managed_worktrees_root(&primary_root)?;
    let Some(norm_managed_root) = resolve_managed_root_for_lookup(&primary_root) else {
        return Ok(ManagedWorktreeHygieneSummary {
            repo_root: primary_root.to_string_lossy().into_owned(),
            managed_root: managed_root.to_string_lossy().into_owned(),
            entries: Vec::new(),
            cleanable_count: 0,
            warning_count: 0,
        });
    };
    let active_workspace_dir = repo.workdir().map_or_else(
        || canonicalize_or_normalize(repo_path),
        canonicalize_or_normalize,
    );

    let wt_names = primary_repo
        .worktrees()
        .map_err(|err| format!("worktree_list_failed::{err}"))?;

    let mut entries = Vec::new();
    for raw_name in &wt_names {
        let Ok(Some(name)) = raw_name else {
            continue;
        };
        let Ok(wt) = primary_repo.find_worktree(name) else {
            continue;
        };
        let wt_path = canonicalize_or_normalize(wt.path());
        if wt_path == primary_root || !wt_path.starts_with(&norm_managed_root) {
            continue;
        }
        let Ok(report) = inspect_worktree_safety_in_repo(&primary_repo, &wt_path) else {
            continue;
        };
        if report.is_primary {
            continue;
        }

        entries.push(build_hygiene_entry(
            name,
            report,
            &wt_path,
            &active_workspace_dir,
            active_cli_paths,
            active_terminal_cwds,
        ));
    }

    entries.sort_by(|a, b| a.name.cmp(&b.name));
    let cleanable_count = entries.iter().filter(|e| e.safe_to_clean).count();
    let warning_count = entries.iter().filter(|e| e.needs_attention).count();

    Ok(ManagedWorktreeHygieneSummary {
        repo_root: primary_root.to_string_lossy().into_owned(),
        managed_root: managed_root.to_string_lossy().into_owned(),
        entries,
        cleanable_count,
        warning_count,
    })
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn cleanup_managed_worktree_checked(
    repo_path: &Path,
    worktree_path: &Path,
    active_cli_paths: &[PathBuf],
    active_terminal_cwds: &[PathBuf],
    force: bool,
) -> Result<(), String> {
    let repo =
        git2::Repository::discover(repo_path).map_err(|err| format!("git_open_failed::{err}"))?;
    remove_idle_managed_worktree(
        &repo,
        worktree_path,
        active_cli_paths,
        active_terminal_cwds,
        force,
    )
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(super) fn remove_idle_managed_worktree(
    repo: &git2::Repository,
    worktree_path: &Path,
    active_cli_paths: &[PathBuf],
    active_terminal_cwds: &[PathBuf],
    force: bool,
) -> Result<(), String> {
    let target = canonicalize_or_normalize(worktree_path);
    if active_cli_paths
        .iter()
        .any(|p| path_is_inside_or_equal(p, &target))
    {
        return Err(
            "worktree_in_use_cli::Cannot remove worktree while an agent CLI session is running inside it."
                .to_string(),
        );
    }
    if active_terminal_cwds
        .iter()
        .any(|cwd| path_is_inside_or_equal(cwd, &target))
    {
        return Err(
            "worktree_in_use_terminal::Cannot remove worktree while an embedded terminal session is open inside it."
                .to_string(),
        );
    }

    remove_managed_worktree_in_repo(repo, worktree_path, force)
}

/// 0-Token 3-check managed worktree hygiene audit for a repository.
#[tauri::command]
pub(crate) async fn list_managed_worktree_hygiene(
    repo_path: String,
    cli_state: State<'_, AgentCliState>,
    terminal_state: State<'_, TerminalState>,
) -> Result<ManagedWorktreeHygieneSummary, String> {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (repo_path, cli_state, terminal_state);
        Ok(ManagedWorktreeHygieneSummary {
            repo_root: String::new(),
            managed_root: String::new(),
            entries: Vec::new(),
            cleanable_count: 0,
            warning_count: 0,
        })
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let trimmed = repo_path.trim().to_string();
        if trimmed.is_empty() || !Path::new(&trimmed).is_dir() {
            return Err("invalid_input::A valid Git repository path is required.".into());
        }
        let active_cli_paths = cli_state.active_worktree_paths();
        let active_terminal_sessions = terminal_state.snapshot_active_sessions();
        tokio::task::spawn_blocking(move || {
            let active_terminal_cwds =
                TerminalState::resolve_session_cwds(&active_terminal_sessions);
            inspect_managed_worktree_hygiene_in_repo(
                Path::new(&trimmed),
                &active_cli_paths,
                &active_terminal_cwds,
            )
        })
        .await
        .map_err(|_| "internal::Worktree hygiene task failed.".to_string())?
    }
}

/// Save a detached managed Worktree HEAD as a local branch without switching workspaces.
#[tauri::command]
pub(crate) async fn preserve_managed_worktree_head(
    repo_path: String,
    worktree_path: String,
    expected_head: String,
) -> Result<String, String> {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (repo_path, worktree_path, expected_head);
        Err(
            "sandbox_restricted::Managed Worktrees are unavailable in the Mac App Store edition."
                .into(),
        )
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let repo_trimmed = repo_path.trim().to_string();
        let wt_trimmed = worktree_path.trim().to_string();
        let head_trimmed = expected_head.trim().to_string();
        if repo_trimmed.is_empty() || wt_trimmed.is_empty() || head_trimmed.is_empty() {
            return Err(
                "invalid_input::Repository path, worktree path, and expected HEAD are required."
                    .into(),
            );
        }
        let gate = WORKTREE_ACTIVITY_GATE.lock().await;
        tokio::task::spawn_blocking(move || {
            let _gate = gate;
            let repo = git2::Repository::discover(Path::new(&repo_trimmed))
                .map_err(|err| format!("git_open_failed::{err}"))?;
            super::github_git::preserve_managed_worktree_head_in_repo(
                &repo,
                Path::new(&wt_trimmed),
                &head_trimmed,
            )
        })
        .await
        .map_err(|_| "internal::Worktree preservation task failed.".to_string())?
    }
}

/// Safe manual cleanup of a managed worktree with live 3-check occupancy enforcement.
#[tauri::command]
pub(crate) async fn cleanup_managed_worktree(
    repo_path: String,
    worktree_path: String,
    force: bool,
    cli_state: State<'_, AgentCliState>,
    terminal_state: State<'_, TerminalState>,
) -> Result<(), String> {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (repo_path, worktree_path, force, cli_state, terminal_state);
        Err(
            "sandbox_restricted::Managed worktree cleanup is unavailable in the Mac App Store edition."
                .into(),
        )
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let repo_trimmed = repo_path.trim().to_string();
        let wt_trimmed = worktree_path.trim().to_string();
        if repo_trimmed.is_empty() || wt_trimmed.is_empty() {
            return Err("invalid_input::Repository path and worktree path are required.".into());
        }
        let gate = WORKTREE_ACTIVITY_GATE.lock().await;
        let active_cli_paths = cli_state.active_worktree_paths();
        let active_terminal_sessions = terminal_state.snapshot_active_sessions();
        tokio::task::spawn_blocking(move || {
            let _gate = gate;
            let active_terminal_cwds =
                TerminalState::resolve_session_cwds(&active_terminal_sessions);
            cleanup_managed_worktree_checked(
                Path::new(&repo_trimmed),
                Path::new(&wt_trimmed),
                &active_cli_paths,
                &active_terminal_cwds,
                force,
            )
        })
        .await
        .map_err(|_| "internal::Worktree cleanup task failed.".to_string())?
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompareCandidateSpec {
    pub id: String,
    pub label: String,
    pub branch_suffix: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateCompareWorktreesInput {
    pub repo_path: String,
    pub run_slug: String,
    pub base_ref: Option<String>,
    pub candidates: Vec<CompareCandidateSpec>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompareCandidateWorktree {
    pub id: String,
    pub label: String,
    pub path: String,
    pub name: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub reused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bootstrap: Option<WorktreeBootstrapSummary>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompareWorktreesResult {
    pub repo_root: String,
    pub base_commit_sha: String,
    pub base_branch: Option<String>,
    pub candidates: Vec<CompareCandidateWorktree>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompareDiffFileStat {
    pub path: String,
    pub status: String,
    pub additions: usize,
    pub deletions: usize,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompareWorktreeDiffEntry {
    pub worktree_path: String,
    pub exists: bool,
    pub branch: Option<String>,
    pub head_commit: Option<String>,
    pub commits_ahead: usize,
    pub changed_files: usize,
    pub additions: usize,
    pub deletions: usize,
    pub files: Vec<CompareDiffFileStat>,
    pub active_cli_sessions: usize,
    pub active_terminal_sessions: usize,
    pub safe_to_clean: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_lines)]
pub(crate) fn create_compare_worktrees_in_repo(
    input: &CreateCompareWorktreesInput,
) -> Result<CompareWorktreesResult, String> {
    if input.candidates.len() < MIN_COMPARE_CANDIDATES
        || input.candidates.len() > MAX_COMPARE_CANDIDATES
    {
        return Err(format!(
            "invalid_input::Parallel compare requires between {MIN_COMPARE_CANDIDATES} and {MAX_COMPARE_CANDIDATES} candidates."
        ));
    }

    let repo_trimmed = input.repo_path.trim();
    if repo_trimmed.is_empty() || !Path::new(repo_trimmed).is_dir() {
        return Err("invalid_input::A valid Git repository path is required.".into());
    }
    let safe_slug = sanitize_worktree_name(&input.run_slug)?;

    let mut seen_suffixes = HashSet::new();
    let mut normalized_candidates = Vec::with_capacity(input.candidates.len());
    for candidate in &input.candidates {
        let safe_suffix = sanitize_worktree_name(&candidate.branch_suffix)?;
        if !seen_suffixes.insert(safe_suffix.clone()) {
            return Err(format!(
                "invalid_input::Duplicate compare candidate branch suffix '{safe_suffix}'."
            ));
        }
        let id = candidate.id.trim().to_owned();
        if id.is_empty() {
            return Err("invalid_input::Candidate id is required.".into());
        }
        let label = candidate.label.trim().to_owned();
        normalized_candidates.push((
            id,
            if label.is_empty() {
                safe_suffix.clone()
            } else {
                label
            },
            safe_suffix,
        ));
    }

    let repo = git2::Repository::discover(repo_trimmed)
        .map_err(|err| format!("git_open_failed::{err}"))?;
    let (primary_repo, primary_root, _) = open_primary_repo(&repo)?;
    let managed_root = managed_worktrees_root(&primary_root)?;
    let (base_branch, _) = read_head_branch_and_sha(&primary_repo);
    let base_commit = if let Some(base_ref) = input
        .base_ref
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        resolve_commit(&primary_repo, base_ref)?
    } else {
        primary_repo
            .head()
            .and_then(|head| head.peel_to_commit())
            .map_err(|err| format!("git_head_unavailable::{err}"))?
    };
    let base_commit_sha = base_commit.id().to_string();

    // Pre-validate every candidate worktree name and branch before creating any of them so
    // a later conflict or length violation never leaves earlier branches behind, and so an
    // existing compare branch at an older commit can never silently violate base_commit_sha pinning.
    let mut planned_candidates: Vec<(String, String, String, String)> =
        Vec::with_capacity(normalized_candidates.len());
    for (id, label, safe_suffix) in normalized_candidates {
        let worktree_name = sanitize_worktree_name(&format!("compare-{safe_slug}-{safe_suffix}"))?;
        let branch_name = format!("compare/{safe_slug}/{safe_suffix}");
        if primary_repo
            .find_branch(&branch_name, git2::BranchType::Local)
            .is_ok()
        {
            return Err(format!(
                "compare_branch_exists::Compare branch '{branch_name}' already exists."
            ));
        }
        if managed_root.join(&worktree_name).exists() {
            return Err(format!(
                "compare_worktree_exists::Compare worktree '{worktree_name}' already exists."
            ));
        }
        planned_candidates.push((id, label, worktree_name, branch_name));
    }

    let mut created_paths: Vec<PathBuf> = Vec::new();
    let mut created_branches: Vec<String> = Vec::new();
    let mut results: Vec<CompareCandidateWorktree> = Vec::with_capacity(planned_candidates.len());

    for (id, label, worktree_name, branch_name) in planned_candidates {
        let wt_input = CreateManagedWorktreeInput {
            worktree_name,
            branch_name: Some(branch_name.clone()),
            base_ref: None,
            target_sha: Some(base_commit_sha.clone()),
            detached: false,
        };
        match create_managed_worktree_in_repo(&primary_repo, &wt_input) {
            Ok(created) => {
                if !created.reused {
                    created_paths.push(PathBuf::from(&created.path));
                    created_branches.push(branch_name);
                }
                results.push(CompareCandidateWorktree {
                    id,
                    label,
                    path: created.path,
                    name: created.name,
                    branch: created.branch,
                    head: created.head,
                    reused: created.reused,
                    bootstrap: created.bootstrap,
                });
            }
            Err(err) => {
                for created_path in &created_paths {
                    let _ = remove_managed_worktree_in_repo(&primary_repo, created_path, true);
                }
                for branch in &created_branches {
                    if let Ok(mut b) = primary_repo.find_branch(branch, git2::BranchType::Local) {
                        let _ = b.delete();
                    }
                }
                return Err(err);
            }
        }
    }

    Ok(CompareWorktreesResult {
        repo_root: primary_root.to_string_lossy().into_owned(),
        base_commit_sha,
        base_branch,
        candidates: results,
    })
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn delta_status_code(status: Delta) -> &'static str {
    match status {
        Delta::Added | Delta::Untracked => "A",
        Delta::Deleted => "D",
        Delta::Renamed => "R",
        Delta::Copied => "C",
        Delta::Typechange => "T",
        _ => "M",
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[allow(clippy::too_many_lines)]
pub(crate) fn inspect_compare_worktrees_diff_in_repo(
    repo_path: &Path,
    base_commit_sha: &str,
    worktree_paths: &[PathBuf],
    active_cli_paths: &[PathBuf],
    active_terminal_cwds: &[PathBuf],
) -> Result<Vec<CompareWorktreeDiffEntry>, String> {
    let repo =
        git2::Repository::discover(repo_path).map_err(|err| format!("git_open_failed::{err}"))?;
    let (primary_repo, primary_root, _) = open_primary_repo(&repo)?;
    let managed_root = resolve_managed_root_for_lookup(&primary_root);
    let base_oid = Oid::from_str(base_commit_sha.trim())
        .map_err(|err| format!("invalid_git_ref::Invalid base commit SHA: {err}"))?;
    primary_repo
        .find_commit(base_oid)
        .map_err(|err| format!("git_ref_not_found::{err}"))?;

    let mut entries = Vec::with_capacity(worktree_paths.len());
    for wt_path in worktree_paths {
        let canonical = canonicalize_or_normalize(wt_path);
        let active_cli_sessions = active_cli_paths
            .iter()
            .filter(|p| path_is_inside_or_equal(p, &canonical))
            .count();
        let active_terminal_sessions = active_terminal_cwds
            .iter()
            .filter(|cwd| path_is_inside_or_equal(cwd, &canonical))
            .count();

        let is_managed_child = canonical
            .parent()
            .is_some_and(|parent| managed_root.as_deref() == Some(parent));
        if !is_managed_child {
            entries.push(CompareWorktreeDiffEntry {
                worktree_path: wt_path.to_string_lossy().into_owned(),
                exists: wt_path.is_dir(),
                branch: None,
                head_commit: None,
                commits_ahead: 0,
                changed_files: 0,
                additions: 0,
                deletions: 0,
                files: Vec::new(),
                active_cli_sessions,
                active_terminal_sessions,
                safe_to_clean: false,
                error: Some(
                    "invalid_worktree_path::Worktree path is outside this repository's managed worktrees root."
                        .to_owned(),
                ),
            });
            continue;
        }

        if !wt_path.is_dir() {
            entries.push(CompareWorktreeDiffEntry {
                worktree_path: wt_path.to_string_lossy().into_owned(),
                exists: false,
                branch: None,
                head_commit: None,
                commits_ahead: 0,
                changed_files: 0,
                additions: 0,
                deletions: 0,
                files: Vec::new(),
                active_cli_sessions,
                active_terminal_sessions,
                safe_to_clean: active_cli_sessions == 0 && active_terminal_sessions == 0,
                error: None,
            });
            continue;
        }

        let safety = match inspect_worktree_safety_in_repo(&primary_repo, wt_path) {
            Ok(rep) if !rep.is_primary => rep,
            Ok(_) => {
                entries.push(CompareWorktreeDiffEntry {
                    worktree_path: canonical.to_string_lossy().into_owned(),
                    exists: true,
                    branch: None,
                    head_commit: None,
                    commits_ahead: 0,
                    changed_files: 0,
                    additions: 0,
                    deletions: 0,
                    files: Vec::new(),
                    active_cli_sessions,
                    active_terminal_sessions,
                    safe_to_clean: false,
                    error: Some(
                        "invalid_worktree_path::Primary repository cannot be inspected as a compare worktree."
                            .to_owned(),
                    ),
                });
                continue;
            }
            Err(err) => {
                entries.push(CompareWorktreeDiffEntry {
                    worktree_path: canonical.to_string_lossy().into_owned(),
                    exists: true,
                    branch: None,
                    head_commit: None,
                    commits_ahead: 0,
                    changed_files: 0,
                    additions: 0,
                    deletions: 0,
                    files: Vec::new(),
                    active_cli_sessions,
                    active_terminal_sessions,
                    safe_to_clean: false,
                    error: Some(err),
                });
                continue;
            }
        };
        let safe_to_clean =
            safety.safe_to_remove && active_cli_sessions == 0 && active_terminal_sessions == 0;

        let wt_repo = match git2::Repository::open_ext(
            &canonical,
            RepositoryOpenFlags::NO_SEARCH,
            &[] as &[&std::ffi::OsStr],
        ) {
            Ok(r) => r,
            Err(err) => {
                entries.push(CompareWorktreeDiffEntry {
                    worktree_path: canonical.to_string_lossy().into_owned(),
                    exists: true,
                    branch: None,
                    head_commit: None,
                    commits_ahead: 0,
                    changed_files: 0,
                    additions: 0,
                    deletions: 0,
                    files: Vec::new(),
                    active_cli_sessions,
                    active_terminal_sessions,
                    safe_to_clean: false,
                    error: Some(format!("worktree_open_failed::{err}")),
                });
                continue;
            }
        };

        let (branch, head_commit) = read_head_branch_and_sha(&wt_repo);
        let commits_ahead = head_commit
            .as_deref()
            .and_then(|sha| Oid::from_str(sha).ok())
            .filter(|oid| *oid != base_oid)
            .and_then(|head_oid| wt_repo.graph_ahead_behind(head_oid, base_oid).ok())
            .map_or(0, |(ahead, _)| ahead);

        let wt_base_tree = match wt_repo
            .find_commit(base_oid)
            .and_then(|commit| commit.tree())
        {
            Ok(tree) => tree,
            Err(err) => {
                entries.push(CompareWorktreeDiffEntry {
                    worktree_path: canonical.to_string_lossy().into_owned(),
                    exists: true,
                    branch,
                    head_commit,
                    commits_ahead,
                    changed_files: 0,
                    additions: 0,
                    deletions: 0,
                    files: Vec::new(),
                    active_cli_sessions,
                    active_terminal_sessions,
                    safe_to_clean,
                    error: Some(format!("git_tree_failed::{err}")),
                });
                continue;
            }
        };

        let mut diff_opts = DiffOptions::new();
        diff_opts
            .include_untracked(true)
            .recurse_untracked_dirs(true)
            .show_untracked_content(true);

        let diff = match wt_repo
            .diff_tree_to_workdir_with_index(Some(&wt_base_tree), Some(&mut diff_opts))
        {
            Ok(d) => d,
            Err(err) => {
                entries.push(CompareWorktreeDiffEntry {
                    worktree_path: canonical.to_string_lossy().into_owned(),
                    exists: true,
                    branch,
                    head_commit,
                    commits_ahead,
                    changed_files: 0,
                    additions: 0,
                    deletions: 0,
                    files: Vec::new(),
                    active_cli_sessions,
                    active_terminal_sessions,
                    safe_to_clean,
                    error: Some(format!("git_diff_failed::{err}")),
                });
                continue;
            }
        };

        let changed_files = diff.deltas().len();
        let mut total_additions = 0usize;
        let mut total_deletions = 0usize;
        let mut files = Vec::new();

        for idx in 0..changed_files {
            let Some(delta) = diff.get_delta(idx) else {
                continue;
            };
            let path = delta
                .new_file()
                .path()
                .or_else(|| delta.old_file().path())
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            let status = delta_status_code(delta.status()).to_owned();
            let (file_adds, file_dels) = Patch::from_diff(&diff, idx)
                .ok()
                .flatten()
                .and_then(|patch| patch.line_stats().ok())
                .map_or((0, 0), |(_, adds, dels)| (adds, dels));
            total_additions = total_additions.saturating_add(file_adds);
            total_deletions = total_deletions.saturating_add(file_dels);
            if files.len() < MAX_COMPARE_DIFF_FILES {
                files.push(CompareDiffFileStat {
                    path,
                    status,
                    additions: file_adds,
                    deletions: file_dels,
                });
            }
        }

        entries.push(CompareWorktreeDiffEntry {
            worktree_path: canonical.to_string_lossy().into_owned(),
            exists: true,
            branch,
            head_commit,
            commits_ahead,
            changed_files,
            additions: total_additions,
            deletions: total_deletions,
            files,
            active_cli_sessions,
            active_terminal_sessions,
            safe_to_clean,
            error: None,
        });
    }

    Ok(entries)
}

/// Creates 2-3 isolated managed worktrees pinned to the exact same base commit SHA for parallel comparison.
#[tauri::command]
pub(crate) async fn create_compare_worktrees(
    input: CreateCompareWorktreesInput,
) -> Result<CompareWorktreesResult, String> {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = input;
        Err(
            "sandbox_restricted::Parallel compare worktrees are unavailable in the Mac App Store edition."
                .into(),
        )
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        tokio::task::spawn_blocking(move || create_compare_worktrees_in_repo(&input))
            .await
            .map_err(|_| "internal::Compare worktree creation task failed.".to_string())?
    }
}

/// Computes pure `git2` diff stats for parallel compare candidate worktrees relative to a locked base commit.
#[tauri::command]
pub(crate) async fn inspect_compare_worktrees_diff(
    repo_path: String,
    base_commit_sha: String,
    worktree_paths: Vec<String>,
    cli_state: State<'_, AgentCliState>,
    terminal_state: State<'_, TerminalState>,
) -> Result<Vec<CompareWorktreeDiffEntry>, String> {
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (
            repo_path,
            base_commit_sha,
            worktree_paths,
            cli_state,
            terminal_state,
        );
        Ok(Vec::new())
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let repo_trimmed = repo_path.trim().to_string();
        if repo_trimmed.is_empty() || !Path::new(&repo_trimmed).is_dir() {
            return Err("invalid_input::A valid Git repository path is required.".into());
        }
        let active_cli_paths = cli_state.active_worktree_paths();
        let active_terminal_sessions = terminal_state.snapshot_active_sessions();
        let targets: Vec<PathBuf> = worktree_paths.into_iter().map(PathBuf::from).collect();
        tokio::task::spawn_blocking(move || {
            let active_terminal_cwds =
                TerminalState::resolve_session_cwds(&active_terminal_sessions);
            inspect_compare_worktrees_diff_in_repo(
                Path::new(&repo_trimmed),
                &base_commit_sha,
                &targets,
                &active_cli_paths,
                &active_terminal_cwds,
            )
        })
        .await
        .map_err(|_| "internal::Compare worktree diff task failed.".to_string())?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init_temp_git_repo() -> (tempfile::TempDir, PathBuf) {
        let parent = tempfile::tempdir().unwrap();
        let repo_dir = parent.path().join("demo-repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let repo = git2::Repository::init(&repo_dir).unwrap();
        std::fs::write(repo_dir.join("README.md"), "# Demo\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("README.md")).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "Initial commit", &tree, &[])
            .unwrap();
        (parent, repo_dir)
    }

    #[test]
    fn preserve_detached_head_before_pruning_missing_worktree() {
        let (_parent, repo_dir) = init_temp_git_repo();
        let repo = git2::Repository::open(&repo_dir).unwrap();
        let created = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                worktree_name: "pr-293-review".into(),
                branch_name: None,
                base_ref: Some("HEAD".into()),
                target_sha: None,
                detached: true,
            },
        )
        .unwrap();
        let path = Path::new(&created.path);
        let detached = git2::Repository::open(path).unwrap();
        let parent = detached.head().unwrap().peel_to_commit().unwrap();
        let tree = parent.tree().unwrap();
        let signature = git2::Signature::now("Test", "test@example.com").unwrap();
        let oid = detached
            .commit(
                Some("HEAD"),
                &signature,
                &signature,
                "Review revision",
                &tree,
                &[&parent],
            )
            .unwrap();
        let unique = inspect_managed_worktree_hygiene_in_repo(&repo_dir, &[], &[]).unwrap();
        assert_eq!(unique.warning_count, 1);
        assert_eq!(unique.entries[0].head_sha, Some(oid.to_string()));

        std::fs::remove_dir_all(path).unwrap();
        let missing = inspect_managed_worktree_hygiene_in_repo(&repo_dir, &[], &[]).unwrap();
        assert!(!missing.entries[0].exists);
        assert!(!missing.entries[0].safe_to_clean);
        assert_eq!(missing.entries[0].unpushed_commits, 1);
        assert!(cleanup_managed_worktree_checked(&repo_dir, path, &[], &[], true).is_err());

        let preserve = super::super::github_git::preserve_managed_worktree_head_in_repo;
        assert!(preserve(&repo, path, &parent.id().to_string()).is_err());
        let branch = preserve(&repo, path, &oid.to_string()).unwrap();
        assert_eq!(preserve(&repo, path, &oid.to_string()).unwrap(), branch);
        assert!(
            inspect_managed_worktree_hygiene_in_repo(&repo_dir, &[], &[])
                .unwrap()
                .entries[0]
                .safe_to_clean
        );

        cleanup_managed_worktree_checked(&repo_dir, path, &[], &[], false).unwrap();
        assert_eq!(
            repo.find_reference(&format!("refs/heads/{branch}"))
                .unwrap()
                .target(),
            Some(oid)
        );
        assert!(
            inspect_managed_worktree_hygiene_in_repo(&repo_dir, &[], &[])
                .unwrap()
                .entries
                .is_empty()
        );
    }

    #[test]
    fn preserves_detached_commits_when_managed_root_is_missing() {
        let (_parent, repo_dir) = init_temp_git_repo();
        let repo = git2::Repository::open(&repo_dir).unwrap();

        let detached = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                worktree_name: "pr-501-review".into(),
                branch_name: None,
                base_ref: Some("HEAD".into()),
                target_sha: None,
                detached: true,
            },
        )
        .unwrap();
        let detached_path = PathBuf::from(&detached.path);
        let detached_repo = git2::Repository::open(&detached_path).unwrap();
        let parent = detached_repo.head().unwrap().peel_to_commit().unwrap();
        let tree = parent.tree().unwrap();
        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        let oid = detached_repo
            .commit(
                Some("HEAD"),
                &sig,
                &sig,
                "Unpreserved review commit",
                &tree,
                &[&parent],
            )
            .unwrap();
        // Delete the entire managed root directory.
        std::fs::remove_dir_all(detached_path.parent().unwrap()).unwrap();

        // Recreating the same worktree name must not silently prune unpreserved detached commits.
        let recreate = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                worktree_name: "pr-501-review".into(),
                branch_name: None,
                base_ref: Some("HEAD".into()),
                target_sha: None,
                detached: true,
            },
        );
        assert!(
            recreate
                .unwrap_err()
                .starts_with("worktree_head_unverified::")
        );

        // Preserving and removing must succeed even though `.nodalstudio-worktrees/<repo>` no longer exists.
        let branch = super::super::github_git::preserve_managed_worktree_head_in_repo(
            &repo,
            &detached_path,
            &oid.to_string(),
        )
        .unwrap();
        assert_eq!(
            repo.find_reference(&format!("refs/heads/{branch}"))
                .unwrap()
                .target(),
            Some(oid)
        );
        cleanup_managed_worktree_checked(&repo_dir, &detached_path, &[], &[], false).unwrap();
        assert!(repo.worktrees().unwrap().is_empty());
    }

    #[test]
    fn prunes_missing_worktree_whose_branch_was_deleted() {
        let (_parent, repo_dir) = init_temp_git_repo();
        let repo = git2::Repository::open(&repo_dir).unwrap();

        let branch_wt = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                worktree_name: "stale-branch-wt".into(),
                branch_name: Some("feat/stale-cleanup".into()),
                base_ref: Some("HEAD".into()),
                target_sha: None,
                detached: false,
            },
        )
        .unwrap();
        let branch_wt_path = PathBuf::from(&branch_wt.path);
        std::fs::remove_dir_all(&branch_wt_path).unwrap();
        repo.find_reference("refs/heads/feat/stale-cleanup")
            .unwrap()
            .delete()
            .unwrap();
        let stale_summary = inspect_managed_worktree_hygiene_in_repo(&repo_dir, &[], &[]).unwrap();
        assert_eq!(stale_summary.entries.len(), 1);
        assert!(stale_summary.entries[0].safe_to_clean);
        cleanup_managed_worktree_checked(&repo_dir, &branch_wt_path, &[], &[], false).unwrap();
        assert!(repo.worktrees().unwrap().is_empty());
    }

    #[test]
    fn requires_force_to_prune_missing_worktree_with_corrupt_head() {
        let (_parent, repo_dir) = init_temp_git_repo();
        let repo = git2::Repository::open(&repo_dir).unwrap();

        let corrupt_wt = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                worktree_name: "corrupt-head-wt".into(),
                branch_name: None,
                base_ref: Some("HEAD".into()),
                target_sha: None,
                detached: true,
            },
        )
        .unwrap();
        let corrupt_wt_path = PathBuf::from(&corrupt_wt.path);
        std::fs::remove_dir_all(&corrupt_wt_path).unwrap();
        std::fs::write(
            repo.commondir()
                .join("worktrees")
                .join("corrupt-head-wt")
                .join("HEAD"),
            "not-a-valid-oid\n",
        )
        .unwrap();
        assert!(
            cleanup_managed_worktree_checked(&repo_dir, &corrupt_wt_path, &[], &[], false).is_err()
        );
        cleanup_managed_worktree_checked(&repo_dir, &corrupt_wt_path, &[], &[], true).unwrap();
        assert!(
            inspect_managed_worktree_hygiene_in_repo(&repo_dir, &[], &[])
                .unwrap()
                .entries
                .is_empty()
        );
    }

    #[test]
    fn three_check_hygiene_blocks_active_cli_terminal_and_dirty_worktrees() {
        let (_parent, repo_dir) = init_temp_git_repo();
        let repo = git2::Repository::open(&repo_dir).unwrap();

        assert!(sanitize_worktree_name("agent/bad").is_err());
        assert_eq!(sanitize_worktree_name("task-42").unwrap(), "task-42");

        let created = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                worktree_name: "agent-task-1".into(),
                branch_name: Some("agent/task-1".into()),
                base_ref: Some("HEAD".into()),
                target_sha: None,
                detached: false,
            },
        )
        .unwrap();
        let wt_path = PathBuf::from(&created.path);

        // 1. Clean & unoccupied -> safe_to_clean == true, cleanable_count == 1, warning_count == 0
        let clean = inspect_managed_worktree_hygiene_in_repo(&repo_dir, &[], &[]).unwrap();
        assert_eq!(clean.entries.len(), 1);
        assert!(clean.entries[0].safe_to_clean);
        assert_eq!(clean.cleanable_count, 1);
        assert_eq!(clean.warning_count, 0);

        // 1b. Opened from INSIDE the managed worktree -> blocked as active_workspace!
        let from_inside = inspect_managed_worktree_hygiene_in_repo(&wt_path, &[], &[]).unwrap();
        assert_eq!(from_inside.entries.len(), 1);
        assert!(!from_inside.entries[0].safe_to_clean);
        assert!(
            from_inside.entries[0]
                .block_reasons
                .contains(&"active_workspace".to_string())
        );

        // 2. Active CLI session inside worktree -> blocked EVEN with force=true!
        let active_cli = inspect_managed_worktree_hygiene_in_repo(
            &repo_dir,
            std::slice::from_ref(&wt_path),
            &[],
        )
        .unwrap();
        assert!(!active_cli.entries[0].safe_to_clean);
        assert_eq!(active_cli.entries[0].active_cli_sessions, 1);
        assert!(
            active_cli.entries[0]
                .block_reasons
                .contains(&"active_cli_session".to_string())
        );
        let cli_err = cleanup_managed_worktree_checked(
            &repo_dir,
            &wt_path,
            std::slice::from_ref(&wt_path),
            &[],
            true,
        )
        .unwrap_err();
        assert!(cli_err.starts_with("worktree_in_use_cli::"));

        // 3. Active terminal CWD inside subdirectory -> blocked EVEN with force=true!
        let nested_cwd = wt_path.join("src");
        std::fs::create_dir_all(&nested_cwd).unwrap();
        let term_err = cleanup_managed_worktree_checked(
            &repo_dir,
            &wt_path,
            &[],
            std::slice::from_ref(&nested_cwd),
            true,
        )
        .unwrap_err();
        assert!(term_err.starts_with("worktree_in_use_terminal::"));

        // 4. Dirty file -> blocked without force, allowed with force=true when unoccupied!
        std::fs::write(wt_path.join("README.md"), "# Modified\n").unwrap();
        let dirty = inspect_managed_worktree_hygiene_in_repo(&repo_dir, &[], &[]).unwrap();
        assert!(!dirty.entries[0].safe_to_clean);
        assert!(dirty.entries[0].dirty_files >= 1);
        assert!(
            dirty.entries[0]
                .block_reasons
                .contains(&"dirty_files".to_string())
        );
        let no_force_err =
            cleanup_managed_worktree_checked(&repo_dir, &wt_path, &[], &[], false).unwrap_err();
        assert!(no_force_err.starts_with("worktree_not_clean::"));

        // Explicit force=true succeeds once sessions are gone!
        cleanup_managed_worktree_checked(&repo_dir, &wt_path, &[], &[], true).unwrap();
        let after = inspect_managed_worktree_hygiene_in_repo(&repo_dir, &[], &[]).unwrap();
        assert!(after.entries.is_empty());
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn compare_worktrees_share_locked_base_bootstrap_and_report_accurate_diffs() {
        let (_parent, repo_dir) = init_temp_git_repo();
        // Add .gitignore + .env.local + .worktreeinclude to verify #1 + #2 work together
        std::fs::write(repo_dir.join(".gitignore"), ".env.local\n").unwrap();
        std::fs::write(repo_dir.join(".worktreeinclude"), ".env.local\n").unwrap();
        std::fs::write(repo_dir.join(".env.local"), "PORT=4000\n").unwrap();
        let repo = git2::Repository::open(&repo_dir).unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new(".gitignore")).unwrap();
        index.add_path(Path::new(".worktreeinclude")).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let parent_commit = repo.head().unwrap().peel_to_commit().unwrap();
        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        repo.commit(
            Some("HEAD"),
            &sig,
            &sig,
            "Add worktreeinclude",
            &tree,
            &[&parent_commit],
        )
        .unwrap();

        let created = create_compare_worktrees_in_repo(&CreateCompareWorktreesInput {
            repo_path: repo_dir.to_string_lossy().into_owned(),
            run_slug: "ab-test".into(),
            base_ref: None,
            candidates: vec![
                CompareCandidateSpec {
                    id: "cand-1".into(),
                    label: "Claude Code".into(),
                    branch_suffix: "1-claude".into(),
                },
                CompareCandidateSpec {
                    id: "cand-2".into(),
                    label: "Codex".into(),
                    branch_suffix: "2-codex".into(),
                },
            ],
        })
        .unwrap();

        assert_eq!(created.candidates.len(), 2);
        assert_eq!(
            created.candidates[0].head.as_deref(),
            Some(created.base_commit_sha.as_str())
        );
        assert_eq!(
            created.candidates[1].head.as_deref(),
            Some(created.base_commit_sha.as_str())
        );
        // Both candidates received `.env.local` via `.worktreeinclude`
        assert!(
            created.candidates[0]
                .bootstrap
                .as_ref()
                .is_some_and(|b| b.copied_files.contains(&".env.local".to_owned()))
        );
        assert!(
            created.candidates[1]
                .bootstrap
                .as_ref()
                .is_some_and(|b| b.copied_files.contains(&".env.local".to_owned()))
        );

        let wt1 = PathBuf::from(&created.candidates[0].path);
        let wt2 = PathBuf::from(&created.candidates[1].path);

        // Candidate 1 makes uncommitted edits + adds an untracked file
        std::fs::write(wt1.join("README.md"), "# Demo\nLine A\nLine B\n").unwrap();
        std::fs::write(wt1.join("new_file.txt"), "hello\n").unwrap();

        // Candidate 2 commits a change on its branch
        std::fs::write(wt2.join("README.md"), "# Demo v2\n").unwrap();
        let wt2_repo = git2::Repository::open(&wt2).unwrap();
        let mut wt2_idx = wt2_repo.index().unwrap();
        wt2_idx.add_path(Path::new("README.md")).unwrap();
        wt2_idx.write().unwrap();
        let wt2_tree_id = wt2_idx.write_tree().unwrap();
        let wt2_tree = wt2_repo.find_tree(wt2_tree_id).unwrap();
        let wt2_parent = wt2_repo.head().unwrap().peel_to_commit().unwrap();
        wt2_repo
            .commit(
                Some("HEAD"),
                &sig,
                &sig,
                "Candidate 2 commit",
                &wt2_tree,
                &[&wt2_parent],
            )
            .unwrap();

        let diffs = inspect_compare_worktrees_diff_in_repo(
            &repo_dir,
            &created.base_commit_sha,
            &[wt1.clone(), wt2.clone()],
            std::slice::from_ref(&wt1),
            &[],
        )
        .unwrap();

        assert_eq!(diffs.len(), 2);
        // Candidate 1: 2 files changed (README.md + new_file.txt), `.env.local` is ignored
        assert_eq!(diffs[0].changed_files, 2);
        assert_eq!(diffs[0].commits_ahead, 0);
        assert_eq!(diffs[0].active_cli_sessions, 1);
        assert!(!diffs[0].safe_to_clean);
        assert!(diffs[0].additions >= 3);

        // Candidate 2: 1 file changed via commit ahead of base
        assert_eq!(diffs[1].changed_files, 1);
        assert_eq!(diffs[1].commits_ahead, 1);
        assert_eq!(diffs[1].additions, 1);
        assert_eq!(diffs[1].deletions, 1);

        // Cleanup both
        cleanup_managed_worktree_checked(&repo_dir, &wt1, &[], &[], true).unwrap();
        cleanup_managed_worktree_checked(&repo_dir, &wt2, &[], &[], true).unwrap();
    }
}
