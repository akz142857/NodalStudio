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
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::State;

#[cfg(test)]
pub(crate) use super::github_git::{
    CreateManagedWorktreeInput, create_managed_worktree_in_repo, sanitize_worktree_name,
};
#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) use super::github_git::{
    canonicalize_or_normalize, inspect_worktree_safety_in_repo, managed_worktrees_root,
    open_primary_repo, remove_managed_worktree_in_repo, resolve_managed_root_for_lookup,
};
use crate::commands::agent_cli_driver::AgentCliState;
use crate::terminal::TerminalState;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedWorktreeHygieneEntry {
    pub name: String,
    pub path: String,
    pub branch: Option<String>,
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

        let is_active_workspace = wt_path == active_workspace_dir;
        let active_cli_sessions = active_cli_paths
            .iter()
            .filter(|p| path_is_inside_or_equal(p, &wt_path))
            .count();
        let active_terminal_sessions = active_terminal_cwds
            .iter()
            .filter(|cwd| path_is_inside_or_equal(cwd, &wt_path))
            .count();

        let mut block_reasons = Vec::new();
        if is_active_workspace {
            block_reasons.push("active_workspace".to_string());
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

        entries.push(ManagedWorktreeHygieneEntry {
            name: name.to_string(),
            path: report.path,
            branch: report.branch,
            exists: report.exists,
            dirty_files: report.dirty_files,
            untracked_files: report.untracked_files,
            unpushed_commits: report.unpushed_commits,
            active_cli_sessions,
            active_terminal_sessions,
            safe_to_clean,
            needs_attention,
            block_reasons,
        });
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

    let repo =
        git2::Repository::discover(repo_path).map_err(|err| format!("git_open_failed::{err}"))?;
    remove_managed_worktree_in_repo(&repo, worktree_path, force)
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
        let active_terminal_cwds = terminal_state.active_session_cwds();
        tokio::task::spawn_blocking(move || {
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
        let active_cli_paths = cli_state.active_worktree_paths();
        let active_terminal_cwds = terminal_state.active_session_cwds();
        tokio::task::spawn_blocking(move || {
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
}
