//! GitHub-oriented Git operations, PR template discovery, managed worktree lifecycle,
//! explicit three-dot PR diffs, and MAS-aware Git fetch/push wrappers.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
};

use cap_fs_ext::DirExt;
use cap_std::fs::Dir;
use git2::{
    BranchType, Delta, DiffFindOptions, DiffOptions, Oid, Patch, RepositoryOpenFlags, Status,
    StatusOptions, WorktreeAddOptions, WorktreePruneOptions,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};
use uuid::Uuid;

use crate::github::types::{ERR_OFFLINE, github_err};

use super::files::{open_nested_directory, read_file, review_relative_path};
use super::review::{Project, ReviewState, STALE, UNAVAILABLE, open_git, verify_commit_scope};
use super::review_index;
use super::worktree_bootstrap::{WorktreeBootstrapSummary, bootstrap_new_worktree};

#[cfg(not(feature = "mac-app-store"))]
pub(crate) mod closeout;

const MAX_PR_TEMPLATE_BYTES: u64 = 128 * 1024;
const MAX_PR_DIFF_FILES: usize = 1_000;
const MAX_PR_BLOB_BYTES: u64 = 2 * 1024 * 1024;
const MAX_PR_STATS_BYTES: u64 = 16 * 1024 * 1024;
const MAX_WORKTREE_NAME_LEN: usize = 128;
const MAX_BRANCH_NAME_LEN: usize = 255;
const MAX_REFSPEC_LEN: usize = 512;
const MAX_UNPUSHED_COMMIT_SCAN: usize = 1_000;
const WORKTREES_DIR_NAME: &str = ".nodalstudio-worktrees";

#[cfg(feature = "mac-app-store")]
const SANDBOX_GIT_UNAVAILABLE: &str = "sandbox_git_unavailable::Git network operations are unavailable in the Mac App Store sandbox. Run the command in your terminal.";

#[cfg(not(feature = "mac-app-store"))]
const GIT_NETWORK_TIMEOUT: std::time::Duration = std::time::Duration::from_mins(2);

#[cfg(not(feature = "mac-app-store"))]
const MAX_GIT_OUTPUT_CHARS: usize = 2_000;

/// Parsed metadata for a Git remote configured in the active repository.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitRemoteInfo {
    pub name: String,
    pub url: String,
    pub host: Option<String>,
    pub owner: Option<String>,
    pub repo: Option<String>,
    pub is_github_like: bool,
}

/// Discovered pull request template file and its UTF-8 content.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrTemplateInfo {
    pub path: String,
    pub content: String,
}

/// Input parameters for creating or reusing a managed Git worktree.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateManagedWorktreeInput {
    pub branch_name: Option<String>,
    pub base_ref: Option<String>,
    pub target_sha: Option<String>,
    #[serde(default)]
    pub detached: bool,
    pub worktree_name: String,
}

/// Result returned when a managed worktree is created or reused.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedWorktreeResult {
    pub path: String,
    pub name: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub reused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bootstrap: Option<WorktreeBootstrapSummary>,
}

/// Safety inspection summary before removing a worktree.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub(crate) struct WorktreeSafetyReport {
    pub path: String,
    pub exists: bool,
    pub is_primary: bool,
    pub dirty_files: usize,
    pub untracked_files: usize,
    pub unpushed_commits: usize,
    pub safe_to_remove: bool,
    pub branch: Option<String>,
    pub head_sha: Option<String>,
}

/// Per-file diff metadata for a pull request three-dot diff (`base...head`).
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrDiffFileEntry {
    pub path: String,
    pub previous_path: Option<String>,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
}

/// Summary of files changed in a three-dot pull request diff (`base...head`).
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrDiffSummary {
    pub base_sha: String,
    pub head_sha: String,
    pub merge_base_sha: String,
    pub total_files: usize,
    pub limited: bool,
    pub files: Vec<PrDiffFileEntry>,
}

/// Before/after text contents for a single file in a three-dot pull request diff.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrDiffFileContent {
    pub path: String,
    pub before: String,
    pub after: String,
    pub binary: bool,
}

/// Output metadata from pushing a local branch to a Git remote.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitPushResult {
    pub remote: String,
    pub branch: String,
    pub head_sha: String,
    pub output: String,
}

/// Output metadata from fetching or pulling a Git remote in the active workspace.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitSyncResult {
    pub remote: String,
    pub branch: Option<String>,
    pub head_sha: Option<String>,
    pub output: String,
}

/// Output metadata from switching or creating a local Git branch.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitSwitchBranchResult {
    pub branch: String,
    pub head_sha: String,
}

/// Output metadata from creating a local Git commit.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitCommitResult {
    pub commit_sha: String,
    pub short_sha: String,
    pub branch: Option<String>,
    pub summary: String,
}

/// Output metadata from undoing the most recent local Git commit (`git reset --soft HEAD~1`).
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitUndoCommitResult {
    pub undone_sha: String,
    pub short_sha: String,
    pub head_sha: String,
    pub message: String,
    pub summary: String,
}

/// Parses a GitHub or GitHub Enterprise Server remote URL into `(host, owner, repo)`.
///
/// Supports:
/// - `https://github.com/owner/repo(.git)`
/// - `http(s)://ghes.company.com/owner/repo(.git)`
/// - `git@github.com:owner/repo(.git)`
/// - `ssh://git@github.com/owner/repo(.git)`
pub fn parse_github_remote_url(url: &str) -> Option<(String, String, String)> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }

    if let Some((scheme_raw, rest)) = trimmed.split_once("://") {
        let scheme = scheme_raw.to_ascii_lowercase();
        let (authority, path) = rest.split_once('/')?;
        let host_part = strip_userinfo(authority)?;
        let host = match scheme.as_str() {
            "http" => normalize_http_host(host_part, 80)?,
            "https" => normalize_http_host(host_part, 443)?,
            "ssh" => normalize_ssh_host(host_part)?,
            _ => return None,
        };
        let (owner, repo) = parse_owner_repo_path(path)?;
        return Some((host, owner, repo));
    }

    // SCP-like syntax: `git@github.com:owner/repo(.git)`
    let (user_host, path) = trimmed.split_once(':')?;
    let (user, host_raw) = user_host.split_once('@')?;
    if user.is_empty()
        || user.contains(['/', '\\', '@', ':'])
        || user.chars().any(char::is_whitespace)
    {
        return None;
    }
    let host = normalize_hostname(host_raw)?;
    let (owner, repo) = parse_owner_repo_path(path)?;
    Some((host, owner, repo))
}

fn strip_userinfo(authority: &str) -> Option<&str> {
    if authority.is_empty() {
        return None;
    }
    match authority.rsplit_once('@') {
        Some((user, host)) if !user.is_empty() && !host.is_empty() => Some(host),
        Some(_) => None,
        None => Some(authority),
    }
}

fn normalize_hostname(raw: &str) -> Option<String> {
    let lowered = raw.to_ascii_lowercase();
    if lowered.is_empty()
        || lowered.starts_with(['.', '-'])
        || lowered.ends_with(['.', '-'])
        || lowered.contains("..")
        || !lowered
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
    {
        return None;
    }
    Some(lowered)
}

fn normalize_http_host(raw: &str, default_port: u16) -> Option<String> {
    if let Some((host_raw, port_raw)) = raw.split_once(':') {
        let host = normalize_hostname(host_raw)?;
        let port: u16 = port_raw.parse().ok()?;
        if port == 0 {
            return None;
        }
        if port == default_port {
            Some(host)
        } else {
            Some(format!("{host}:{port}"))
        }
    } else {
        normalize_hostname(raw)
    }
}

fn normalize_ssh_host(raw: &str) -> Option<String> {
    if let Some((host_raw, port_raw)) = raw.split_once(':') {
        let port: u16 = port_raw.parse().ok()?;
        if port == 0 {
            return None;
        }
        normalize_hostname(host_raw)
    } else {
        normalize_hostname(raw)
    }
}

fn parse_owner_repo_path(path: &str) -> Option<(String, String)> {
    if path.is_empty()
        || path.starts_with('/')
        || path.contains(['?', '#', '\\', '@', ':'])
        || path.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return None;
    }
    let trimmed = path.trim_end_matches('/');
    let mut parts = trimmed.split('/');
    let owner = parts.next()?;
    let raw_repo = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let repo = raw_repo.strip_suffix(".git").unwrap_or(raw_repo);
    if !is_valid_repo_segment(owner) || !is_valid_repo_segment(repo) {
        return None;
    }
    Some((owner.to_owned(), repo.to_owned()))
}

fn is_valid_repo_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn is_github_like_host(host: &str) -> bool {
    const NON_GITHUB_HOSTS: &[&str] = &[
        "gitlab.com",
        "bitbucket.org",
        "codeberg.org",
        "sr.ht",
        "git.sr.ht",
        "dev.azure.com",
        "ssh.dev.azure.com",
        "sourceforge.net",
        "git.code.sf.net",
        "gitee.com",
    ];
    let hostname = host.split(':').next().unwrap_or(host).to_ascii_lowercase();
    if hostname == "github.com" || hostname.ends_with(".github.com") {
        return true;
    }
    !NON_GITHUB_HOSTS
        .iter()
        .any(|&other| hostname == other || hostname.ends_with(&format!(".{other}")))
}

fn resolve_active_project(state: &ReviewState, project_id: &str) -> Result<Arc<Project>, String> {
    let id = Uuid::parse_str(project_id.trim()).map_err(|_| STALE.to_owned())?;
    state.project_matching(id)?.ok_or_else(|| STALE.to_owned())
}

fn sanitize_remote_url_for_display(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(mut parsed) = reqwest::Url::parse(trimmed)
        && matches!(parsed.scheme(), "http" | "https")
        && (!parsed.username().is_empty() || parsed.password().is_some())
    {
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        return parsed.to_string();
    }
    if let Some((scheme, rest)) = trimmed.split_once("://")
        && (scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
    {
        let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let (authority, suffix) = rest.split_at(authority_end);
        if let Some((_userinfo, host_port)) = authority.rsplit_once('@') {
            return format!("{scheme}://{host_port}{suffix}");
        }
    }
    trimmed.to_owned()
}

fn list_git_remotes_in_repo(repo: &git2::Repository) -> Result<Vec<GitRemoteInfo>, String> {
    let names = repo.remotes().map_err(|_| UNAVAILABLE.to_owned())?;
    let mut remotes = Vec::new();
    for name in names.iter().filter_map(|entry| entry.ok().flatten()) {
        let Ok(remote) = repo.find_remote(name) else {
            continue;
        };
        let Some(url) = remote
            .url()
            .ok()
            .or_else(|| remote.pushurl().ok().flatten())
        else {
            continue;
        };
        let sanitized_url = sanitize_remote_url_for_display(url);
        let parsed = parse_github_remote_url(&sanitized_url);
        let (host, owner, repo_name, is_github_like) = match parsed {
            Some((host, owner, repo_name)) => {
                let github_like = is_github_like_host(&host);
                (Some(host), Some(owner), Some(repo_name), github_like)
            }
            None => (None, None, None, false),
        };
        remotes.push(GitRemoteInfo {
            name: name.to_owned(),
            url: sanitized_url,
            host,
            owner,
            repo: repo_name,
            is_github_like,
        });
    }
    remotes.sort_by(|left, right| {
        let rank = |name: &str| match name {
            "origin" => 0_u8,
            "upstream" => 1_u8,
            _ => 2_u8,
        };
        rank(&left.name)
            .cmp(&rank(&right.name))
            .then_with(|| left.name.cmp(&right.name))
    });
    Ok(remotes)
}

/// Lists Git remotes for the active Code Review project along with parsed GitHub coordinates.
///
/// # Errors
/// Returns an error string when the project is stale, inaccessible, or not a valid Git repository.
#[tauri::command]
pub(crate) async fn code_review_list_git_remotes(
    project_id: String,
    state: State<'_, ReviewState>,
) -> Result<Vec<GitRemoteInfo>, String> {
    let project = resolve_active_project(&state, &project_id)?;
    tokio::task::spawn_blocking(move || {
        let directory = project.directory()?;
        let repo = open_git(&directory, &project.root)?;
        list_git_remotes_in_repo(&repo)
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?
}

fn has_exact_regular_file(dir: &Dir, target: &str) -> bool {
    let Ok(entries) = dir.entries() else {
        return false;
    };
    for entry in entries.flatten() {
        if entry.file_name().to_str() == Some(target) {
            return dir
                .symlink_metadata(target)
                .is_ok_and(|meta| meta.is_file());
        }
    }
    false
}

fn try_read_exact_template(
    dir: &Dir,
    filename: &str,
    display_path: String,
) -> Option<PrTemplateInfo> {
    if !has_exact_regular_file(dir, filename) {
        return None;
    }
    let content = read_file(dir, Path::new(filename), MAX_PR_TEMPLATE_BYTES).ok()?;
    Some(PrTemplateInfo {
        path: display_path,
        content,
    })
}

fn read_pr_template_in_dir(root: &Dir) -> Option<PrTemplateInfo> {
    if let Ok(github_dir) = root.open_dir_nofollow(".github") {
        if let Some(info) = try_read_exact_template(
            &github_dir,
            "PULL_REQUEST_TEMPLATE.md",
            ".github/PULL_REQUEST_TEMPLATE.md".to_owned(),
        ) {
            return Some(info);
        }
        if let Some(info) = try_read_exact_template(
            &github_dir,
            "pull_request_template.md",
            ".github/pull_request_template.md".to_owned(),
        ) {
            return Some(info);
        }
    }

    if let Some(info) = try_read_exact_template(
        root,
        "PULL_REQUEST_TEMPLATE.md",
        "PULL_REQUEST_TEMPLATE.md".to_owned(),
    ) {
        return Some(info);
    }

    if let Ok(template_dir) =
        open_nested_directory(root, Path::new(".github/PULL_REQUEST_TEMPLATE"))
        && let Ok(entries) = template_dir.entries()
    {
        let mut candidates: Vec<String> = entries
            .flatten()
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| {
                Path::new(name)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
                    && template_dir
                        .symlink_metadata(name)
                        .is_ok_and(|meta| meta.is_file())
            })
            .collect();
        candidates.sort();
        for name in candidates {
            if let Ok(content) = read_file(&template_dir, Path::new(&name), MAX_PR_TEMPLATE_BYTES) {
                return Some(PrTemplateInfo {
                    path: format!(".github/PULL_REQUEST_TEMPLATE/{name}"),
                    content,
                });
            }
        }
    }

    None
}

/// Reads the first discovered GitHub pull request template in the active project root.
///
/// # Errors
/// Returns an error string when the project is stale or the project directory cannot be opened.
#[tauri::command]
pub(crate) async fn code_review_read_pr_template(
    project_id: String,
    state: State<'_, ReviewState>,
) -> Result<Option<PrTemplateInfo>, String> {
    let project = resolve_active_project(&state, &project_id)?;
    tokio::task::spawn_blocking(move || {
        let directory = project.directory()?;
        Ok(read_pr_template_in_dir(&directory.dir))
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?
}

pub(crate) fn sanitize_worktree_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("invalid_worktree_name::Worktree name cannot be empty".to_owned());
    }
    if trimmed.contains(['/', '\\', '\0'])
        || trimmed.contains("..")
        || trimmed.chars().any(char::is_control)
    {
        return Err(
            "invalid_worktree_name::Worktree name must not contain path separators or traversal"
                .to_owned(),
        );
    }
    let sanitized: String = trimmed
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                ch
            } else {
                '-'
            }
        })
        .collect();
    let cleaned = sanitized.trim_matches(['.', '-']);
    if cleaned.is_empty()
        || cleaned == "."
        || cleaned == ".."
        || cleaned.eq_ignore_ascii_case(".git")
        || Path::new(cleaned)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("lock"))
        || cleaned.len() > MAX_WORKTREE_NAME_LEN
    {
        return Err("invalid_worktree_name::Worktree name is invalid".to_owned());
    }
    Ok(cleaned.to_owned())
}

fn validate_git_remote_name(remote: &str) -> Result<String, String> {
    if remote.is_empty()
        || remote != remote.trim()
        || remote.starts_with('-')
        || remote.starts_with(['/', '.'])
        || remote.ends_with(['/', '.'])
        || remote.contains("..")
        || remote.contains("//")
        || remote.contains("@{")
        || remote.contains([':', '\\', '?', '*', '[', '~', '^', '\0'])
        || remote
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
        || remote.len() > MAX_BRANCH_NAME_LEN
    {
        return Err("invalid_git_remote::Invalid Git remote name".to_owned());
    }
    Ok(remote.to_owned())
}

fn validate_git_ref_component(value: &str) -> bool {
    if value.is_empty()
        || value != value.trim()
        || value == "@"
        || value.starts_with(['-', '+'])
        || value.starts_with(['/', '.'])
        || value.ends_with(['/', '.'])
        || value.contains("..")
        || value.contains("//")
        || value.contains("@{")
        || value.contains([':', '\\', '?', '*', '[', '~', '^', '\0'])
        || value
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return false;
    }
    !value.split('/').any(|segment| {
        segment.is_empty()
            || segment.starts_with('.')
            || Path::new(segment)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("lock"))
    })
}

fn validate_git_branch_name(branch: &str) -> Result<String, String> {
    if branch.len() > MAX_BRANCH_NAME_LEN
        || !validate_git_ref_component(branch)
        || !git2::Branch::name_is_valid(branch).unwrap_or(false)
    {
        return Err("invalid_git_branch::Invalid Git branch name".to_owned());
    }
    Ok(branch.to_owned())
}

fn validate_git_refspec(refspec: &str) -> Result<String, String> {
    if refspec.is_empty()
        || refspec.len() > MAX_REFSPEC_LEN
        || refspec != refspec.trim()
        || refspec.starts_with('-')
        || refspec
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err("invalid_git_refspec::Invalid Git refspec".to_owned());
    }
    let body = refspec.strip_prefix('+').unwrap_or(refspec);
    if body.is_empty() || body.starts_with('-') {
        return Err("invalid_git_refspec::Invalid Git refspec".to_owned());
    }
    if let Some((src, dst)) = body.split_once(':') {
        if dst.contains(':') || (src.is_empty() && dst.is_empty()) {
            return Err("invalid_git_refspec::Invalid Git refspec".to_owned());
        }
        if !src.is_empty() && !validate_git_ref_component(src) {
            return Err("invalid_git_refspec::Invalid Git refspec source".to_owned());
        }
        if !dst.is_empty() && !validate_git_ref_component(dst) {
            return Err("invalid_git_refspec::Invalid Git refspec destination".to_owned());
        }
    } else if !validate_git_ref_component(body) {
        return Err("invalid_git_refspec::Invalid Git refspec".to_owned());
    }
    Ok(refspec.to_owned())
}

pub(crate) fn open_primary_repo(
    repo: &git2::Repository,
) -> Result<(git2::Repository, PathBuf, PathBuf), String> {
    let common = repo
        .commondir()
        .canonicalize()
        .map_err(|_| UNAVAILABLE.to_owned())?;
    let primary_repo = if repo.is_worktree() {
        git2::Repository::open(&common).map_err(|_| UNAVAILABLE.to_owned())?
    } else {
        let root = repo
            .workdir()
            .and_then(|dir| dir.canonicalize().ok())
            .ok_or_else(|| UNAVAILABLE.to_owned())?;
        git2::Repository::open_ext(
            &root,
            RepositoryOpenFlags::NO_SEARCH,
            &[] as &[&std::ffi::OsStr],
        )
        .map_err(|_| UNAVAILABLE.to_owned())?
    };
    let primary_root = primary_repo
        .workdir()
        .and_then(|dir| dir.canonicalize().ok())
        .ok_or_else(|| UNAVAILABLE.to_owned())?;
    Ok((primary_repo, primary_root, common))
}

pub(crate) fn read_head_branch_and_sha(
    repo: &git2::Repository,
) -> (Option<String>, Option<String>) {
    let Ok(reference) = repo.find_reference("HEAD") else {
        return (None, None);
    };
    let branch = reference
        .symbolic_target()
        .ok()
        .flatten()
        .and_then(|target| target.strip_prefix("refs/heads/"))
        .map(str::to_owned);
    let head = reference
        .resolve()
        .ok()
        .and_then(|resolved| resolved.peel_to_commit().ok())
        .map(|commit| commit.id().to_string());
    (branch, head)
}

pub(crate) fn resolve_commit<'repo>(
    repo: &'repo git2::Repository,
    spec: &str,
) -> Result<git2::Commit<'repo>, String> {
    let trimmed = spec.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.chars().any(char::is_control) {
        return Err("invalid_git_ref::Invalid commit or ref specification".to_owned());
    }
    if let Ok(oid) = Oid::from_str(trimmed)
        && let Ok(commit) = repo.find_commit(oid)
    {
        return Ok(commit);
    }
    for candidate in [
        format!("refs/heads/{trimmed}"),
        format!("refs/remotes/origin/{trimmed}"),
        format!("refs/remotes/{trimmed}"),
        trimmed.to_owned(),
    ] {
        if let Ok(reference) = repo.find_reference(&candidate)
            && let Ok(commit) = reference.peel_to_commit()
        {
            return Ok(commit);
        }
    }
    repo.revparse_single(trimmed)
        .and_then(|obj| obj.peel_to_commit())
        .map_err(|err| format!("git_ref_not_found::{err}"))
}

pub(crate) fn managed_worktrees_root(primary_root: &Path) -> Result<PathBuf, String> {
    let primary_parent = primary_root
        .parent()
        .ok_or_else(|| "worktree_parent_missing::Repository has no parent directory".to_owned())?;
    let primary_repo_name = primary_root
        .file_name()
        .ok_or_else(|| "worktree_repo_name_missing::Repository has no folder name".to_owned())?;
    Ok(primary_parent
        .join(WORKTREES_DIR_NAME)
        .join(primary_repo_name))
}

fn ensure_managed_worktrees_root(primary_root: &Path) -> Result<PathBuf, String> {
    let managed_root = managed_worktrees_root(primary_root)?;
    let dot_worktrees = managed_root
        .parent()
        .ok_or_else(|| "worktree_parent_missing::Repository has no parent directory".to_owned())?;
    let primary_parent = dot_worktrees
        .parent()
        .ok_or_else(|| "worktree_parent_missing::Repository has no parent directory".to_owned())?;
    let repo_name = managed_root
        .file_name()
        .ok_or_else(|| "worktree_repo_name_missing::Repository has no folder name".to_owned())?;
    ensure_non_symlink_dir_chain(
        primary_parent,
        &[Path::new(WORKTREES_DIR_NAME), Path::new(repo_name)],
    )
}

fn validate_existing_managed_root(primary_root: &Path) -> Result<PathBuf, String> {
    let managed_root = managed_worktrees_root(primary_root)?;
    let dot_worktrees = managed_root.parent().ok_or_else(|| {
        "worktree_parent_missing::Managed worktree parent directory is missing".to_owned()
    })?;
    for dir in [dot_worktrees, managed_root.as_path()] {
        match std::fs::symlink_metadata(dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(
                        "worktree_path_invalid::Managed worktree root is not a regular directory"
                            .to_owned(),
                    );
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Err(
                    "worktree_not_managed::Worktree is outside the NodalStudio managed worktree directory"
                        .to_owned(),
                );
            }
            Err(err) => return Err(format!("worktree_inspect_failed::{err}")),
        }
    }
    managed_root
        .canonicalize()
        .map_err(|err| format!("worktree_inspect_failed::{err}"))
}

pub(crate) fn resolve_managed_root_for_lookup(primary_root: &Path) -> Option<PathBuf> {
    let managed_root = managed_worktrees_root(primary_root).ok()?;
    let dot_worktrees = managed_root.parent()?;
    for dir in [dot_worktrees, managed_root.as_path()] {
        match std::fs::symlink_metadata(dir) {
            Ok(meta) if !meta.file_type().is_symlink() && meta.is_dir() => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Some(canonicalize_or_normalize(&managed_root));
            }
            Ok(_) | Err(_) => return None,
        }
    }
    Some(canonicalize_or_normalize(&managed_root))
}

pub(crate) fn canonicalize_or_normalize(path: &Path) -> PathBuf {
    if let Ok(canonical) = std::fs::canonicalize(path) {
        return canonical;
    }
    let normalized = crate::file_access::normalize_path(path);
    let mut tail = Vec::new();
    let mut current = normalized.as_path();
    while let Some(file_name) = current.file_name() {
        tail.push(file_name.to_os_string());
        let Some(parent) = current.parent() else {
            break;
        };
        if let Ok(canonical_parent) = std::fs::canonicalize(parent) {
            let mut resolved = canonical_parent;
            for segment in tail.into_iter().rev() {
                resolved.push(segment);
            }
            return resolved;
        }
        current = parent;
    }
    normalized
}

fn validate_managed_root_for_missing_target(primary_root: &Path) -> Result<PathBuf, String> {
    let managed_root = managed_worktrees_root(primary_root)?;
    let dot_worktrees = managed_root.parent().ok_or_else(|| {
        "worktree_parent_missing::Managed worktree parent directory is missing".to_owned()
    })?;
    for dir in [dot_worktrees, managed_root.as_path()] {
        match std::fs::symlink_metadata(dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(
                        "worktree_path_invalid::Managed worktree root is not a regular directory"
                            .to_owned(),
                    );
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => break,
            Err(err) => return Err(format!("worktree_inspect_failed::{err}")),
        }
    }
    Ok(canonicalize_or_normalize(&managed_root))
}

fn verify_managed_worktree_target(
    primary_root: &Path,
    target_path: &Path,
) -> Result<PathBuf, String> {
    let (canonical_managed_root, canonical_target) = match std::fs::symlink_metadata(target_path) {
        Ok(meta) => {
            let managed_root = validate_existing_managed_root(primary_root)?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err("worktree_invalid::Worktree path is not a regular directory".to_owned());
            }
            let target = target_path
                .canonicalize()
                .map_err(|err| format!("worktree_inspect_failed::{err}"))?;
            (managed_root, target)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let managed_root = validate_managed_root_for_missing_target(primary_root)?;
            let target = canonicalize_or_normalize(target_path);
            (managed_root, target)
        }
        Err(err) => return Err(format!("worktree_inspect_failed::{err}")),
    };

    if canonical_target.parent() != Some(canonical_managed_root.as_path()) {
        return Err(
            "worktree_not_managed::Worktree is outside the NodalStudio managed worktree directory"
                .to_owned(),
        );
    }
    Ok(canonical_target)
}

fn reuse_detached_worktree(
    wt_repo: &git2::Repository,
    canonical_path: &Path,
    wt_name: &str,
    existing_branch: Option<&str>,
    existing_head: Option<String>,
    target_sha: Option<&str>,
) -> Result<ManagedWorktreeResult, String> {
    if let Some(branch) = existing_branch {
        return Err(format!(
            "worktree_branch_mismatch::Managed worktree '{wt_name}' is checked out on branch '{branch}', not detached HEAD"
        ));
    }

    let path = canonical_path.to_string_lossy().into_owned();
    let Some(raw_target) = target_sha.map(str::trim).filter(|sha| !sha.is_empty()) else {
        return Ok(ManagedWorktreeResult {
            path,
            name: wt_name.to_owned(),
            branch: None,
            head: existing_head,
            reused: true,
            bootstrap: None,
        });
    };

    let target_commit = resolve_commit(wt_repo, raw_target)?;
    let target_oid = target_commit.id();
    let target_oid_str = target_oid.to_string();

    if existing_head.as_deref() == Some(target_oid_str.as_str()) {
        return Ok(ManagedWorktreeResult {
            path,
            name: wt_name.to_owned(),
            branch: None,
            head: existing_head,
            reused: true,
            bootstrap: None,
        });
    }

    let (dirty_files, untracked_files) = count_worktree_status(wt_repo)?;
    if dirty_files > 0 || untracked_files > 0 {
        return Err(format!(
            "worktree_dirty::Managed PR review worktree '{wt_name}' has dirty local changes ({dirty_files} modified, {untracked_files} untracked) and cannot be updated to {target_oid_str}"
        ));
    }

    let old_head = wt_repo
        .head()
        .and_then(|head| head.peel_to_commit())
        .map_err(|err| format!("worktree_head_unavailable::{err}"))?
        .id();
    if !wt_repo
        .graph_descendant_of(target_oid, old_head)
        .map_err(|err| format!("worktree_head_unavailable::{err}"))?
    {
        // Preserve divergent commits before replacing a detached HEAD.
        wt_repo
            .reference(
                &format!("refs/nodalstudio/review-backups/{wt_name}/{old_head}"),
                old_head,
                true,
                "Preserve detached review worktree HEAD",
            )
            .map_err(|err| format!("worktree_backup_failed::{err}"))?;
    }

    let mut checkout = git2::build::CheckoutBuilder::new();
    // Even a safe libgit2 checkout overwrites ignored files by default. A
    // new PR commit may have started tracking a previously local-only path.
    checkout.safe().overwrite_ignored(false);
    wt_repo
        .checkout_tree(target_commit.as_object(), Some(&mut checkout))
        .map_err(|err| format!("worktree_checkout_failed::{err}"))?;
    wt_repo
        .set_head_detached(target_oid)
        .map_err(|err| format!("worktree_detach_failed::{err}"))?;

    Ok(ManagedWorktreeResult {
        path,
        name: wt_name.to_owned(),
        branch: None,
        head: Some(target_oid_str),
        reused: true,
        bootstrap: None,
    })
}

fn find_reusable_worktree(
    primary_repo: &git2::Repository,
    primary_root: &Path,
    safe_name: &str,
    detached: bool,
    requested_branch: Option<&str>,
    target_sha: Option<&str>,
) -> Result<Option<ManagedWorktreeResult>, String> {
    let Some(managed_root) = resolve_managed_root_for_lookup(primary_root) else {
        return Ok(None);
    };
    let Ok(names) = primary_repo.worktrees() else {
        return Ok(None);
    };

    let mut branch_match: Option<ManagedWorktreeResult> = None;
    for wt_name in names.iter().filter_map(|entry| entry.ok().flatten()) {
        let Ok(worktree) = primary_repo.find_worktree(wt_name) else {
            continue;
        };
        if worktree.validate().is_err() || !worktree.path().exists() {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(worktree.path()) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let Ok(canonical_path) = worktree.path().canonicalize() else {
            continue;
        };
        if canonical_path.parent() != Some(managed_root.as_path()) {
            continue;
        }
        let Ok(wt_repo) = git2::Repository::open_ext(
            &canonical_path,
            RepositoryOpenFlags::NO_SEARCH,
            &[] as &[&std::ffi::OsStr],
        ) else {
            continue;
        };
        let (branch, head) = read_head_branch_and_sha(&wt_repo);

        if detached {
            if wt_name == safe_name {
                return reuse_detached_worktree(
                    &wt_repo,
                    &canonical_path,
                    wt_name,
                    branch.as_deref(),
                    head,
                    target_sha,
                )
                .map(Some);
            }
            continue;
        }

        if wt_name == safe_name {
            if requested_branch.is_some_and(|wanted| branch.as_deref() == Some(wanted)) {
                return Ok(Some(ManagedWorktreeResult {
                    path: canonical_path.to_string_lossy().into_owned(),
                    name: wt_name.to_owned(),
                    branch,
                    head,
                    reused: true,
                    bootstrap: None,
                }));
            }
            let actual = branch.as_deref().unwrap_or("detached HEAD");
            let wanted = requested_branch.unwrap_or_default();
            return Err(format!(
                "worktree_branch_mismatch::Managed worktree '{safe_name}' is checked out on '{actual}', not requested branch '{wanted}'"
            ));
        }

        if branch_match.is_none()
            && requested_branch.is_some_and(|wanted| branch.as_deref() == Some(wanted))
        {
            branch_match = Some(ManagedWorktreeResult {
                path: canonical_path.to_string_lossy().into_owned(),
                name: wt_name.to_owned(),
                branch,
                head,
                reused: true,
                bootstrap: None,
            });
        }
    }

    Ok(branch_match)
}

fn prune_invalid_worktree_entry(
    primary_repo: &git2::Repository,
    primary_root: &Path,
    safe_name: &str,
) -> Result<(), String> {
    let Some(managed_root) = resolve_managed_root_for_lookup(primary_root) else {
        return Ok(());
    };
    if let Ok(worktree) = primary_repo.find_worktree(safe_name)
        && worktree.validate().is_err()
        && canonicalize_or_normalize(worktree.path()).parent() == Some(managed_root.as_path())
    {
        if let MissingWorktreeHead::Detached { oid } =
            read_missing_worktree_head(primary_repo, safe_name)
            && count_commits_outside_known_branches(primary_repo, primary_repo, None, oid) > 0
        {
            return Err(
                "worktree_head_unverified::Preserve the missing Worktree HEAD before recreating this worktree"
                    .to_owned(),
            );
        }
        let mut opts = WorktreePruneOptions::new();
        opts.valid(false);
        let _ = worktree.prune(Some(&mut opts));
    }
    Ok(())
}

fn ensure_non_symlink_dir_chain(parent: &Path, segments: &[&Path]) -> Result<PathBuf, String> {
    let mut current = parent.to_path_buf();
    for segment in segments {
        current.push(segment);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(
                        "worktree_path_invalid::Managed worktree parent is not a regular directory"
                            .to_owned(),
                    );
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&current)
                    .map_err(|create_err| format!("worktree_create_dir_failed::{create_err}"))?;
            }
            Err(err) => return Err(format!("worktree_create_dir_failed::{err}")),
        }
    }
    Ok(current)
}

pub(crate) fn create_detached_worktree(
    primary_repo: &git2::Repository,
    safe_name: &str,
    target_path: &Path,
    target_commit: &git2::Commit<'_>,
) -> Result<(), String> {
    let tmp_branch_name = format!("__nodal-wt-init-{}", Uuid::new_v4().simple());
    let mut tmp_branch = primary_repo
        .branch(&tmp_branch_name, target_commit, false)
        .map_err(|err| format!("worktree_create_failed::{err}"))?;

    let mut created_worktree = false;
    let create_result = (|| -> Result<(), String> {
        let mut opts = WorktreeAddOptions::new();
        opts.reference(Some(tmp_branch.get()));
        primary_repo
            .worktree(safe_name, target_path, Some(&opts))
            .map_err(|err| format!("worktree_create_failed::{err}"))?;
        created_worktree = true;

        let wt_repo = git2::Repository::open_ext(
            target_path,
            RepositoryOpenFlags::NO_SEARCH,
            &[] as &[&std::ffi::OsStr],
        )
        .map_err(|err| format!("worktree_open_failed::{err}"))?;
        wt_repo
            .set_head_detached(target_commit.id())
            .map_err(|err| format!("worktree_detach_failed::{err}"))?;
        wt_repo
            .checkout_head(Some(git2::build::CheckoutBuilder::new().force()))
            .map_err(|err| format!("worktree_checkout_failed::{err}"))?;
        Ok(())
    })();

    if create_result.is_err() && created_worktree {
        let expected_target = canonicalize_or_normalize(target_path);
        if let Ok(wt) = primary_repo.find_worktree(safe_name)
            && canonicalize_or_normalize(wt.path()) == expected_target
        {
            let mut prune = WorktreePruneOptions::new();
            prune.working_tree(true).valid(true).locked(true);
            let _ = wt.prune(Some(&mut prune));
        }
        if std::fs::symlink_metadata(target_path).is_ok_and(|meta| meta.is_dir()) {
            let _ = std::fs::remove_dir_all(target_path);
        }
    }
    let _ = tmp_branch.delete();
    create_result
}

fn resolve_worktree_base_commit<'repo>(
    primary_repo: &'repo git2::Repository,
    input: &CreateManagedWorktreeInput,
) -> Result<git2::Commit<'repo>, String> {
    if let Some(sha) = input
        .target_sha
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return resolve_commit(primary_repo, sha);
    }
    if let Some(base_ref) = input
        .base_ref
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return resolve_commit(primary_repo, base_ref);
    }
    primary_repo
        .head()
        .and_then(|head| head.peel_to_commit())
        .map_err(|err| format!("git_head_unavailable::{err}"))
}

fn create_branch_worktree(
    primary_repo: &git2::Repository,
    safe_name: &str,
    target_path: &Path,
    branch_name: &str,
    base_commit: &git2::Commit<'_>,
) -> Result<(), String> {
    let (primary_branch, _) = read_head_branch_and_sha(primary_repo);
    if primary_branch.as_deref() == Some(branch_name) {
        return Err(format!(
            "branch_already_checked_out::Branch '{branch_name}' is already checked out in the primary worktree"
        ));
    }
    let (mut branch, created_branch) =
        match primary_repo.find_branch(branch_name, BranchType::Local) {
            Ok(existing) => (existing, false),
            Err(_) => (
                primary_repo
                    .branch(branch_name, base_commit, false)
                    .map_err(|err| format!("branch_create_failed::{err}"))?,
                true,
            ),
        };
    let mut opts = WorktreeAddOptions::new();
    opts.reference(Some(branch.get()));
    if let Err(err) = primary_repo.worktree(safe_name, target_path, Some(&opts)) {
        if created_branch {
            let _ = branch.delete();
        }
        return Err(format!("worktree_create_failed::{err}"));
    }
    Ok(())
}

pub(crate) fn create_managed_worktree_in_repo(
    repo: &git2::Repository,
    input: &CreateManagedWorktreeInput,
) -> Result<ManagedWorktreeResult, String> {
    let safe_name = sanitize_worktree_name(&input.worktree_name)?;
    let requested_branch = if input.detached {
        None
    } else {
        let raw = input
            .branch_name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .ok_or_else(|| {
                "invalid_git_branch::Branch name is required for non-detached worktrees".to_owned()
            })?;
        Some(validate_git_branch_name(raw)?)
    };

    let (primary_repo, primary_root, _) = open_primary_repo(repo)?;

    if let Some(existing) = find_reusable_worktree(
        &primary_repo,
        &primary_root,
        &safe_name,
        input.detached,
        requested_branch.as_deref(),
        input.target_sha.as_deref(),
    )? {
        return Ok(existing);
    }

    prune_invalid_worktree_entry(&primary_repo, &primary_root, &safe_name)?;

    if primary_repo.find_worktree(&safe_name).is_ok() {
        return Err(format!(
            "worktree_name_conflict::Worktree name '{safe_name}' is already used by an existing worktree"
        ));
    }

    let managed_root = ensure_managed_worktrees_root(&primary_root)?;
    let target_path = managed_root.join(&safe_name);
    if std::fs::symlink_metadata(&target_path).is_ok() {
        return Err(
            "worktree_path_exists::Managed worktree directory already exists on disk".to_owned(),
        );
    }

    let base_commit = resolve_worktree_base_commit(&primary_repo, input)?;
    if input.detached {
        create_detached_worktree(&primary_repo, &safe_name, &target_path, &base_commit)?;
    } else if let Some(branch_name) = requested_branch {
        create_branch_worktree(
            &primary_repo,
            &safe_name,
            &target_path,
            &branch_name,
            &base_commit,
        )?;
    }

    let canonical_target = target_path
        .canonicalize()
        .unwrap_or_else(|_| crate::file_access::normalize_path(&target_path));
    let _ = crate::file_access::remember(&canonical_target);

    let wt_repo = git2::Repository::open_ext(
        &canonical_target,
        RepositoryOpenFlags::NO_SEARCH,
        &[] as &[&std::ffi::OsStr],
    )
    .map_err(|err| format!("worktree_open_failed::{err}"))?;
    let (branch, head) = read_head_branch_and_sha(&wt_repo);
    let bootstrap = bootstrap_new_worktree(&primary_root, &canonical_target);

    Ok(ManagedWorktreeResult {
        path: canonical_target.to_string_lossy().into_owned(),
        name: safe_name,
        branch,
        head,
        reused: false,
        bootstrap,
    })
}

/// Creates (or reuses) a managed Git worktree for PR review or issue development.
///
/// # Errors
/// Returns an error string when inputs are invalid, the project is stale, or Git worktree creation fails.
#[tauri::command]
pub(crate) async fn code_review_create_managed_worktree(
    app: AppHandle,
    project_id: String,
    input: CreateManagedWorktreeInput,
    authorize_created_checkout: Option<bool>,
    state: State<'_, ReviewState>,
) -> Result<ManagedWorktreeResult, String> {
    #[cfg(feature = "mac-app-store")]
    {
        drop((app, project_id, input, state, authorize_created_checkout));
        Err(SANDBOX_GIT_UNAVAILABLE.to_owned())
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let project = resolve_active_project(&state, &project_id)?;
        let originating_project = Arc::clone(&project);
        let result = tokio::task::spawn_blocking(move || {
            let directory = project.directory()?;
            let repo = open_git(&directory, &project.root)?;
            create_managed_worktree_in_repo(&repo, &input)
        })
        .await
        .map_err(|_| UNAVAILABLE.to_owned())??;
        if authorize_created_checkout == Some(true) {
            super::review::register_created_task_checkout(
                app,
                originating_project,
                PathBuf::from(&result.path),
            )
            .await?;
        }
        Ok(result)
    }
}

/// Creates (or reuses) a managed worktree for a registered background project
/// identified by `(project_root, repo_key)` even after the user switches active UI projects.
#[cfg(not(feature = "mac-app-store"))]
pub(crate) async fn create_managed_worktree_for_registered_project(
    app: AppHandle,
    project_root: PathBuf,
    repo_key: String,
    input: CreateManagedWorktreeInput,
) -> Result<ManagedWorktreeResult, String> {
    use tauri::Manager;
    let normalized = crate::file_access::normalize_path(&project_root);
    if !app
        .state::<ReviewState>()
        .matches_agent_project(&app, &normalized, &repo_key)
    {
        return Err(UNAVAILABLE.to_owned());
    }
    let root_for_git = normalized.clone();
    let result = tokio::task::spawn_blocking(move || {
        let (directory, _) = super::files::Repository::open_directory(&root_for_git, None)
            .map_err(|_| UNAVAILABLE)?;
        let repo = open_git(&directory, &root_for_git)?;
        create_managed_worktree_in_repo(&repo, &input)
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())??;

    super::review::register_registered_project_task_checkout(
        app,
        normalized,
        repo_key,
        PathBuf::from(&result.path),
    )
    .await?;
    Ok(result)
}

fn find_registered_worktree_name(
    primary_repo: &git2::Repository,
    target_path: &Path,
) -> Option<String> {
    let canonical_target = canonicalize_or_normalize(target_path);
    let names = primary_repo.worktrees().ok()?;
    for wt_name in names.iter().filter_map(|entry| entry.ok().flatten()) {
        if let Ok(worktree) = primary_repo.find_worktree(wt_name)
            && canonicalize_or_normalize(worktree.path()) == canonical_target
        {
            return Some(wt_name.to_owned());
        }
    }
    None
}

fn count_unpushed_commits(
    repo: &git2::Repository,
    primary_repo: &git2::Repository,
    branch_name: Option<&str>,
) -> usize {
    let local_oid = if let Some(name) = branch_name {
        let Ok(local_branch) = repo.find_branch(name, BranchType::Local) else {
            return 0;
        };
        let Ok(oid) = local_branch
            .get()
            .peel_to_commit()
            .map(|commit| commit.id())
        else {
            return 0;
        };
        if let Ok(upstream) = local_branch.upstream()
            && let Ok(upstream_oid) = upstream.get().peel_to_commit().map(|commit| commit.id())
        {
            return repo
                .graph_ahead_behind(oid, upstream_oid)
                .map_or(0, |(ahead, _behind)| ahead);
        }
        oid
    } else {
        let Ok(oid) = repo
            .head()
            .and_then(|head| head.peel_to_commit())
            .map(|commit| commit.id())
        else {
            return 0;
        };
        oid
    };

    count_commits_outside_known_branches(repo, primary_repo, branch_name, local_oid)
}

fn count_commits_outside_known_branches(
    repo: &git2::Repository,
    primary_repo: &git2::Repository,
    branch_name: Option<&str>,
    local_oid: Oid,
) -> usize {
    let Ok(mut revwalk) = repo.revwalk() else {
        return 1;
    };
    if revwalk.push(local_oid).is_err() {
        return 1;
    }

    let mut hid_remote_ref = false;
    if let Ok(references) = repo.references_glob("refs/remotes/*") {
        for reference in references.flatten() {
            if let Ok(commit) = reference.peel_to_commit() {
                let _ = revwalk.hide(commit.id());
                hid_remote_ref = true;
            }
        }
    }

    if branch_name.is_none()
        && let Ok(references) = repo.references_glob("refs/heads/*")
    {
        for reference in references.flatten() {
            if let Ok(commit) = reference.peel_to_commit() {
                let _ = revwalk.hide(commit.id());
            }
        }
    }

    if !hid_remote_ref {
        let (primary_branch, _) = read_head_branch_and_sha(primary_repo);
        if (branch_name.is_none() || primary_branch.as_deref() != branch_name)
            && let Ok(primary_head_oid) = primary_repo
                .head()
                .and_then(|head| head.peel_to_commit())
                .map(|commit| commit.id())
        {
            let _ = revwalk.hide(primary_head_oid);
        }
    }

    revwalk
        .filter_map(Result::ok)
        .take(MAX_UNPUSHED_COMMIT_SCAN)
        .count()
}

fn count_worktree_status(target_repo: &git2::Repository) -> Result<(usize, usize), String> {
    worktree_status(target_repo, false)
}

fn worktree_status(
    target_repo: &git2::Repository,
    include_ignored: bool,
) -> Result<(usize, usize), String> {
    let mut status_opts = StatusOptions::new();
    status_opts
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .include_ignored(include_ignored)
        .include_unmodified(false);
    let statuses = target_repo
        .statuses(Some(&mut status_opts))
        .map_err(|err| format!("worktree_status_failed::{err}"))?;

    let tracked_dirty_mask = Status::INDEX_NEW
        | Status::INDEX_MODIFIED
        | Status::INDEX_DELETED
        | Status::INDEX_RENAMED
        | Status::INDEX_TYPECHANGE
        | Status::WT_MODIFIED
        | Status::WT_DELETED
        | Status::WT_TYPECHANGE
        | Status::WT_RENAMED
        | Status::CONFLICTED;

    let mut dirty_files = 0_usize;
    let mut untracked_files = 0_usize;
    for entry in statuses.iter() {
        let st = entry.status();
        if st.intersects(tracked_dirty_mask) {
            dirty_files += 1;
        } else if st.intersects(Status::WT_NEW | Status::IGNORED) {
            untracked_files += 1;
        }
    }
    Ok((dirty_files, untracked_files))
}

enum MissingWorktreeHead {
    Branch { name: String, oid: Oid },
    StaleBranch { name: String },
    Detached { oid: Oid },
    Unverified,
}

fn read_missing_worktree_head(
    primary_repo: &git2::Repository,
    worktree_name: &str,
) -> MissingWorktreeHead {
    if Path::new(worktree_name)
        .file_name()
        .and_then(std::ffi::OsStr::to_str)
        != Some(worktree_name)
    {
        return MissingWorktreeHead::Unverified;
    }
    let path = primary_repo
        .commondir()
        .join("worktrees")
        .join(worktree_name)
        .join("HEAD");
    let Ok(head) = std::fs::read_to_string(path) else {
        return MissingWorktreeHead::Unverified;
    };
    let head = head.trim();
    if let Some(reference) = head.strip_prefix("ref: ") {
        let Some(branch) = reference.strip_prefix("refs/heads/") else {
            return MissingWorktreeHead::Unverified;
        };
        if let Ok(commit) = primary_repo
            .find_reference(reference)
            .and_then(|resolved| resolved.peel_to_commit())
        {
            return MissingWorktreeHead::Branch {
                name: branch.to_owned(),
                oid: commit.id(),
            };
        }
        return MissingWorktreeHead::StaleBranch {
            name: branch.to_owned(),
        };
    }
    let Ok(oid) = Oid::from_str(head) else {
        return MissingWorktreeHead::Unverified;
    };
    if primary_repo.find_commit(oid).is_ok() {
        MissingWorktreeHead::Detached { oid }
    } else {
        MissingWorktreeHead::Unverified
    }
}

pub(crate) fn inspect_worktree_safety_in_repo(
    repo: &git2::Repository,
    worktree_path: &Path,
) -> Result<WorktreeSafetyReport, String> {
    let (primary_repo, primary_root, common) = open_primary_repo(repo)?;
    let normalized_target = canonicalize_or_normalize(worktree_path);

    match std::fs::symlink_metadata(worktree_path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if normalized_target == primary_root {
                return Ok(WorktreeSafetyReport {
                    path: normalized_target.to_string_lossy().into_owned(),
                    exists: false,
                    is_primary: true,
                    dirty_files: 0,
                    untracked_files: 0,
                    unpushed_commits: 0,
                    safe_to_remove: false,
                    branch: None,
                    head_sha: None,
                });
            }
            if let Some(name) = find_registered_worktree_name(&primary_repo, &normalized_target) {
                let (branch, head_sha, unpushed_commits, safe_to_remove) =
                    match read_missing_worktree_head(&primary_repo, &name) {
                        MissingWorktreeHead::Branch { name, oid } => {
                            (Some(name), Some(oid.to_string()), 0, true)
                        }
                        MissingWorktreeHead::StaleBranch { name } => (Some(name), None, 0, true),
                        MissingWorktreeHead::Detached { oid } => {
                            let unpushed = count_commits_outside_known_branches(
                                &primary_repo,
                                &primary_repo,
                                None,
                                oid,
                            );
                            (None, Some(oid.to_string()), unpushed, unpushed == 0)
                        }
                        MissingWorktreeHead::Unverified => (None, None, 0, false),
                    };
                return Ok(WorktreeSafetyReport {
                    path: normalized_target.to_string_lossy().into_owned(),
                    exists: false,
                    is_primary: false,
                    dirty_files: 0,
                    untracked_files: 0,
                    unpushed_commits,
                    safe_to_remove,
                    branch,
                    head_sha,
                });
            }
            return Err(
                "worktree_mismatch::Worktree path does not belong to this repository".to_owned(),
            );
        }
        Err(err) => return Err(format!("worktree_inspect_failed::{err}")),
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err("worktree_invalid::Worktree path is not a regular directory".to_owned());
            }
        }
    }

    let canonical_target = worktree_path
        .canonicalize()
        .map_err(|err| format!("worktree_inspect_failed::{err}"))?;
    let target_repo = git2::Repository::open_ext(
        &canonical_target,
        RepositoryOpenFlags::NO_SEARCH,
        &[] as &[&std::ffi::OsStr],
    )
    .map_err(|_| "worktree_mismatch::Path is not a Git worktree".to_owned())?;

    let target_common = target_repo
        .commondir()
        .canonicalize()
        .map_err(|_| UNAVAILABLE.to_owned())?;
    if target_common != common {
        return Err(
            "worktree_mismatch::Worktree does not belong to the active repository".to_owned(),
        );
    }

    let is_primary = !target_repo.is_worktree() || canonical_target == primary_root;
    // Removal also drops ignored content. Include it in the warning shown by
    // both manual cleanup and the Agent worktree list before allowing force.
    let (dirty_files, untracked_files) = worktree_status(&target_repo, !is_primary)?;
    let (branch, head_sha) = read_head_branch_and_sha(&target_repo);
    let unpushed_commits = count_unpushed_commits(&target_repo, &primary_repo, branch.as_deref());
    let safe_to_remove =
        !is_primary && dirty_files == 0 && untracked_files == 0 && unpushed_commits == 0;

    Ok(WorktreeSafetyReport {
        path: canonical_target.to_string_lossy().into_owned(),
        exists: true,
        is_primary,
        dirty_files,
        untracked_files,
        unpushed_commits,
        safe_to_remove,
        branch,
        head_sha,
    })
}

pub(super) fn preserve_managed_worktree_head_in_repo(
    repo: &git2::Repository,
    worktree_path: &Path,
    expected_head: &str,
) -> Result<String, String> {
    let (primary_repo, primary_root, _) = open_primary_repo(repo)?;
    let target = verify_managed_worktree_target(&primary_root, worktree_path)?;
    if find_registered_worktree_name(&primary_repo, &target).is_none() {
        return Err(
            "worktree_not_found::Worktree is not registered with this repository".to_owned(),
        );
    }
    let report = inspect_worktree_safety_in_repo(repo, &target)?;
    if report.is_primary
        || report.branch.is_some()
        || report.head_sha.as_deref() != Some(expected_head)
    {
        return Err(
            "worktree_head_changed::The detached Worktree HEAD changed. Refresh and try again."
                .to_owned(),
        );
    }

    let oid = Oid::from_str(expected_head).map_err(|err| format!("invalid_git_ref::{err}"))?;
    let branch = format!("nodalstudio-preserve/{oid}");
    let reference = format!("refs/heads/{branch}");
    match primary_repo.reference(&reference, oid, false, "Preserve managed Worktree HEAD") {
        Ok(_) => Ok(branch),
        Err(err) if err.code() == git2::ErrorCode::Exists => {
            if primary_repo
                .find_reference(&reference)
                .ok()
                .and_then(|existing| existing.target())
                == Some(oid)
            {
                Ok(branch)
            } else {
                Err(format!("worktree_preserve_failed::{err}"))
            }
        }
        Err(err) => Err(format!("worktree_preserve_failed::{err}")),
    }
}

/// Inspects a worktree for uncommitted changes, untracked files, and unpushed commits.
///
/// # Errors
/// Returns an error string when the project is stale or `worktree_path` does not belong to the same repository.
#[tauri::command]
pub(crate) async fn code_review_inspect_worktree_safety(
    project_id: String,
    worktree_path: String,
    state: State<'_, ReviewState>,
) -> Result<WorktreeSafetyReport, String> {
    let project = resolve_active_project(&state, &project_id)?;
    tokio::task::spawn_blocking(move || {
        let directory = project.directory()?;
        let repo = open_git(&directory, &project.root)?;
        inspect_worktree_safety_in_repo(&repo, Path::new(&worktree_path))
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?
}

pub(crate) fn remove_managed_worktree_in_repo(
    repo: &git2::Repository,
    worktree_path: &Path,
    force: bool,
) -> Result<(), String> {
    let report = inspect_worktree_safety_in_repo(repo, worktree_path)?;
    if report.is_primary {
        return Err(
            "worktree_is_primary::Cannot remove the primary repository worktree".to_owned(),
        );
    }

    let (primary_repo, primary_root, _) = open_primary_repo(repo)?;
    let target_path = verify_managed_worktree_target(&primary_root, Path::new(&report.path))?;
    if target_path == primary_root {
        return Err(
            "worktree_is_primary::Cannot remove the primary repository worktree".to_owned(),
        );
    }
    if repo
        .workdir()
        .is_some_and(|active_dir| canonicalize_or_normalize(active_dir) == target_path)
    {
        return Err(
            "worktree_is_active::Switch away from this worktree before removing it".to_owned(),
        );
    }

    if !report.exists && !report.safe_to_remove {
        if report.head_sha.is_some() && report.branch.is_none() {
            return Err("worktree_head_unverified::Preserve the missing Worktree HEAD before removing its registration".to_owned());
        }
        if !force {
            return Err("worktree_head_unverified::Missing Worktree HEAD could not be verified. Use force cleanup to remove its stale registration.".to_owned());
        }
    }

    if !report.safe_to_remove && !force {
        return Err(
            "worktree_not_clean::Worktree has uncommitted changes or unpushed commits".to_owned(),
        );
    }

    let wt_name = find_registered_worktree_name(&primary_repo, &target_path).ok_or_else(|| {
        "worktree_not_found::Worktree is not registered with this repository".to_owned()
    })?;
    let worktree = primary_repo
        .find_worktree(&wt_name)
        .map_err(|err| format!("worktree_not_found::{err}"))?;
    let registered_target = verify_managed_worktree_target(&primary_root, worktree.path())?;
    if registered_target != target_path {
        return Err(
            "worktree_not_managed::Registered worktree path does not match managed target"
                .to_owned(),
        );
    }

    let mut prune_opts = WorktreePruneOptions::new();
    prune_opts.working_tree(true).valid(true);
    if force {
        prune_opts.locked(true);
    }
    worktree
        .prune(Some(&mut prune_opts))
        .map_err(|err| format!("worktree_prune_failed::{err}"))?;

    if let Ok(meta) = std::fs::symlink_metadata(&target_path)
        && !meta.file_type().is_symlink()
        && meta.is_dir()
    {
        std::fs::remove_dir_all(&target_path)
            .map_err(|err| format!("worktree_remove_dir_failed::{err}"))?;
    }

    let _ = crate::file_access::forget(&target_path);
    Ok(())
}

/// Safely prunes and removes a managed Git worktree belonging to the active repository.
///
/// # Errors
/// Returns an error string when the worktree is primary, outside the repository, unclean without `force`, or removal fails.
#[tauri::command]
pub(crate) async fn code_review_remove_managed_worktree(
    project_id: String,
    worktree_path: String,
    force: bool,
    state: State<'_, ReviewState>,
    cli_state: State<'_, crate::commands::agent_cli_driver::AgentCliState>,
    terminal_state: State<'_, crate::terminal::TerminalState>,
) -> Result<(), String> {
    #[cfg(feature = "mac-app-store")]
    {
        drop((
            project_id,
            worktree_path,
            force,
            state,
            cli_state,
            terminal_state,
        ));
        Err(SANDBOX_GIT_UNAVAILABLE.to_owned())
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let project = resolve_active_project(&state, &project_id)?;
        let gate = super::managed_worktree::WORKTREE_ACTIVITY_GATE.lock().await;
        let active_cli_paths = cli_state.active_worktree_paths();
        let active_terminal_cwds = terminal_state.active_session_cwds();
        tokio::task::spawn_blocking(move || {
            let _gate = gate;
            let directory = project.directory()?;
            let repo = open_git(&directory, &project.root)?;
            super::managed_worktree::remove_idle_managed_worktree(
                &repo,
                Path::new(&worktree_path),
                &active_cli_paths,
                &active_terminal_cwds,
                force,
            )
        })
        .await
        .map_err(|_| UNAVAILABLE.to_owned())?
    }
}

// Inspect object sizes before libgit2 can load file bodies for rename
// similarity or patch statistics. Count repeated blobs against the budget.
fn skip_pr_stats(repo: &git2::Repository, diff: &git2::Diff<'_>) -> Result<HashSet<Oid>, String> {
    let odb = repo.odb().map_err(|_| UNAVAILABLE)?;
    let mut skipped = HashSet::new();
    let mut remaining = MAX_PR_STATS_BYTES;
    for delta in diff.deltas().take(MAX_PR_DIFF_FILES) {
        for file in [delta.old_file(), delta.new_file()] {
            let id = file.id();
            if id.is_zero() || skipped.contains(&id) {
                continue;
            }
            if file.mode() == git2::FileMode::Commit {
                skipped.insert(id);
                continue;
            }
            let (size, _) = odb.read_header(id).map_err(|_| UNAVAILABLE)?;
            let size = size as u64;
            if size > MAX_PR_BLOB_BYTES || size > remaining {
                skipped.insert(id);
                continue;
            }
            remaining -= size;
            let blob = repo.find_blob(id).map_err(|_| UNAVAILABLE)?;
            if blob.content().contains(&0) || std::str::from_utf8(blob.content()).is_err() {
                skipped.insert(id);
            }
        }
    }
    Ok(skipped)
}

fn pr_line_counts(
    diff: &git2::Diff<'_>,
    idx: usize,
    delta: &git2::DiffDelta<'_>,
    skipped: &HashSet<Oid>,
) -> (usize, usize) {
    if skipped.contains(&delta.old_file().id()) || skipped.contains(&delta.new_file().id()) {
        return (0, 0);
    }
    let (_, additions, deletions) = Patch::from_diff(diff, idx)
        .ok()
        .flatten()
        .and_then(|patch| patch.line_stats().ok())
        .unwrap_or_default();
    (additions, deletions)
}

fn pr_diff_files_in_repo(
    repo: &git2::Repository,
    base_sha: &str,
    head_sha: &str,
) -> Result<PrDiffSummary, String> {
    let base_commit = resolve_commit(repo, base_sha)?;
    let head_commit = resolve_commit(repo, head_sha)?;
    let merge_base_oid = repo
        .merge_base(base_commit.id(), head_commit.id())
        .map_err(|err| format!("pr_diff_merge_base_failed::{err}"))?;
    let merge_base_tree = repo
        .find_commit(merge_base_oid)
        .and_then(|commit| commit.tree())
        .map_err(|err| format!("pr_diff_tree_failed::{err}"))?;
    let head_tree = head_commit
        .tree()
        .map_err(|err| format!("pr_diff_tree_failed::{err}"))?;

    let mut diff_opts = DiffOptions::new();
    diff_opts
        .ignore_submodules(true)
        .skip_binary_check(true)
        .max_size(i64::try_from(MAX_PR_BLOB_BYTES).unwrap_or(i64::MAX));
    let mut diff = repo
        .diff_tree_to_tree(
            Some(&merge_base_tree),
            Some(&head_tree),
            Some(&mut diff_opts),
        )
        .map_err(|err| format!("pr_diff_failed::{err}"))?;

    let skipped = skip_pr_stats(repo, &diff)?;
    if diff.deltas().len() <= MAX_PR_DIFF_FILES {
        diff.find_similar(Some(
            DiffFindOptions::new()
                .renames(true)
                .rename_limit(100)
                .exact_match_only(!skipped.is_empty()),
        ))
        .map_err(|err| format!("pr_diff_failed::{err}"))?;
    }

    let total_files = diff.deltas().len();
    let delta_count = total_files.min(MAX_PR_DIFF_FILES);
    let mut files = Vec::with_capacity(delta_count);
    for idx in 0..delta_count {
        let Some(delta) = diff.get_delta(idx) else {
            continue;
        };
        let status = match delta.status() {
            Delta::Added | Delta::Copied => "added",
            Delta::Deleted => "deleted",
            Delta::Renamed => "renamed",
            _ => "modified",
        };
        let old_path = delta
            .old_file()
            .path_bytes()
            .and_then(|bytes| std::str::from_utf8(bytes).ok());
        let new_path = delta
            .new_file()
            .path_bytes()
            .and_then(|bytes| std::str::from_utf8(bytes).ok());

        let (path, previous_path) = match delta.status() {
            Delta::Deleted => {
                let Some(path) = old_path else { continue };
                (path.to_owned(), None)
            }
            Delta::Renamed => {
                let Some(path) = new_path.or(old_path) else {
                    continue;
                };
                let prev = old_path.filter(|old| *old != path).map(str::to_owned);
                (path.to_owned(), prev)
            }
            _ => {
                let Some(path) = new_path.or(old_path) else {
                    continue;
                };
                (path.to_owned(), None)
            }
        };

        let (additions, deletions) = pr_line_counts(&diff, idx, &delta, &skipped);
        files.push(PrDiffFileEntry {
            path,
            previous_path,
            status: status.to_owned(),
            additions: u32::try_from(additions).unwrap_or(u32::MAX),
            deletions: u32::try_from(deletions).unwrap_or(u32::MAX),
        });
    }

    Ok(PrDiffSummary {
        base_sha: base_commit.id().to_string(),
        head_sha: head_commit.id().to_string(),
        merge_base_sha: merge_base_oid.to_string(),
        total_files,
        limited: files.len() < total_files,
        files,
    })
}

/// Computes an explicit three-dot diff (`base_sha...head_sha`) summary using pure `git2`.
///
/// # Errors
/// Returns an error string when the project is stale, commits cannot be resolved, or merge-base/diff computation fails.
#[tauri::command]
pub(crate) async fn code_review_pr_diff_files(
    project_id: String,
    base_sha: String,
    head_sha: String,
    state: State<'_, ReviewState>,
) -> Result<PrDiffSummary, String> {
    let project = resolve_active_project(&state, &project_id)?;
    tokio::task::spawn_blocking(move || {
        let directory = project.directory()?;
        let repo = open_git(&directory, &project.root)?;
        pr_diff_files_in_repo(&repo, &base_sha, &head_sha)
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?
}

enum TreeBlobText {
    Missing,
    Unavailable,
    Text(String),
    Binary,
}

fn read_tree_blob_text(
    repo: &git2::Repository,
    tree: &git2::Tree<'_>,
    path: &Path,
) -> TreeBlobText {
    let entry = match tree.get_path(path) {
        Ok(entry) => entry,
        Err(err) if err.code() == git2::ErrorCode::NotFound => return TreeBlobText::Missing,
        Err(_) => return TreeBlobText::Unavailable,
    };
    let id = entry.id();
    if id.is_zero() {
        return TreeBlobText::Unavailable;
    }
    let Ok((size, _)) = repo.odb().and_then(|odb| odb.read_header(id)) else {
        return TreeBlobText::Unavailable;
    };
    if size as u64 > MAX_PR_BLOB_BYTES {
        return TreeBlobText::Binary;
    }
    let Ok(blob) = repo.find_blob(id) else {
        return TreeBlobText::Unavailable;
    };
    let bytes = blob.content();
    if bytes.len() as u64 > MAX_PR_BLOB_BYTES || bytes.contains(&0) {
        return TreeBlobText::Binary;
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => TreeBlobText::Text(text.to_owned()),
        Err(_) => TreeBlobText::Binary,
    }
}

fn pr_diff_file_content_in_repo(
    repo: &git2::Repository,
    base_sha: &str,
    head_sha: &str,
    path: &str,
    previous_path: Option<&str>,
) -> Result<PrDiffFileContent, String> {
    let after_rel = review_relative_path(path, false)
        .map_err(|_| "invalid_diff_path::Invalid file path".to_owned())?;
    let before_rel = match previous_path {
        Some(prev) => review_relative_path(prev, false)
            .map_err(|_| "invalid_diff_path::Invalid previous file path".to_owned())?,
        None => after_rel.clone(),
    };

    let base_commit = resolve_commit(repo, base_sha)?;
    let head_commit = resolve_commit(repo, head_sha)?;
    let merge_base_oid = repo
        .merge_base(base_commit.id(), head_commit.id())
        .map_err(|err| format!("pr_diff_merge_base_failed::{err}"))?;
    let merge_base_tree = repo
        .find_commit(merge_base_oid)
        .and_then(|commit| commit.tree())
        .map_err(|err| format!("pr_diff_tree_failed::{err}"))?;
    let head_tree = head_commit
        .tree()
        .map_err(|err| format!("pr_diff_tree_failed::{err}"))?;

    let before = read_tree_blob_text(repo, &merge_base_tree, &before_rel);
    let after = read_tree_blob_text(repo, &head_tree, &after_rel);

    match (before, after) {
        (TreeBlobText::Unavailable, _) | (_, TreeBlobText::Unavailable) => Err(UNAVAILABLE.into()),
        (TreeBlobText::Binary, _) | (_, TreeBlobText::Binary) => Ok(PrDiffFileContent {
            path: path.to_owned(),
            before: String::new(),
            after: String::new(),
            binary: true,
        }),
        (before_val, after_val) => {
            let before_text = match before_val {
                TreeBlobText::Text(text) => text,
                _ => String::new(),
            };
            let after_text = match after_val {
                TreeBlobText::Text(text) => text,
                _ => String::new(),
            };
            Ok(PrDiffFileContent {
                path: path.to_owned(),
                before: before_text,
                after: after_text,
                binary: false,
            })
        }
    }
}

/// Reads before/after file contents for a path in an explicit three-dot diff (`base_sha...head_sha`).
///
/// # Errors
/// Returns an error string when the project is stale, path is invalid, or Git objects cannot be resolved.
#[tauri::command]
pub(crate) async fn code_review_pr_diff_file_content(
    project_id: String,
    base_sha: String,
    head_sha: String,
    path: String,
    previous_path: Option<String>,
    state: State<'_, ReviewState>,
) -> Result<PrDiffFileContent, String> {
    let project = resolve_active_project(&state, &project_id)?;
    tokio::task::spawn_blocking(move || {
        let directory = project.directory()?;
        let repo = open_git(&directory, &project.root)?;
        pr_diff_file_content_in_repo(&repo, &base_sha, &head_sha, &path, previous_path.as_deref())
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?
}

#[cfg(not(feature = "mac-app-store"))]
fn scrub_embedded_url_credentials(raw: &str) -> String {
    let mut result = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(scheme_pos) = rest.find("://") {
        let after_scheme = scheme_pos + 3;
        let prefix = &rest[..after_scheme];
        result.push_str(prefix);
        rest = &rest[after_scheme..];
        let lower_prefix = prefix.to_ascii_lowercase();
        let is_http = lower_prefix.ends_with("http://") || lower_prefix.ends_with("https://");
        let authority_end = rest
            .find(|c: char| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '\'' | '"'))
            .unwrap_or(rest.len());
        let authority = &rest[..authority_end];
        if is_http && let Some(at_idx) = authority.rfind('@') {
            result.push_str(&authority[at_idx + 1..]);
        } else {
            result.push_str(authority);
        }
        rest = &rest[authority_end..];
    }
    result.push_str(rest);
    result
}

#[cfg(not(feature = "mac-app-store"))]
fn truncate_git_output(raw: &str) -> String {
    let sanitized = scrub_embedded_url_credentials(raw);
    let trimmed = sanitized.trim();
    if trimmed.chars().count() <= MAX_GIT_OUTPUT_CHARS {
        return trimmed.to_owned();
    }
    let mut out: String = trimmed.chars().take(MAX_GIT_OUTPUT_CHARS).collect();
    out.push_str("...");
    out
}

#[cfg(not(feature = "mac-app-store"))]
fn repo_has_custom_ssh_command(repo_root: &Path) -> bool {
    git2::Repository::open(repo_root)
        .ok()
        .and_then(|repo| repo.config().ok())
        .and_then(|cfg| cfg.get_string("core.sshCommand").ok())
        .is_some_and(|val| !val.trim().is_empty())
}

#[cfg(not(feature = "mac-app-store"))]
async fn run_git_network_command(
    repo_root: &Path,
    args: &[&str],
    error_prefix: &str,
) -> Result<String, String> {
    run_git_command(repo_root, args, error_prefix, None, None).await
}

#[cfg(not(feature = "mac-app-store"))]
async fn run_git_command(
    repo_root: &Path,
    args: &[&str],
    error_prefix: &str,
    input: Option<&[u8]>,
    index_path: Option<&Path>,
) -> Result<String, String> {
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;

    let git_bin = crate::commands::agent_tools::find_binary_on_system("git")
        .unwrap_or_else(|| PathBuf::from("git"));
    let mut cmd = tokio::process::Command::new(git_bin);
    cmd.current_dir(repo_root)
        .args(["-c", "credential.interactive=never"])
        .args(args)
        // Repository selection belongs to the active authorized project, never
        // to a Git command that happened to launch the application.
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_COMMON_DIR")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_NAMESPACE")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("GIT_ASKPASS", "")
        .env("SSH_ASKPASS", "")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .kill_on_drop(true);
    if let Some(index_path) = index_path {
        cmd.env("GIT_INDEX_FILE", index_path);
    }
    if std::env::var_os("GIT_SSH_COMMAND").is_none() && !repo_has_custom_ssh_command(repo_root) {
        cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
    }
    if let Some(path_env) = crate::commands::agent_tools::resolved_shell_path_env() {
        cmd.env("PATH", path_env);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);

    let operation = async {
        let Some(input) = input else {
            return cmd.output().await;
        };
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| std::io::Error::other("Git stdin unavailable"))?;
        let write = async move { stdin.write_all(input).await };
        let (sent, output) = tokio::join!(write, child.wait_with_output());
        let output = output?;
        if output.status.success() {
            sent?;
        }
        Ok(output)
    };
    let output = tokio::time::timeout(GIT_NETWORK_TIMEOUT, operation)
        .await
        .map_err(|_| {
            if index_path.is_some() {
                COMMIT_UNKNOWN.to_owned()
            } else {
                format!("{error_prefix}::Git command timed out")
            }
        })?
        .map_err(|err| format!("{error_prefix}::Could not run git: {err}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        let detail = if stderr.trim().is_empty() {
            truncate_git_output(&stdout)
        } else {
            truncate_git_output(&stderr)
        };
        let detail = if detail.is_empty() {
            format!("exit status {}", output.status)
        } else {
            detail
        };
        return Err(format!("{error_prefix}::{detail}"));
    }

    let combined = match (stdout.trim().is_empty(), stderr.trim().is_empty()) {
        (true, true) => String::new(),
        (false, true) => truncate_git_output(&stdout),
        (true, false) => truncate_git_output(&stderr),
        (false, false) => truncate_git_output(&format!("{}\n{}", stdout.trim(), stderr.trim())),
    };
    Ok(combined)
}

fn ensure_online(app_state: &crate::AppState) -> Result<(), String> {
    if *app_state.subscribe_offline().borrow() {
        return Err(github_err(
            ERR_OFFLINE,
            "Offline mode is enabled. Disable offline mode in Settings to run Git network operations.",
        ));
    }
    Ok(())
}

#[cfg(not(feature = "mac-app-store"))]
async fn fetch_git_commit(
    repo_root: PathBuf,
    remote: &str,
    source: &str,
) -> Result<String, String> {
    let temp_ref = format!("refs/nodalstudio/fetch/{}", uuid::Uuid::new_v4());
    let fetch_spec = format!("{source}:{temp_ref}");
    run_git_network_command(
        &repo_root,
        &[
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--",
            remote,
            &fetch_spec,
        ],
        "git_fetch_failed",
    )
    .await?;
    tokio::task::spawn_blocking(move || {
        let repo =
            git2::Repository::open(&repo_root).map_err(|err| format!("git_fetch_failed::{err}"))?;
        let mut reference = repo
            .find_reference(&temp_ref)
            .map_err(|err| format!("git_fetch_failed::{err}"))?;
        let commit = reference
            .peel_to_commit()
            .map(|commit| commit.id().to_string());
        reference
            .delete()
            .map_err(|err| format!("git_fetch_failed::{err}"))?;
        commit.map_err(|err| format!("git_fetch_failed::{err}"))
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?
}

/// Fetches a single remote ref and returns its commit ID.
///
/// Under `mac-app-store`, returns `sandbox_git_unavailable::...` without spawning external Git binaries.
///
/// # Errors
/// Returns an error string when offline mode is enabled, under MAS, on invalid arguments, missing remote, or fetch failure.
#[tauri::command]
#[cfg_attr(
    feature = "mac-app-store",
    allow(clippy::unused_async, clippy::needless_pass_by_value)
)]
pub(crate) async fn code_review_git_fetch_ref(
    project_id: String,
    remote: String,
    refspec: String,
    state: State<'_, ReviewState>,
    app_state: State<'_, crate::AppState>,
) -> Result<String, String> {
    ensure_online(&app_state)?;
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (project_id, remote, refspec, state);
        Err(SANDBOX_GIT_UNAVAILABLE.to_owned())
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let remote = validate_git_remote_name(&remote)?;
        let refspec = validate_git_refspec(&refspec)?;
        let source = refspec.strip_prefix('+').unwrap_or(&refspec);
        if source.contains(':') {
            return Err("invalid_git_refspec::Expected a single remote ref".to_owned());
        }
        let project = resolve_active_project(&state, &project_id)?;
        let remote_check = remote.clone();
        let repo_root = tokio::task::spawn_blocking(move || {
            let directory = project.directory()?;
            let repo = open_git(&directory, &project.root)?;
            repo.find_remote(&remote_check)
                .map_err(|_| format!("git_remote_not_found::Remote '{remote_check}' not found"))?;
            project
                .root
                .canonicalize()
                .map_err(|_| UNAVAILABLE.to_owned())
        })
        .await
        .map_err(|_| UNAVAILABLE.to_owned())??;

        fetch_git_commit(repo_root, &remote, source).await
    }
}

#[cfg(not(feature = "mac-app-store"))]
fn branch_push_refspec(
    branch: &str,
    local_head: &str,
    expected_head: Option<&str>,
) -> Result<String, String> {
    let destination = format!("refs/heads/{branch}");
    let source = match expected_head {
        Some(expected) if expected == local_head => local_head,
        Some(_) => {
            return Err(
                "git_branch_head_changed::The local branch moved after verification".to_owned(),
            );
        }
        None => &destination,
    };
    Ok(format!("{source}:{destination}"))
}

/// Pushes a validated local branch or its verified commit to a configured Git remote.
///
/// Under `mac-app-store`, returns `sandbox_git_unavailable::...` without spawning external Git binaries.
///
/// # Errors
/// Returns an error string when offline mode is enabled, under MAS, on invalid arguments, missing remote/branch, or push failure.
#[tauri::command]
#[cfg_attr(
    feature = "mac-app-store",
    allow(clippy::unused_async, clippy::needless_pass_by_value)
)]
pub(crate) async fn code_review_git_push_branch(
    project_id: String,
    remote: String,
    branch: String,
    set_upstream: bool,
    expected_head_sha: Option<String>,
    state: State<'_, ReviewState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitPushResult, String> {
    ensure_online(&app_state)?;
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (
            project_id,
            remote,
            branch,
            set_upstream,
            expected_head_sha,
            state,
        );
        Err(SANDBOX_GIT_UNAVAILABLE.to_owned())
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let remote = validate_git_remote_name(&remote)?;
        let branch = validate_git_branch_name(&branch)?;
        let project = resolve_active_project(&state, &project_id)?;
        let remote_check = remote.clone();
        let branch_check = branch.clone();
        let (repo_root, head_sha) = tokio::task::spawn_blocking(move || {
            let directory = project.directory()?;
            let repo = open_git(&directory, &project.root)?;
            repo.find_remote(&remote_check)
                .map_err(|_| format!("git_remote_not_found::Remote '{remote_check}' not found"))?;
            let local_branch =
                repo.find_branch(&branch_check, BranchType::Local)
                    .map_err(|_| {
                        format!("git_branch_not_found::Local branch '{branch_check}' not found")
                    })?;
            let head_sha = local_branch
                .get()
                .peel_to_commit()
                .map_err(|err| format!("git_branch_unborn::{err}"))?
                .id()
                .to_string();
            let root = project
                .root
                .canonicalize()
                .map_err(|_| UNAVAILABLE.to_owned())?;
            Ok::<_, String>((root, head_sha))
        })
        .await
        .map_err(|_| UNAVAILABLE.to_owned())??;

        // A verified push must keep its source even if the branch moves while Git starts.
        let refspec = branch_push_refspec(&branch, &head_sha, expected_head_sha.as_deref())?;
        let mut args = vec!["push"];
        if set_upstream && expected_head_sha.is_none() {
            args.push("-u");
        }
        args.push("--");
        args.push(&remote);
        args.push(&refspec);

        let output = run_git_network_command(&repo_root, &args, "git_push_failed").await?;
        Ok(GitPushResult {
            remote,
            branch,
            head_sha,
            output,
        })
    }
}

#[cfg(not(feature = "mac-app-store"))]
const PUSH_TARGET_UNCLEAR: &str = "git_push_target_unclear::Configure a single destination for this branch or push explicitly in Terminal.";

#[cfg(not(feature = "mac-app-store"))]
struct CurrentPushTarget {
    remote: String,
    branch: String,
    publish: bool,
}

#[cfg(not(feature = "mac-app-store"))]
fn config_values(config: &git2::Config, key: &str) -> Result<Vec<String>, String> {
    let mut entries = match config.multivar(key, None) {
        Ok(entries) => entries,
        Err(err) if err.code() == git2::ErrorCode::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(format!("git_config_failed::{err}")),
    };
    let mut values = Vec::new();
    while let Some(entry) = entries.next() {
        values.push(
            entry
                .map_err(|err| format!("git_config_failed::{err}"))?
                .value()
                .map_err(|err| format!("git_config_failed::{err}"))?
                .into(),
        );
    }
    Ok(values)
}

#[cfg(not(feature = "mac-app-store"))]
fn current_push_target(repo: &git2::Repository, branch: &str) -> Result<CurrentPushTarget, String> {
    let config = repo
        .config()
        .map_err(|err| format!("git_config_failed::{err}"))?;
    let branch_remote = config.get_string(&format!("branch.{branch}.remote")).ok();
    let tracked = config_values(&config, &format!("branch.{branch}.merge"))?;
    let fallback = || {
        if repo.find_remote("origin").is_ok() {
            return Some("origin".to_owned());
        }
        let remotes = repo.remotes().ok()?;
        (remotes.len() == 1)
            .then(|| remotes.get(0).ok().flatten().map(str::to_owned))
            .flatten()
    };
    let remote = config
        .get_string(&format!("branch.{branch}.pushremote"))
        .or_else(|_| config.get_string("remote.pushdefault"))
        .ok()
        .or_else(|| branch_remote.clone())
        .or_else(fallback)
        .ok_or(PUSH_TARGET_UNCLEAR)?;
    let remote = validate_git_remote_name(&remote).map_err(|_| PUSH_TARGET_UNCLEAR.to_owned())?;
    if remote == "."
        || repo.find_remote(&remote).is_err()
        || config
            .get_bool(&format!("remote.{remote}.mirror"))
            .unwrap_or(false)
    {
        return Err(PUSH_TARGET_UNCLEAR.into());
    }
    let triangular = branch_remote.as_ref().is_some_and(|name| name != &remote);
    let source = format!("refs/heads/{branch}");
    let configured = config_values(&config, &format!("remote.{remote}.push"))?;
    let (destination, publish) = if let [spec] = configured.as_slice() {
        let (from, to) = spec.split_once(':').ok_or(PUSH_TARGET_UNCLEAR)?;
        if from != source {
            return Err(PUSH_TARGET_UNCLEAR.into());
        }
        (
            to.strip_prefix("refs/heads/").ok_or(PUSH_TARGET_UNCLEAR)?,
            false,
        )
    } else if configured.is_empty() {
        let mode = config
            .get_string("push.default")
            .unwrap_or_else(|_| "simple".into());
        let upstream = match tracked.as_slice() {
            [target] => Some(
                target
                    .strip_prefix("refs/heads/")
                    .ok_or(PUSH_TARGET_UNCLEAR)?,
            ),
            [] => None,
            _ => return Err(PUSH_TARGET_UNCLEAR.into()),
        };
        match mode.as_str() {
            "current" => (branch, upstream.is_none() && !triangular),
            "simple" if triangular || upstream.is_none_or(|target| target == branch) => {
                (branch, upstream.is_none() && !triangular)
            }
            "upstream" | "tracking" if !triangular && branch_remote.is_some() => {
                (upstream.ok_or(PUSH_TARGET_UNCLEAR)?, false)
            }
            _ => return Err(PUSH_TARGET_UNCLEAR.into()),
        }
    } else {
        return Err(PUSH_TARGET_UNCLEAR.into());
    };
    let branch =
        validate_git_branch_name(destination).map_err(|_| PUSH_TARGET_UNCLEAR.to_owned())?;
    Ok(CurrentPushTarget {
        remote,
        branch,
        publish,
    })
}

/// Pushes only the selected commit to the current branch's configured destination.
#[tauri::command]
#[cfg_attr(
    feature = "mac-app-store",
    allow(clippy::unused_async, clippy::needless_pass_by_value)
)]
pub(crate) async fn code_review_git_push_current(
    project_id: String,
    branch: String,
    expected_head: String,
    state: State<'_, ReviewState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitPushResult, String> {
    ensure_online(&app_state)?;
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (project_id, branch, expected_head, state);
        Err(SANDBOX_GIT_UNAVAILABLE.into())
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let project = resolve_active_project(&state, &project_id)?;
        let oid = Oid::from_str(&expected_head).map_err(|_| STALE.to_owned())?;
        let local = validate_git_branch_name(&branch)?;
        let checked_branch = local.clone();
        let (root, target) = tokio::task::spawn_blocking(move || {
            let directory = project.directory()?;
            let repo = open_git(&directory, &project.root)?;
            if read_head_branch_and_sha(&repo)
                != (Some(checked_branch.clone()), Some(oid.to_string()))
            {
                return Err(STALE.into());
            }
            let target = current_push_target(&repo, &checked_branch)?;
            Ok::<_, String>((project.root.clone(), target))
        })
        .await
        .map_err(|_| UNAVAILABLE.to_owned())??;
        push_current_commit(&root, &local, oid, target).await
    }
}

#[cfg(not(feature = "mac-app-store"))]
async fn push_current_commit(
    root: &Path,
    local: &str,
    oid: Oid,
    target: CurrentPushTarget,
) -> Result<GitPushResult, String> {
    let refspec = format!("{oid}:refs/heads/{}", target.branch);
    let mut output = run_git_network_command(
        root,
        &[
            "push",
            "--no-follow-tags",
            "--recurse-submodules=no",
            "--",
            &target.remote,
            &refspec,
        ],
        "git_push_failed",
    )
    .await?;
    if target.publish {
        let tracking = format!("{}/{}", target.remote, target.branch);
        if let Err(err) = run_git_network_command(
            root,
            &["branch", "--set-upstream-to", &tracking, "--", local],
            "git_tracking_failed",
        )
        .await
        {
            output.push('\n');
            output.push_str(&err);
        }
    }
    Ok(GitPushResult {
        remote: target.remote,
        branch: target.branch,
        head_sha: oid.to_string(),
        output,
    })
}

fn has_dirty_tracked_changes(repo: &git2::Repository) -> Result<bool, String> {
    let mut opts = StatusOptions::new();
    opts.include_untracked(false)
        .include_ignored(false)
        .include_unmodified(false)
        .exclude_submodules(true);
    let statuses = repo
        .statuses(Some(&mut opts))
        .map_err(|err| format!("git_status_failed::{err}"))?;
    Ok(statuses.iter().any(|entry| {
        let status = entry.status();
        status.intersects(
            Status::INDEX_NEW
                | Status::INDEX_MODIFIED
                | Status::INDEX_DELETED
                | Status::INDEX_RENAMED
                | Status::INDEX_TYPECHANGE
                | Status::WT_MODIFIED
                | Status::WT_DELETED
                | Status::WT_RENAMED
                | Status::WT_TYPECHANGE
                | Status::CONFLICTED,
        )
    }))
}

#[cfg(not(feature = "mac-app-store"))]
fn resolve_sync_remote_and_branch(
    repo: &git2::Repository,
    requested_remote: Option<&str>,
) -> Result<(String, Option<String>), String> {
    let (current_branch, _) = read_head_branch_and_sha(repo);

    if let Some(raw) = requested_remote.map(str::trim).filter(|s| !s.is_empty()) {
        let remote = validate_git_remote_name(raw)?;
        repo.find_remote(&remote)
            .map_err(|_| format!("git_remote_not_found::Remote '{remote}' not found"))?;
        return Ok((remote, current_branch));
    }

    if let Some(ref branch_name) = current_branch
        && let Ok(branch) = repo.find_branch(branch_name, BranchType::Local)
        && let Ok(upstream) = branch.upstream()
        && let Ok(full_name) = upstream.get().name()
        && full_name.starts_with("refs/remotes/")
        && let Ok(remote_buf) = repo.branch_remote_name(full_name)
        && let Ok(remote_name) = remote_buf.as_str()
    {
        return Ok((remote_name.to_owned(), current_branch));
    }

    if repo.find_remote("origin").is_ok() {
        return Ok(("origin".to_owned(), current_branch));
    }
    if let Ok(remotes) = repo.remotes()
        && let Some(first) = remotes.iter().flatten().flatten().next()
    {
        return Ok((first.to_owned(), current_branch));
    }
    Err("git_remote_not_found::No Git remote configured for this repository".to_owned())
}

/// Fetches remote tracking refs (`git fetch --prune`) so ahead/behind and `origin/<branch>` stay current.
///
/// Under `mac-app-store`, returns `sandbox_git_unavailable::...` without spawning external Git binaries.
#[tauri::command]
#[cfg_attr(
    feature = "mac-app-store",
    allow(clippy::unused_async, clippy::needless_pass_by_value)
)]
pub(crate) async fn code_review_git_fetch(
    project_id: String,
    remote: Option<String>,
    state: State<'_, ReviewState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitSyncResult, String> {
    ensure_online(&app_state)?;
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (project_id, remote, state);
        Err(SANDBOX_GIT_UNAVAILABLE.to_owned())
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let project = resolve_active_project(&state, &project_id)?;
        let (repo_root, resolved_remote, current_branch) = tokio::task::spawn_blocking(move || {
            let directory = project.directory()?;
            let repo = open_git(&directory, &project.root)?;
            let (target_remote, branch) = resolve_sync_remote_and_branch(&repo, remote.as_deref())?;
            let root = project
                .root
                .canonicalize()
                .map_err(|_| UNAVAILABLE.to_owned())?;
            Ok::<_, String>((root, target_remote, branch))
        })
        .await
        .map_err(|_| UNAVAILABLE.to_owned())??;

        let output = run_git_network_command(
            &repo_root,
            &["fetch", "--prune", "--", &resolved_remote],
            "git_fetch_failed",
        )
        .await?;

        let head_sha = tokio::task::spawn_blocking(move || {
            let repo = git2::Repository::open(&repo_root).ok()?;
            repo.head()
                .ok()?
                .peel_to_commit()
                .ok()
                .map(|c| c.id().to_string())
        })
        .await
        .ok()
        .flatten();

        Ok(GitSyncResult {
            remote: resolved_remote,
            branch: current_branch,
            head_sha,
            output,
        })
    }
}

#[cfg(not(feature = "mac-app-store"))]
async fn run_git_pull_command(
    repo_root: &Path,
    mode: &str,
    target_remote: &str,
    current_branch: &str,
    has_upstream: bool,
) -> Result<String, String> {
    let mut args: Vec<&str> = vec!["pull"];
    if mode == "rebase" {
        args.push("--rebase");
        args.push("--autostash");
    } else {
        args.push("--ff-only");
    }
    if !has_upstream {
        args.push("--");
        args.push(target_remote);
        args.push(current_branch);
    }

    match run_git_network_command(repo_root, &args, "git_pull_failed").await {
        Ok(out) => {
            if mode == "rebase" {
                // Git reports success even if it retained the autostash after a restore conflict.
                let index = git2::Repository::open(repo_root)
                    .and_then(|repo| repo.index())
                    .map_err(|err| format!("git_status_failed::{err}"))?;
                if index.has_conflicts() {
                    return Err("git_pull_autostash_conflict::Pulled commits, but restoring local changes left conflicts. Resolve them before continuing.".into());
                }
            }
            Ok(out)
        }
        Err(err) => {
            let lower = err.to_ascii_lowercase();
            if mode == "ff_only"
                && (lower.contains("not possible to fast-forward")
                    || lower.contains("diverging")
                    || lower.contains("divergent")
                    || lower.contains("need to specify how to reconcile"))
            {
                let detail = err.split_once("::").map_or(err.as_str(), |(_, rest)| rest);
                return Err(format!("git_diverged::{detail}"));
            }
            if mode == "rebase" {
                let in_rebase = git2::Repository::open(repo_root).ok().is_some_and(|repo| {
                    matches!(
                        repo.state(),
                        git2::RepositoryState::Rebase
                            | git2::RepositoryState::RebaseInteractive
                            | git2::RepositoryState::RebaseMerge
                    )
                });
                if in_rebase {
                    match run_git_network_command(repo_root, &["rebase", "--abort"], "git_abort")
                        .await
                    {
                        Ok(_) => {
                            return Err(
                                "git_pull_conflict::Rebase hit conflicts and was cleanly aborted. Resolve in Terminal."
                                    .to_owned(),
                            );
                        }
                        Err(abort_err) => {
                            return Err(format!(
                                "git_pull_conflict_abort_failed::Rebase hit conflicts and automatic abort failed ({abort_err}). Resolve in Terminal."
                            ));
                        }
                    }
                }
            }
            Err(err)
        }
    }
}

/// Pulls incoming commits for the active branch (`--ff-only` by default, or explicit `--rebase --autostash`).
///
/// Under `mac-app-store`, returns `sandbox_git_unavailable::...` without spawning external Git binaries.
#[tauri::command]
#[cfg_attr(
    feature = "mac-app-store",
    allow(clippy::unused_async, clippy::needless_pass_by_value)
)]
pub(crate) async fn code_review_git_pull(
    project_id: String,
    strategy: Option<String>,
    state: State<'_, ReviewState>,
    app_state: State<'_, crate::AppState>,
) -> Result<GitSyncResult, String> {
    ensure_online(&app_state)?;
    #[cfg(feature = "mac-app-store")]
    {
        let _ = (project_id, strategy, state);
        Err(SANDBOX_GIT_UNAVAILABLE.to_owned())
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let mode = strategy.as_deref().unwrap_or("ff_only");
        if mode != "ff_only" && mode != "rebase" {
            return Err("invalid_git_pull_strategy::Expected 'ff_only' or 'rebase'".to_owned());
        }
        let project = resolve_active_project(&state, &project_id)?;
        let mode_owned = mode.to_owned();
        let (repo_root, target_remote, current_branch, has_upstream) =
            tokio::task::spawn_blocking(move || {
                let directory = project.directory()?;
                let repo = open_git(&directory, &project.root)?;
                if repo.state() != git2::RepositoryState::Clean {
                    return Err(
                        "git_repo_state_dirty::Finish or abort the active merge/rebase before pulling."
                            .to_owned(),
                    );
                }
                let (remote_name, branch_opt) = resolve_sync_remote_and_branch(&repo, None)?;
                let Some(branch_name) = branch_opt else {
                    return Err(
                        "git_detached_head::Cannot pull on a detached HEAD. Switch to a branch first."
                            .to_owned(),
                    );
                };
                if mode_owned == "ff_only" && has_dirty_tracked_changes(&repo)? {
                    return Err(
                        "git_dirty_worktree::Commit or restore local changes before pulling."
                            .to_owned(),
                    );
                }
                let has_upstream = repo
                    .find_branch(&branch_name, BranchType::Local)
                    .ok()
                    .and_then(|b| b.upstream().ok())
                    .and_then(|u| u.get().name().ok().map(ToOwned::to_owned))
                    .is_some_and(|n| n.starts_with("refs/remotes/"));
                let root = project
                    .root
                    .canonicalize()
                    .map_err(|_| UNAVAILABLE.to_owned())?;
                Ok::<_, String>((root, remote_name, branch_name, has_upstream))
            })
            .await
            .map_err(|_| UNAVAILABLE.to_owned())??;

        let output = run_git_pull_command(
            &repo_root,
            mode,
            &target_remote,
            &current_branch,
            has_upstream,
        )
        .await?;

        let head_sha = tokio::task::spawn_blocking(move || {
            let repo = git2::Repository::open(&repo_root).ok()?;
            repo.head()
                .ok()?
                .peel_to_commit()
                .ok()
                .map(|c| c.id().to_string())
        })
        .await
        .ok()
        .flatten();

        Ok(GitSyncResult {
            remote: target_remote,
            branch: Some(current_branch),
            head_sha,
            output,
        })
    }
}

fn ensure_branch_not_checked_out_in_other_worktree(
    repo: &git2::Repository,
    branch_name: &str,
) -> Result<(), String> {
    let current_workdir = repo.workdir().and_then(|dir| dir.canonicalize().ok());
    let Ok((primary_repo, primary_root, _)) = open_primary_repo(repo) else {
        return Ok(());
    };
    if current_workdir.as_deref() != Some(primary_root.as_path())
        && read_head_branch_and_sha(&primary_repo).0.as_deref() == Some(branch_name)
    {
        return Err(format!(
            "git_branch_checked_out_in_worktree::Branch '{branch_name}' is already checked out in the primary worktree."
        ));
    }
    if let Ok(worktrees) = primary_repo.worktrees() {
        for name in worktrees.iter().flatten().flatten() {
            let Ok(wt) = primary_repo.find_worktree(name) else {
                continue;
            };
            let Ok(wt_repo) = git2::Repository::open_from_worktree(&wt) else {
                continue;
            };
            let wt_workdir = wt_repo.workdir().and_then(|dir| dir.canonicalize().ok());
            if current_workdir.is_some() && wt_workdir == current_workdir {
                continue;
            }
            if read_head_branch_and_sha(&wt_repo).0.as_deref() == Some(branch_name) {
                return Err(format!(
                    "git_branch_checked_out_in_worktree::Branch '{branch_name}' is already checked out in another worktree."
                ));
            }
        }
    }
    Ok(())
}

fn switch_branch_in_repo(
    repo: &git2::Repository,
    branch: &str,
    create: bool,
    start_point: Option<&str>,
) -> Result<GitSwitchBranchResult, String> {
    let branch_name = validate_git_branch_name(branch)?;
    if repo.state() != git2::RepositoryState::Clean {
        return Err(
            "git_repo_state_dirty::Finish or abort the active merge/rebase before switching branches."
                .to_owned(),
        );
    }
    if has_dirty_tracked_changes(repo)? {
        return Err(
            "git_dirty_worktree::Commit or restore local changes before switching branches."
                .to_owned(),
        );
    }
    ensure_branch_not_checked_out_in_other_worktree(repo, &branch_name)?;

    let target_commit = if create {
        if repo.find_branch(&branch_name, BranchType::Local).is_ok() {
            return Err(format!(
                "git_branch_exists::Branch '{branch_name}' already exists"
            ));
        }
        if let Some(sp) = start_point.map(str::trim).filter(|s| !s.is_empty()) {
            resolve_commit(repo, sp)?
        } else {
            repo.head()
                .and_then(|h| h.peel_to_commit())
                .map_err(|err| format!("git_switch_failed::{err}"))?
        }
    } else {
        let local = repo
            .find_branch(&branch_name, BranchType::Local)
            .map_err(|_| format!("git_branch_not_found::Local branch '{branch_name}' not found"))?;
        local
            .get()
            .peel_to_commit()
            .map_err(|err| format!("git_switch_failed::{err}"))?
    };

    let mut checkout = git2::build::CheckoutBuilder::new();
    checkout.safe();
    repo.checkout_tree(target_commit.as_object(), Some(&mut checkout))
        .map_err(|err| format!("git_switch_failed::{err}"))?;
    if create {
        repo.branch(&branch_name, &target_commit, false)
            .map_err(|err| format!("git_switch_failed::{err}"))?;
    }
    let ref_name = format!("refs/heads/{branch_name}");
    repo.set_head(&ref_name)
        .map_err(|err| format!("git_switch_failed::{err}"))?;

    Ok(GitSwitchBranchResult {
        branch: branch_name,
        head_sha: target_commit.id().to_string(),
    })
}

/// Switches to an existing local branch or creates a new local branch using pure `git2`.
/// Works identically in both GitHub notarized and Mac App Store sandboxed builds.
#[tauri::command]
pub(crate) async fn code_review_git_switch_branch(
    project_id: String,
    branch: String,
    create: bool,
    start_point: Option<String>,
    state: State<'_, ReviewState>,
) -> Result<GitSwitchBranchResult, String> {
    let project = resolve_active_project(&state, &project_id)?;
    tokio::task::spawn_blocking(move || {
        let directory = project.directory()?;
        let repo = open_git(&directory, &project.root)?;
        switch_branch_in_repo(&repo, &branch, create, start_point.as_deref())
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?
}

const COMMIT_UNKNOWN: &str = "git_commit_result_unavailable::The local commit could not be verified. Check the branch and Git log before retrying.";

struct CommitScope {
    branch: Option<String>,
    parent: Option<Oid>,
    tree: Oid,
}

impl CommitScope {
    fn verify(&self, repo: &git2::Repository) -> Result<GitCommitResult, String> {
        let (branch, head) = read_head_branch_and_sha(repo);
        let commit = repo
            .head()
            .and_then(|reference| reference.peel_to_commit())
            .map_err(|_| COMMIT_UNKNOWN)?;
        if branch != self.branch
            || head != Some(commit.id().to_string())
            || commit.parent_count() != usize::from(self.parent.is_some())
            || commit.parent_id(0).ok() != self.parent
        {
            return Err(COMMIT_UNKNOWN.into());
        }
        if commit.tree_id() != self.tree {
            return Err(format!("git_commit_tree_changed::{}", commit.id()));
        }
        Ok(git_commit_result(&commit, branch))
    }
}

struct PreparedCommit<'repo> {
    scope: CommitScope,
    signature: git2::Signature<'static>,
    parent: Option<git2::Commit<'repo>>,
    tree: git2::Tree<'repo>,
}

fn prepare_commit<'repo>(
    repo: &'repo git2::Repository,
    index: &mut git2::Index,
    message: &str,
    expected: &str,
) -> Result<PreparedCommit<'repo>, String> {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err("git_commit_empty_message::Enter a commit message.".to_owned());
    }
    if repo.state() != git2::RepositoryState::Clean {
        return Err(
            "git_repo_state_dirty::Finish or abort the active merge/rebase before committing."
                .to_owned(),
        );
    }
    let signature = repo.signature().map_err(|_| {
        "git_commit_identity_missing::Configure Git user.name and user.email before committing."
            .to_owned()
    })?;
    let parent = match repo.head() {
        Ok(head) => Some(
            head.peel_to_commit()
                .map_err(|err| format!("git_commit_failed::{err}"))?,
        ),
        Err(err) if err.code() == git2::ErrorCode::UnbornBranch => None,
        Err(err) => return Err(format!("git_commit_failed::{err}")),
    };

    if index.has_conflicts() {
        return Err("git_commit_conflicts::Resolve merge conflicts before committing.".to_owned());
    }
    let (branch, previous) = verify_commit_scope(repo, index, expected)?;
    if parent.as_ref().map(git2::Commit::id) != previous {
        return Err(STALE.into());
    }

    let tree_id = index
        .write_tree_to(repo)
        .map_err(|err| format!("git_commit_failed::{err}"))?;
    let tree = repo
        .find_tree(tree_id)
        .map_err(|err| format!("git_commit_failed::{err}"))?;
    let has_staged_changes = match &parent {
        Some(parent_commit) => parent_commit.tree_id() != tree_id,
        None => !tree.is_empty(),
    };
    if !has_staged_changes {
        return Err(
            "git_commit_nothing_staged::Stage at least one file before committing.".to_owned(),
        );
    }

    Ok(PreparedCommit {
        scope: CommitScope {
            branch,
            parent: previous,
            tree: tree_id,
        },
        signature,
        parent,
        tree,
    })
}

#[cfg(any(test, feature = "mac-app-store"))]
fn check_sandbox_commit_policy(repo: &git2::Repository) -> Result<(), String> {
    const POLICY: &str = "git_commit_policy_unavailable::This repository requires Git hooks or signed commits. Commit in Terminal to apply its policy.";
    let config = repo
        .config()
        .map_err(|err| format!("git_config_failed::{err}"))?;
    match config.get_bool("commit.gpgsign") {
        Ok(true) => return Err(POLICY.into()),
        Ok(false) => {}
        Err(err) if err.code() == git2::ErrorCode::NotFound => {}
        Err(err) => return Err(format!("git_config_failed::{err}")),
    }
    let hooks = match config.get_path("core.hookspath") {
        Ok(path) if path.is_absolute() => path,
        Ok(path) => repo.workdir().ok_or(UNAVAILABLE)?.join(path),
        Err(err) if err.code() == git2::ErrorCode::NotFound => repo.commondir().join("hooks"),
        Err(err) => return Err(format!("git_config_failed::{err}")),
    };
    for hook in [
        "pre-commit",
        "prepare-commit-msg",
        "commit-msg",
        "post-commit",
    ] {
        match std::fs::metadata(hooks.join(hook)) {
            Ok(metadata) if metadata.is_file() => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if metadata.permissions().mode() & 0o111 == 0 {
                        continue;
                    }
                }
                return Err(POLICY.into());
            }
            Ok(_) => {}
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) => {}
            Err(_) => return Err(POLICY.into()),
        }
    }
    // Newer Git versions may also define hooks directly in configuration.
    let mut configured_hooks = config
        .entries(Some("^hook\\."))
        .map_err(|err| format!("git_config_failed::{err}"))?;
    if configured_hooks.next().is_some() {
        return Err(POLICY.into());
    }
    Ok(())
}

fn git_commit_result(commit: &git2::Commit<'_>, branch: Option<String>) -> GitCommitResult {
    let commit_sha = commit.id().to_string();
    let short_sha = commit_sha.chars().take(7).collect();
    let summary = commit.summary().ok().flatten().unwrap_or("").to_owned();
    GitCommitResult {
        commit_sha,
        short_sha,
        branch,
        summary,
    }
}

#[cfg(any(test, feature = "mac-app-store"))]
fn commit_with_libgit(
    repo: &git2::Repository,
    index: &mut git2::Index,
    message: &str,
    expected: &str,
) -> Result<GitCommitResult, String> {
    let PreparedCommit {
        signature,
        parent,
        tree,
        scope,
    } = prepare_commit(repo, index, message, expected)?;
    check_sandbox_commit_policy(repo)?;
    let normalized = format!("{}\n", message.trim());
    let parents: Vec<&git2::Commit<'_>> = parent.iter().collect();
    let map_error = |err: git2::Error| format!("git_commit_failed::{err}");
    let oid = repo
        .commit(None, &signature, &signature, &normalized, &tree, &parents)
        .map_err(map_error)?;
    // Lock both HEAD and its target, including an unborn branch, before publishing.
    let mut transaction = repo.transaction().map_err(map_error)?;
    transaction.lock_ref("HEAD").map_err(map_error)?;
    let reference = scope
        .branch
        .as_ref()
        .map(|branch| format!("refs/heads/{branch}"));
    if let Some(name) = &reference {
        transaction.lock_ref(name).map_err(map_error)?;
    }
    verify_commit_scope(repo, index, expected)?;
    transaction
        .set_target(
            reference.as_deref().unwrap_or("HEAD"),
            oid,
            Some(&signature),
            &format!("commit: {}", message.lines().next().unwrap_or_default()),
        )
        .map_err(map_error)?;
    transaction.commit().map_err(|_| COMMIT_UNKNOWN)?;
    let result = scope.verify(repo)?;
    if result.commit_sha != oid.to_string() {
        return Err(COMMIT_UNKNOWN.into());
    }
    Ok(result)
}

#[tauri::command]
pub(crate) async fn code_review_git_commit(
    project_id: String,
    message: String,
    index_revision: String,
    state: State<'_, ReviewState>,
) -> Result<GitCommitResult, String> {
    let project = resolve_active_project(&state, &project_id)?;
    #[cfg(feature = "mac-app-store")]
    {
        tokio::task::spawn_blocking(move || {
            let directory = project.directory()?;
            let repo = open_git(&directory, &project.root)?;
            review_index::with_locked_index(&repo, &directory, |index| {
                commit_with_libgit(&repo, index, &message, &index_revision)
            })
        })
        .await
        .map_err(|_| COMMIT_UNKNOWN.to_owned())?
    }
    #[cfg(not(feature = "mac-app-store"))]
    commit_with_git(project, &message, index_revision).await
}

#[cfg(not(feature = "mac-app-store"))]
async fn commit_with_git(
    project: Arc<Project>,
    message: &str,
    expected: String,
) -> Result<GitCommitResult, String> {
    let candidate_message = message.to_owned();
    let active = Arc::clone(&project);
    let (copy, scope) = tokio::task::spawn_blocking(move || {
        let directory = active.directory()?;
        let repo = open_git(&directory, &active.root)?;
        let copy = review_index::locked_copy(&repo, &directory)?;
        let mut index = git2::Index::open_ext(&copy.path(), repo.object_format())
            .map_err(|_| review_index::UNSUPPORTED)?;
        let PreparedCommit {
            scope,
            signature,
            tree,
            parent,
        } = prepare_commit(&repo, &mut index, &candidate_message, &expected)?;
        drop((signature, tree, parent));
        Ok::<_, String>((copy, scope))
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())??;
    let result = run_git_command(
        &project.root,
        &["commit", "--file=-"],
        "git_commit_failed",
        Some(message.trim().as_bytes()),
        Some(&copy.path()),
    )
    .await;
    tokio::task::spawn_blocking(move || {
        // Keep the real index locked until the final verification, even for hooks.
        let _copy = copy;
        let directory = project.directory().map_err(|_| COMMIT_UNKNOWN)?;
        let repo = open_git(&directory, &project.root).map_err(|_| COMMIT_UNKNOWN)?;
        if let Err(error) = result {
            let (branch, head) = read_head_branch_and_sha(&repo);
            return if branch == scope.branch && head == scope.parent.map(|id| id.to_string()) {
                Err(error)
            } else {
                Err(COMMIT_UNKNOWN.into())
            };
        }
        scope.verify(&repo)
    })
    .await
    .map_err(|_| COMMIT_UNKNOWN.to_owned())?
}

#[cfg(test)]
fn commit_in_repo(repo: &git2::Repository, message: &str) -> Result<GitCommitResult, String> {
    let project = Project::open(repo.workdir().unwrap().to_path_buf())?;
    let directory = project.directory()?;
    let expected = project.git_revision()?;
    review_index::with_locked_index(repo, &directory, |index| {
        commit_with_libgit(repo, index, message, &expected)
    })
}

fn undo_last_commit_in_repo(
    repo: &git2::Repository,
    expected_branch: Option<&str>,
    expected_head: Oid,
) -> Result<GitUndoCommitResult, String> {
    let map_error = |err: git2::Error| format!("git_undo_commit_failed::{err}");
    let mut transaction = repo.transaction().map_err(map_error)?;
    transaction.lock_ref("HEAD").map_err(map_error)?;
    let head = repo.find_reference("HEAD").map_err(map_error)?;
    let target = head.symbolic_target().map_err(map_error)?;
    let branch = target.and_then(|name| name.strip_prefix("refs/heads/"));
    if branch != expected_branch || target.is_some() && branch.is_none() {
        return Err(STALE.into());
    }
    let reference = target.unwrap_or("HEAD");
    if target.is_some() {
        transaction.lock_ref(reference).map_err(map_error)?;
    }

    if repo.state() != git2::RepositoryState::Clean {
        return Err(
            "git_repo_state_dirty::Finish or abort the active merge/rebase before undoing a commit."
                .to_owned(),
        );
    }
    let mut index = repo
        .index()
        .map_err(|err| format!("git_undo_commit_failed::{err}"))?;
    index
        .read(true)
        .map_err(|err| format!("git_undo_commit_failed::{err}"))?;
    if index.has_conflicts() {
        return Err(
            "git_commit_conflicts::Resolve merge conflicts before undoing a commit.".to_owned(),
        );
    }
    drop(index);

    let head_commit = match repo.head() {
        Ok(head) => head
            .peel_to_commit()
            .map_err(|err| format!("git_undo_commit_failed::{err}"))?,
        Err(err) if err.code() == git2::ErrorCode::UnbornBranch => {
            return Err("git_undo_no_commits::No commits to undo.".to_owned());
        }
        Err(err) => return Err(format!("git_undo_commit_failed::{err}")),
    };

    if head_commit.id() != expected_head {
        return Err(STALE.into());
    }

    let parent_count = head_commit.parent_count();
    if parent_count == 0 {
        return Err("git_undo_root_commit::Cannot undo the initial root commit.".to_owned());
    }
    if parent_count > 1 {
        return Err(
            "git_undo_merge_commit::Cannot undo a merge commit here. Use Terminal instead."
                .to_owned(),
        );
    }

    let parent = head_commit
        .parent(0)
        .map_err(|err| format!("git_undo_commit_failed::{err}"))?;
    let undone_sha = head_commit.id().to_string();
    let short_sha = undone_sha.chars().take(7).collect();
    let head_sha = parent.id().to_string();
    let message = head_commit.message().unwrap_or("").trim().to_owned();
    let summary = message.lines().next().unwrap_or("").trim().to_owned();

    transaction
        .set_target(reference, parent.id(), None, "reset: moving to HEAD~1")
        .map_err(map_error)?;
    transaction.commit().map_err(map_error)?;

    Ok(GitUndoCommitResult {
        undone_sha,
        short_sha,
        head_sha,
        message,
        summary,
    })
}

/// Undoes the most recent local commit via soft reset (`git reset --soft HEAD~1`),
/// keeping all committed changes staged in the index and preserving working-tree files.
#[tauri::command]
pub(crate) async fn code_review_git_undo_commit(
    project_id: String,
    expected_branch: Option<String>,
    expected_head: String,
    state: State<'_, ReviewState>,
) -> Result<GitUndoCommitResult, String> {
    let project = resolve_active_project(&state, &project_id)?;
    tokio::task::spawn_blocking(move || {
        let directory = project.directory()?;
        let repo = open_git(&directory, &project.root)?;
        let expected = Oid::from_str(&expected_head).map_err(|_| STALE.to_owned())?;
        undo_last_commit_in_repo(&repo, expected_branch.as_deref(), expected)
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn init_repo_with_commit(
        root: &Path,
        files: &[(&str, &str)],
        message: &str,
    ) -> (git2::Repository, Oid) {
        let repo = git2::Repository::init(root).unwrap();
        let oid = commit_files(&repo, root, files, message);
        (repo, oid)
    }

    fn commit_files(
        repo: &git2::Repository,
        root: &Path,
        files: &[(&str, &str)],
        message: &str,
    ) -> Oid {
        let mut index = repo.index().unwrap();
        for (rel, content) in files {
            let full = root.join(rel);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(&full, content).unwrap();
            index.add_path(Path::new(rel)).unwrap();
        }
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let sig = git2::Signature::now("Test Author", "test@example.invalid").unwrap();
        let parent = repo.head().ok().and_then(|head| head.peel_to_commit().ok());
        let parents: Vec<&git2::Commit<'_>> = parent.iter().collect();
        repo.commit(Some("HEAD"), &sig, &sig, message, &tree, &parents)
            .unwrap()
    }

    #[test]
    fn parses_github_remote_urls_across_schemes_and_rejects_invalid() {
        assert_eq!(
            parse_github_remote_url("https://github.com/ClayCosmos/NodalStudio.git"),
            Some((
                "github.com".to_owned(),
                "ClayCosmos".to_owned(),
                "NodalStudio".to_owned()
            ))
        );
        assert_eq!(
            parse_github_remote_url("https://github.com/ClayCosmos/NodalStudio"),
            Some((
                "github.com".to_owned(),
                "ClayCosmos".to_owned(),
                "NodalStudio".to_owned()
            ))
        );
        assert_eq!(
            parse_github_remote_url("https://user:token@github.com/org/repo.git/"),
            Some(("github.com".to_owned(), "org".to_owned(), "repo".to_owned()))
        );
        assert_eq!(
            parse_github_remote_url("http://ghes.company.com/team/service.git"),
            Some((
                "ghes.company.com".to_owned(),
                "team".to_owned(),
                "service".to_owned()
            ))
        );
        assert_eq!(
            parse_github_remote_url("https://GHES.Company.com:8443/team/service.git"),
            Some((
                "ghes.company.com:8443".to_owned(),
                "team".to_owned(),
                "service".to_owned()
            ))
        );
        assert_eq!(
            parse_github_remote_url("git@github.com:ClayCosmos/NodalStudio.git"),
            Some((
                "github.com".to_owned(),
                "ClayCosmos".to_owned(),
                "NodalStudio".to_owned()
            ))
        );
        assert_eq!(
            parse_github_remote_url("git@ghes.company.com:my_org/my.repo-1"),
            Some((
                "ghes.company.com".to_owned(),
                "my_org".to_owned(),
                "my.repo-1".to_owned()
            ))
        );
        assert_eq!(
            parse_github_remote_url("ssh://git@github.com/ClayCosmos/NodalStudio.git"),
            Some((
                "github.com".to_owned(),
                "ClayCosmos".to_owned(),
                "NodalStudio".to_owned()
            ))
        );
        assert_eq!(
            parse_github_remote_url("ssh://git@ghes.company.com:2222/org/repo.git"),
            Some((
                "ghes.company.com".to_owned(),
                "org".to_owned(),
                "repo".to_owned()
            ))
        );

        for invalid in [
            "",
            "   ",
            "/local/path/to/repo.git",
            "file:///tmp/repo.git",
            "ftp://github.com/owner/repo.git",
            "https://github.com/owner",
            "https://github.com/owner/repo/pull/12",
            "https://github.com/owner/.git",
            "https://github.com/../etc/passwd",
            "git@github.com:owner/..",
            "git@github.com:/owner/repo.git",
            "not-a-remote-url",
            "https://github.com/owner/repo?foo=bar",
        ] {
            assert_eq!(
                parse_github_remote_url(invalid),
                None,
                "expected invalid URL to return None: {invalid}"
            );
        }
    }

    #[test]
    fn lists_git_remotes_with_parsed_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let (repo, _) = init_repo_with_commit(temp.path(), &[("README.md", "hi\n")], "init");
        repo.remote("upstream", "https://ghes.company.com/corp/app.git")
            .unwrap();
        repo.remote("origin", "git@github.com:ClayCosmos/NodalStudio.git")
            .unwrap();
        repo.remote("mirror", "https://gitlab.com/team/mirror.git")
            .unwrap();
        repo.remote("local", "/tmp/other-repo").unwrap();

        let remotes = list_git_remotes_in_repo(&repo).unwrap();
        assert_eq!(remotes.len(), 4);
        assert_eq!(remotes[0].name, "origin");
        assert!(remotes[0].is_github_like);
        assert_eq!(remotes[0].host.as_deref(), Some("github.com"));
        assert_eq!(remotes[0].owner.as_deref(), Some("ClayCosmos"));
        assert_eq!(remotes[0].repo.as_deref(), Some("NodalStudio"));

        assert_eq!(remotes[1].name, "upstream");
        assert!(remotes[1].is_github_like);
        assert_eq!(remotes[1].host.as_deref(), Some("ghes.company.com"));

        let mirror = remotes.iter().find(|r| r.name == "mirror").unwrap();
        assert!(!mirror.is_github_like);
        assert_eq!(mirror.host.as_deref(), Some("gitlab.com"));

        let local = remotes.iter().find(|r| r.name == "local").unwrap();
        assert!(!local.is_github_like);
        assert_eq!(local.host, None);
    }

    #[test]
    fn reads_pr_template_with_priority_symlink_and_size_safety() {
        let temp = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();

        assert_eq!(read_pr_template_in_dir(&dir), None);

        // 4th priority: sorted .md in .github/PULL_REQUEST_TEMPLATE/
        fs::create_dir_all(temp.path().join(".github/PULL_REQUEST_TEMPLATE")).unwrap();
        fs::write(
            temp.path()
                .join(".github/PULL_REQUEST_TEMPLATE/z_second.md"),
            "second",
        )
        .unwrap();
        fs::write(
            temp.path().join(".github/PULL_REQUEST_TEMPLATE/a_first.md"),
            "first",
        )
        .unwrap();
        let found = read_pr_template_in_dir(&dir).unwrap();
        assert_eq!(found.path, ".github/PULL_REQUEST_TEMPLATE/a_first.md");
        assert_eq!(found.content, "first");

        // 3rd priority: root PULL_REQUEST_TEMPLATE.md
        fs::write(temp.path().join("PULL_REQUEST_TEMPLATE.md"), "root-tmpl").unwrap();
        let found = read_pr_template_in_dir(&dir).unwrap();
        assert_eq!(found.path, "PULL_REQUEST_TEMPLATE.md");
        assert_eq!(found.content, "root-tmpl");

        // 2nd priority: .github/pull_request_template.md
        fs::write(
            temp.path().join(".github/pull_request_template.md"),
            "lower-tmpl",
        )
        .unwrap();
        let found = read_pr_template_in_dir(&dir).unwrap();
        assert_eq!(found.path, ".github/pull_request_template.md");
        assert_eq!(found.content, "lower-tmpl");

        // Reject oversized template (> 128 KiB) and fall back safely
        let oversized = "x".repeat(usize::try_from(MAX_PR_TEMPLATE_BYTES).unwrap() + 16);
        fs::write(
            temp.path().join(".github/pull_request_template.md"),
            oversized,
        )
        .unwrap();
        let found = read_pr_template_in_dir(&dir).unwrap();
        assert_eq!(found.path, "PULL_REQUEST_TEMPLATE.md");

        // Reject symlinks
        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            let secret = outside.path().join("secret.md");
            fs::write(&secret, "do-not-read").unwrap();
            let link_root = tempfile::tempdir().unwrap();
            fs::create_dir_all(link_root.path().join(".github")).unwrap();
            std::os::unix::fs::symlink(
                &secret,
                link_root.path().join(".github/PULL_REQUEST_TEMPLATE.md"),
            )
            .unwrap();
            let link_dir =
                Dir::open_ambient_dir(link_root.path(), cap_std::ambient_authority()).unwrap();
            assert_eq!(read_pr_template_in_dir(&link_dir), None);
        }
    }

    #[test]
    fn managed_worktree_lifecycle_enforces_safety_and_force_removal() {
        let sandbox = tempfile::tempdir().unwrap();
        let repo_root = sandbox.path().join("demo-repo");
        fs::create_dir(&repo_root).unwrap();
        let (repo, head_oid) =
            init_repo_with_commit(&repo_root, &[("src/main.rs", "fn main() {}\n")], "init");

        // Reject traversal in worktree name
        let bad_input = CreateManagedWorktreeInput {
            branch_name: Some("feat/bad".to_owned()),
            base_ref: None,
            target_sha: None,
            detached: false,
            worktree_name: "../escape".to_owned(),
        };
        assert!(create_managed_worktree_in_repo(&repo, &bad_input).is_err());

        // Create branch worktree
        let dev_input = CreateManagedWorktreeInput {
            branch_name: Some("issue-42".to_owned()),
            base_ref: None,
            target_sha: None,
            detached: false,
            worktree_name: "issue-42".to_owned(),
        };
        let created = create_managed_worktree_in_repo(&repo, &dev_input).unwrap();
        assert!(!created.reused);
        assert_eq!(created.name, "issue-42");
        assert_eq!(created.branch.as_deref(), Some("issue-42"));
        assert_eq!(created.head.as_deref(), Some(head_oid.to_string().as_str()));
        assert!(Path::new(&created.path).exists());

        // Reusing by same name returns reused = true
        let reused = create_managed_worktree_in_repo(&repo, &dev_input).unwrap();
        assert!(reused.reused);
        assert_eq!(reused.path, created.path);

        // Clean worktree is safe to remove
        let clean_report =
            inspect_worktree_safety_in_repo(&repo, Path::new(&created.path)).unwrap();
        assert!(clean_report.exists);
        assert!(!clean_report.is_primary);
        assert_eq!(clean_report.dirty_files, 0);
        assert_eq!(clean_report.untracked_files, 0);
        assert!(clean_report.safe_to_remove);

        // Dirty tracked + untracked file marks unsafe
        fs::write(
            Path::new(&created.path).join("src/main.rs"),
            "fn main() { println!(\"hi\"); }\n",
        )
        .unwrap();
        fs::write(Path::new(&created.path).join("scratch.txt"), "untracked\n").unwrap();
        let dirty_report =
            inspect_worktree_safety_in_repo(&repo, Path::new(&created.path)).unwrap();
        assert_eq!(dirty_report.dirty_files, 1);
        assert_eq!(dirty_report.untracked_files, 1);
        assert!(!dirty_report.safe_to_remove);

        // Refuses removal without force
        let err =
            remove_managed_worktree_in_repo(&repo, Path::new(&created.path), false).unwrap_err();
        assert!(
            err.starts_with("worktree_not_clean::"),
            "unexpected err: {err}"
        );
        assert!(Path::new(&created.path).exists());

        // Primary worktree cannot be removed even with force
        let primary_err = remove_managed_worktree_in_repo(&repo, &repo_root, true).unwrap_err();
        assert!(
            primary_err.starts_with("worktree_is_primary::"),
            "unexpected err: {primary_err}"
        );

        // Unrelated repo cannot be inspected or removed
        let other = tempfile::tempdir().unwrap();
        init_repo_with_commit(other.path(), &[("a.txt", "a\n")], "other");
        assert!(inspect_worktree_safety_in_repo(&repo, other.path()).is_err());
        assert!(remove_managed_worktree_in_repo(&repo, other.path(), true).is_err());

        // Force removal cleans up metadata and directory
        remove_managed_worktree_in_repo(&repo, Path::new(&created.path), true).unwrap();
        assert!(!Path::new(&created.path).exists());

        // Create detached PR review worktree
        let pr_input = CreateManagedWorktreeInput {
            branch_name: None,
            base_ref: None,
            target_sha: Some(head_oid.to_string()),
            detached: true,
            worktree_name: "pr-99".to_owned(),
        };
        let pr_wt = create_managed_worktree_in_repo(&repo, &pr_input).unwrap();
        assert!(!pr_wt.reused);
        assert_eq!(pr_wt.branch, None);
        assert_eq!(pr_wt.head.as_deref(), Some(head_oid.to_string().as_str()));
        remove_managed_worktree_in_repo(&repo, Path::new(&pr_wt.path), false).unwrap();
        assert!(!Path::new(&pr_wt.path).exists());
    }

    fn build_three_dot_diff_fixture(root: &Path) -> (git2::Repository, Oid, Oid, Oid) {
        let (repo, merge_base_oid) = init_repo_with_commit(
            root,
            &[
                ("keep.txt", "line1\nline2\n"),
                ("remove.txt", "gone\n"),
                ("old_name.rs", "pub fn renamed_item() -> i32 { 42 }\n"),
                ("base_only.txt", "initial\n"),
            ],
            "base commit",
        );

        let base_commit = repo.find_commit(merge_base_oid).unwrap();
        repo.branch("feature", &base_commit, false).unwrap();

        let base_tip_oid = commit_files(
            &repo,
            root,
            &[("base_only.txt", "changed on main\n")],
            "advance main",
        );

        repo.set_head("refs/heads/feature").unwrap();
        repo.checkout_head(Some(git2::build::CheckoutBuilder::new().force()))
            .unwrap();

        fs::write(root.join("keep.txt"), "line1\nline2_updated\nline3\n").unwrap();
        fs::remove_file(root.join("remove.txt")).unwrap();
        fs::rename(root.join("old_name.rs"), root.join("new_name.rs")).unwrap();
        fs::write(root.join("added.rs"), "pub const X: u8 = 1;\n").unwrap();
        fs::write(root.join("blob.bin"), [0_u8, 1, 2, 3, 255]).unwrap();

        let mut index = repo.index().unwrap();
        index.add_path(Path::new("keep.txt")).unwrap();
        index.remove_path(Path::new("remove.txt")).unwrap();
        index.remove_path(Path::new("old_name.rs")).unwrap();
        index.add_path(Path::new("new_name.rs")).unwrap();
        index.add_path(Path::new("added.rs")).unwrap();
        index.add_path(Path::new("blob.bin")).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let sig = git2::Signature::now("PR Author", "pr@example.invalid").unwrap();
        let head_oid = repo
            .commit(
                Some("HEAD"),
                &sig,
                &sig,
                "pr changes",
                &tree,
                &[&base_commit],
            )
            .unwrap();
        drop(tree);
        drop(base_commit);
        (repo, merge_base_oid, base_tip_oid, head_oid)
    }

    #[test]
    fn pr_diff_bounds_stats_and_does_not_convert_lookup_errors_to_absent_paths() {
        let temp = tempfile::tempdir().unwrap();
        let (repo, base) = init_repo_with_commit(temp.path(), &[("large.sql", "old")], "base");
        let large = "x".repeat(usize::try_from(MAX_PR_BLOB_BYTES).unwrap() + 1);
        let head = commit_files(
            &repo,
            temp.path(),
            &[
                ("large.sql", &large),
                ("blob.bin", "a\0b"),
                ("small.txt", "abc\n"),
            ],
            "changed",
        );
        let tree = repo.find_commit(head).unwrap().tree().unwrap();
        assert!(matches!(
            read_tree_blob_text(&repo, &tree, Path::new("bad\0path")),
            TreeBlobText::Unavailable
        ));
        assert!(matches!(
            read_tree_blob_text(&repo, &tree, Path::new("absent")),
            TreeBlobText::Missing
        ));
        let (base, head) = (base.to_string(), head.to_string());
        let summary = pr_diff_files_in_repo(&repo, &base, &head).unwrap();
        assert!(!summary.limited);
        for path in ["large.sql", "blob.bin"] {
            let file = summary.files.iter().find(|f| f.path == path).unwrap();
            assert_eq!((file.additions, file.deletions), (0, 0));
            assert!(
                pr_diff_file_content_in_repo(&repo, &base, &head, path, None)
                    .unwrap()
                    .binary
            );
        }
        assert_eq!(
            summary
                .files
                .iter()
                .find(|f| f.path == "small.txt")
                .unwrap()
                .additions,
            1
        );
    }

    #[test]
    fn pr_diff_rejects_missing_blobs_instead_of_reporting_a_deletion() {
        let temp = tempfile::tempdir().unwrap();
        let (repo, base) = init_repo_with_commit(temp.path(), &[("a.sql", "old")], "base");
        let head = commit_files(&repo, temp.path(), &[("a.sql", "new")], "changed");
        let oid = repo.blob(b"new").unwrap().to_string();
        drop(repo);
        fs::remove_file(
            temp.path()
                .join(".git/objects")
                .join(&oid[..2])
                .join(&oid[2..]),
        )
        .unwrap();
        let repo = git2::Repository::open(temp.path()).unwrap();
        let (base, head) = (base.to_string(), head.to_string());
        assert!(pr_diff_files_in_repo(&repo, &base, &head).is_err());
        assert!(pr_diff_file_content_in_repo(&repo, &base, &head, "a.sql", None).is_err());
    }

    #[test]
    fn pr_diff_reports_the_full_count_before_limiting_the_list() {
        let temp = tempfile::tempdir().unwrap();
        let (repo, base) = init_repo_with_commit(temp.path(), &[("base", "base")], "base");
        let paths: Vec<_> = (0..=MAX_PR_DIFF_FILES)
            .map(|i| format!("file-{i}"))
            .collect();
        let files: Vec<_> = paths.iter().map(|path| (path.as_str(), "new")).collect();
        let head = commit_files(&repo, temp.path(), &files, "many");
        let result = pr_diff_files_in_repo(&repo, &base.to_string(), &head.to_string()).unwrap();
        assert_eq!(result.files.len(), MAX_PR_DIFF_FILES);
        assert_eq!(result.total_files, MAX_PR_DIFF_FILES + 1);
        assert!(result.limited);
    }

    #[test]
    fn computes_three_dot_pr_diff_and_file_contents() {
        let temp = tempfile::tempdir().unwrap();
        let (repo, merge_base_oid, base_tip_oid, head_oid) =
            build_three_dot_diff_fixture(temp.path());
        let base_str = base_tip_oid.to_string();
        let head_str = head_oid.to_string();

        let summary = pr_diff_files_in_repo(&repo, &base_str, &head_str).unwrap();
        assert_eq!(summary.base_sha, base_str);
        assert_eq!(summary.head_sha, head_str);
        assert_eq!(summary.merge_base_sha, merge_base_oid.to_string());
        assert!(
            !summary
                .files
                .iter()
                .any(|entry| entry.path == "base_only.txt")
        );

        let added = summary.files.iter().find(|f| f.path == "added.rs").unwrap();
        assert_eq!(
            (added.status.as_str(), added.additions, added.deletions),
            ("added", 1, 0)
        );
        let modified = summary.files.iter().find(|f| f.path == "keep.txt").unwrap();
        assert_eq!(
            (
                modified.status.as_str(),
                modified.additions,
                modified.deletions
            ),
            ("modified", 2, 1)
        );
        let deleted = summary
            .files
            .iter()
            .find(|f| f.path == "remove.txt")
            .unwrap();
        assert_eq!(
            (
                deleted.status.as_str(),
                deleted.additions,
                deleted.deletions
            ),
            ("deleted", 0, 1)
        );
        let renamed = summary
            .files
            .iter()
            .find(|f| f.path == "new_name.rs")
            .unwrap();
        assert_eq!(renamed.status, "renamed");
        assert_eq!(renamed.previous_path.as_deref(), Some("old_name.rs"));

        let mod_content =
            pr_diff_file_content_in_repo(&repo, &base_str, &head_str, "keep.txt", None).unwrap();
        assert!(!mod_content.binary);
        assert_eq!(mod_content.before, "line1\nline2\n");
        assert_eq!(mod_content.after, "line1\nline2_updated\nline3\n");

        let renamed_content = pr_diff_file_content_in_repo(
            &repo,
            &base_str,
            &head_str,
            "new_name.rs",
            Some("old_name.rs"),
        )
        .unwrap();
        assert!(!renamed_content.binary);
        assert_eq!(
            renamed_content.before,
            "pub fn renamed_item() -> i32 { 42 }\n"
        );
        assert_eq!(
            renamed_content.after,
            "pub fn renamed_item() -> i32 { 42 }\n"
        );

        let bin_content =
            pr_diff_file_content_in_repo(&repo, &base_str, &head_str, "blob.bin", None).unwrap();
        assert!(bin_content.binary);
        assert!(bin_content.before.is_empty());
        assert!(bin_content.after.is_empty());

        let added_content =
            pr_diff_file_content_in_repo(&repo, &base_str, &head_str, "added.rs", None).unwrap();
        assert!(!added_content.binary);
        assert!(added_content.before.is_empty());
        assert_eq!(added_content.after, "pub const X: u8 = 1;\n");

        let deleted_content =
            pr_diff_file_content_in_repo(&repo, &base_str, &head_str, "remove.txt", None).unwrap();
        assert!(!deleted_content.binary);
        assert_eq!(deleted_content.before, "gone\n");
        assert!(deleted_content.after.is_empty());

        assert!(
            pr_diff_file_content_in_repo(&repo, &base_str, &head_str, "../escape.txt", None)
                .is_err()
        );
    }

    #[test]
    fn detects_unpushed_commits_and_reuses_worktree_by_branch() {
        let sandbox = tempfile::tempdir().unwrap();
        let repo_root = sandbox.path().join("upstream-repo");
        fs::create_dir(&repo_root).unwrap();
        let (repo, base_oid) = init_repo_with_commit(&repo_root, &[("app.txt", "v1\n")], "init");

        // Configure remote origin and remote tracking ref refs/remotes/origin/feat-unpushed at base_oid
        repo.remote("origin", "https://github.com/org/repo.git")
            .unwrap();
        repo.reference(
            "refs/remotes/origin/feat-unpushed",
            base_oid,
            true,
            "remote",
        )
        .unwrap();

        let input = CreateManagedWorktreeInput {
            branch_name: Some("feat-unpushed".to_owned()),
            base_ref: None,
            target_sha: None,
            detached: false,
            worktree_name: "wt-unpushed".to_owned(),
        };
        let created = create_managed_worktree_in_repo(&repo, &input).unwrap();
        assert!(!created.reused);

        // Reuse by matching branch_name even when a different worktree_name is requested
        let reuse_by_branch = CreateManagedWorktreeInput {
            branch_name: Some("feat-unpushed".to_owned()),
            base_ref: None,
            target_sha: None,
            detached: false,
            worktree_name: "wt-other-name".to_owned(),
        };
        let reused = create_managed_worktree_in_repo(&repo, &reuse_by_branch).unwrap();
        assert!(reused.reused);
        assert_eq!(reused.path, created.path);

        // Configure upstream tracking on feat-unpushed and make 1 local commit ahead of upstream
        let mut branch = repo
            .find_branch("feat-unpushed", BranchType::Local)
            .unwrap();
        branch.set_upstream(Some("origin/feat-unpushed")).unwrap();

        let wt_repo = git2::Repository::open(&created.path).unwrap();
        commit_files(
            &wt_repo,
            Path::new(&created.path),
            &[("app.txt", "v2\n")],
            "unpushed commit",
        );

        let report = inspect_worktree_safety_in_repo(&repo, Path::new(&created.path)).unwrap();
        assert_eq!(report.dirty_files, 0);
        assert_eq!(report.untracked_files, 0);
        assert_eq!(report.unpushed_commits, 1);
        assert!(!report.safe_to_remove);

        let refuse =
            remove_managed_worktree_in_repo(&repo, Path::new(&created.path), false).unwrap_err();
        assert!(refuse.starts_with("worktree_not_clean::"));

        remove_managed_worktree_in_repo(&repo, Path::new(&created.path), true).unwrap();
        assert!(!Path::new(&created.path).exists());
    }

    #[cfg(not(feature = "mac-app-store"))]
    #[tokio::test]
    async fn verified_branch_push_keeps_the_tested_commit_when_the_branch_moves() {
        let sandbox = tempfile::tempdir().unwrap();
        let remote_path = sandbox.path().join("remote.git");
        let remote_repo = git2::Repository::init_bare(&remote_path).unwrap();
        let work_path = sandbox.path().join("work");
        fs::create_dir(&work_path).unwrap();
        let (repo, verified) =
            init_repo_with_commit(&work_path, &[("file", "verified\n")], "verified");
        repo.remote("origin", remote_path.to_str().unwrap())
            .unwrap();
        let branch = repo.head().unwrap().shorthand().unwrap().to_owned();
        let verified_sha = verified.to_string();
        let refspec = branch_push_refspec(&branch, &verified_sha, Some(&verified_sha)).unwrap();
        let moved = commit_files(&repo, &work_path, &[("file", "changed\n")], "changed");

        run_git_network_command(
            &work_path,
            &["push", "--", "origin", &refspec],
            "git_push_failed",
        )
        .await
        .unwrap();
        let remote_head = remote_repo.find_branch(&branch, BranchType::Local).unwrap();
        assert_eq!(remote_head.get().target(), Some(verified));
        assert!(branch_push_refspec(&branch, &moved.to_string(), Some(&verified_sha)).is_err());
    }

    #[cfg(not(feature = "mac-app-store"))]
    #[tokio::test]
    async fn git_network_wrapper_fetches_and_pushes_against_local_bare_remote() {
        let sandbox = tempfile::tempdir().unwrap();
        let bare_path = sandbox.path().join("origin.git");
        let work_path = sandbox.path().join("work");
        fs::create_dir(&bare_path).unwrap();
        fs::create_dir(&work_path).unwrap();

        git2::Repository::init_bare(&bare_path).unwrap();
        let (repo, _) = init_repo_with_commit(&work_path, &[("hello.txt", "world\n")], "init");
        let head_branch = repo.head().unwrap().shorthand().unwrap().to_owned();
        repo.remote("origin", bare_path.to_str().unwrap()).unwrap();

        // Push branch using the exact CLI argument structure used by code_review_git_push_branch
        let push_refspec = branch_push_refspec(&head_branch, "", None).unwrap();
        let push_out = run_git_network_command(
            &work_path,
            &["push", "-u", "--", "origin", &push_refspec],
            "git_push_failed",
        )
        .await
        .unwrap();
        assert!(push_out.contains(&head_branch) || push_out.contains("new branch"));

        let mut pr_clone = git2::build::RepoBuilder::new();
        pr_clone.branch(&head_branch);
        let clone_path = sandbox.path().join("clone");
        let clone = pr_clone
            .clone(bare_path.to_str().unwrap(), &clone_path)
            .unwrap();
        let base_sha = repo.head().unwrap().target().unwrap();
        let pr_sha = commit_files(&repo, &work_path, &[("pr.txt", "change\n")], "PR head");
        run_git_network_command(
            &work_path,
            &["push", "--", "origin", "HEAD:refs/pull/42/head"],
            "git_push_failed",
        )
        .await
        .unwrap();
        assert!(clone.find_commit(pr_sha).is_err());
        let fetched_pr = fetch_git_commit(clone_path.clone(), "origin", "pull/42/head")
            .await
            .unwrap();
        let fetched_base =
            fetch_git_commit(clone_path, "origin", &format!("refs/heads/{head_branch}"))
                .await
                .unwrap();
        assert_eq!(fetched_base, base_sha.to_string());
        assert_eq!(fetched_pr, pr_sha.to_string());
        assert_eq!(
            clone
                .references_glob("refs/nodalstudio/fetch/*")
                .unwrap()
                .count(),
            0
        );
        let review =
            create_managed_worktree_in_repo(&clone, &detached_pr_input("pr-42-review", pr_sha))
                .unwrap();
        assert_eq!(review.head.as_deref(), Some(fetched_pr.as_str()));
    }

    #[test]
    fn rejects_option_injection_in_git_remote_branch_and_refspec() {
        assert!(validate_git_remote_name("origin").is_ok());
        assert!(validate_git_remote_name("upstream-1").is_ok());
        for bad in [
            "",
            "-u",
            "--upload-pack=evil",
            "ext::sh -c id",
            "origin\n--evil",
            "origin space",
            "../origin",
        ] {
            assert!(
                validate_git_remote_name(bad).is_err(),
                "expected invalid remote: {bad}"
            );
        }

        assert!(validate_git_branch_name("main").is_ok());
        assert!(validate_git_branch_name("feat/issue-42").is_ok());
        for bad in [
            "",
            "-f",
            "+main",
            "+feat/force",
            "--delete",
            "feat..main",
            "feat@{0}",
            "feat branch",
            "feat\x00name",
            "branch.lock",
            "/leading",
            "trailing/",
            ".hidden",
        ] {
            assert!(
                validate_git_branch_name(bad).is_err(),
                "expected invalid branch: {bad}"
            );
        }

        assert!(validate_git_refspec("main").is_ok());
        assert!(validate_git_refspec("pull/42/head:refs/remotes/origin/pr/42").is_ok());
        assert!(validate_git_refspec("+refs/heads/main:refs/remotes/origin/main").is_ok());
        for bad in [
            "",
            "-v",
            "--upload-pack=evil",
            "+--exec=evil",
            "++refs/heads/main",
            "refs/heads/a:-b",
            "refs/heads/a:+b",
            "a:b:c",
            "refs/heads/a b",
            "refs/heads/a\nb",
            ":",
            "+",
            "refs/heads/a..b",
        ] {
            assert!(
                validate_git_refspec(bad).is_err(),
                "expected invalid refspec: {bad}"
            );
        }
    }

    #[test]
    fn strips_embedded_http_credentials_in_list_git_remotes() {
        let temp = tempfile::tempdir().unwrap();
        let (repo, _) = init_repo_with_commit(temp.path(), &[("README.md", "hi\n")], "init");
        repo.remote("origin", "https://user:ghp_secret@github.com/org/repo.git")
            .unwrap();
        repo.remote(
            "upstream",
            "https://ghp_only_token@ghes.company.com:8443/team/service.git",
        )
        .unwrap();
        repo.remote(
            "http-cred",
            "http://alice:p%40ss@ghes.company.com:8080/team/http-app.git",
        )
        .unwrap();
        repo.remote("ssh-remote", "git@github.com:org/repo.git")
            .unwrap();

        let remotes = list_git_remotes_in_repo(&repo).unwrap();

        let origin = remotes.iter().find(|r| r.name == "origin").unwrap();
        assert_eq!(origin.url, "https://github.com/org/repo.git");
        assert!(!origin.url.contains("ghp_secret"));
        assert!(!origin.url.contains("user:"));
        assert_eq!(origin.host.as_deref(), Some("github.com"));
        assert_eq!(origin.owner.as_deref(), Some("org"));
        assert_eq!(origin.repo.as_deref(), Some("repo"));
        assert!(origin.is_github_like);

        let upstream = remotes.iter().find(|r| r.name == "upstream").unwrap();
        assert_eq!(
            upstream.url,
            "https://ghes.company.com:8443/team/service.git"
        );
        assert!(!upstream.url.contains("ghp_only_token"));
        assert_eq!(upstream.host.as_deref(), Some("ghes.company.com:8443"));
        assert_eq!(upstream.owner.as_deref(), Some("team"));
        assert_eq!(upstream.repo.as_deref(), Some("service"));

        let http_cred = remotes.iter().find(|r| r.name == "http-cred").unwrap();
        assert_eq!(
            http_cred.url,
            "http://ghes.company.com:8080/team/http-app.git"
        );
        assert!(!http_cred.url.contains("alice"));

        let ssh = remotes.iter().find(|r| r.name == "ssh-remote").unwrap();
        assert_eq!(ssh.url, "git@github.com:org/repo.git");
    }

    #[test]
    fn refuses_removing_or_reusing_non_managed_user_worktrees() {
        let sandbox = tempfile::tempdir().unwrap();
        let repo_root = sandbox.path().join("demo-repo");
        fs::create_dir(&repo_root).unwrap();
        let (repo, head_oid) =
            init_repo_with_commit(&repo_root, &[("README.md", "hello\n")], "init");

        // Create a user-managed worktree outside .nodalstudio-worktrees/<repo>
        let user_wt_path = sandbox.path().join("user-custom-wt");
        let base_commit = repo.find_commit(head_oid).unwrap();
        let user_branch = repo.branch("feat/user-owned", &base_commit, false).unwrap();
        let mut opts = WorktreeAddOptions::new();
        opts.reference(Some(user_branch.get()));
        repo.worktree("user-custom-wt", &user_wt_path, Some(&opts))
            .unwrap();

        let (primary_repo, primary_root, _) = open_primary_repo(&repo).unwrap();

        // find_reusable_worktree must NEVER claim the non-managed worktree by name or branch
        let by_name = find_reusable_worktree(
            &primary_repo,
            &primary_root,
            "user-custom-wt",
            false,
            Some("feat/user-owned"),
            None,
        )
        .unwrap();
        assert_eq!(by_name, None);

        let by_branch = find_reusable_worktree(
            &primary_repo,
            &primary_root,
            "other-name",
            false,
            Some("feat/user-owned"),
            None,
        )
        .unwrap();
        assert_eq!(by_branch, None);

        // remove_managed_worktree_in_repo must refuse even with force = true (before managed root exists)
        let err = remove_managed_worktree_in_repo(&repo, &user_wt_path, true).unwrap_err();
        assert!(
            err.starts_with("worktree_not_managed::"),
            "unexpected err: {err}"
        );
        assert!(user_wt_path.exists());

        // Even after a managed worktree exists (so managed_root directory exists on disk),
        // removal of the non-managed worktree must still be refused!
        let managed = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                branch_name: Some("feat/managed".to_owned()),
                base_ref: None,
                target_sha: None,
                detached: false,
                worktree_name: "wt-managed".to_owned(),
            },
        )
        .unwrap();
        assert!(Path::new(&managed.path).exists());

        let err_after = remove_managed_worktree_in_repo(&repo, &user_wt_path, true).unwrap_err();
        assert!(
            err_after.starts_with("worktree_not_managed::"),
            "unexpected err: {err_after}"
        );
        assert!(user_wt_path.exists());

        // Cleanup managed worktree still succeeds
        remove_managed_worktree_in_repo(&repo, Path::new(&managed.path), false).unwrap();
        assert!(!Path::new(&managed.path).exists());
    }

    #[test]
    fn rejects_managed_worktree_name_collision_with_different_branch() {
        let sandbox = tempfile::tempdir().unwrap();
        let repo_root = sandbox.path().join("branch-collision-repo");
        fs::create_dir(&repo_root).unwrap();
        let (repo, _) = init_repo_with_commit(&repo_root, &[("README.md", "v1\n")], "init");

        let created = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                branch_name: Some("feat/alpha".to_owned()),
                base_ref: None,
                target_sha: None,
                detached: false,
                worktree_name: "shared-name".to_owned(),
            },
        )
        .unwrap();
        assert_eq!(created.branch.as_deref(), Some("feat/alpha"));

        // Requesting the same worktree_name for a different branch must error instead of silently returning feat/alpha
        let collision_err = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                branch_name: Some("feat/beta".to_owned()),
                base_ref: None,
                target_sha: None,
                detached: false,
                worktree_name: "shared-name".to_owned(),
            },
        )
        .unwrap_err();
        assert!(
            collision_err.starts_with("worktree_branch_mismatch::"),
            "unexpected err: {collision_err}"
        );
    }

    fn detached_pr_input(worktree_name: &str, sha: Oid) -> CreateManagedWorktreeInput {
        CreateManagedWorktreeInput {
            branch_name: None,
            base_ref: None,
            target_sha: Some(sha.to_string()),
            detached: true,
            worktree_name: worktree_name.to_owned(),
        }
    }

    #[test]
    fn cleanup_preserves_ignored_files_in_an_otherwise_clean_worktree() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().join("demo");
        let (repo, head) = init_repo_with_commit(&root, &[(".gitignore", "local-only\n")], "base");
        let checkout =
            create_managed_worktree_in_repo(&repo, &detached_pr_input("review", head)).unwrap();
        let path = Path::new(&checkout.path);
        fs::write(path.join("local-only"), "keep").unwrap();
        let status = inspect_worktree_safety_in_repo(&repo, path).unwrap();
        assert!(!status.safe_to_remove);
        assert_eq!(status.untracked_files, 1);
        assert!(remove_managed_worktree_in_repo(&repo, path, false).is_err());
        assert_eq!(fs::read_to_string(path.join("local-only")).unwrap(), "keep");
    }

    #[test]
    fn review_refresh_preserves_ignored_files_on_a_path_collision() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().join("demo");
        let (repo, head) = init_repo_with_commit(&root, &[(".gitignore", "local-only\n")], "base");
        let tip = commit_files(&repo, &root, &[("local-only", "new")], "track new path");
        let checkout =
            create_managed_worktree_in_repo(&repo, &detached_pr_input("review", head)).unwrap();
        let path = Path::new(&checkout.path);
        fs::write(path.join("local-only"), "keep").unwrap();
        assert!(create_managed_worktree_in_repo(&repo, &detached_pr_input("review", tip)).is_err());
        assert_eq!(fs::read_to_string(path.join("local-only")).unwrap(), "keep");
        assert_eq!(
            git2::Repository::open(path)
                .unwrap()
                .head()
                .unwrap()
                .target(),
            Some(head)
        );
    }

    #[test]
    fn updates_clean_detached_pr_worktree_on_sha_drift_and_refuses_when_dirty() {
        let sandbox = tempfile::tempdir().unwrap();
        let repo_root = sandbox.path().join("pr-drift-repo");
        fs::create_dir(&repo_root).unwrap();
        let (repo, sha1) = init_repo_with_commit(
            &repo_root,
            &[("keep.txt", "v1\n"), ("old.txt", "remove-me\n")],
            "pr commit 1",
        );

        // Create a second commit with modifications, deletions, and additions
        fs::write(repo_root.join("keep.txt"), "v2\n").unwrap();
        fs::remove_file(repo_root.join("old.txt")).unwrap();
        fs::write(repo_root.join("added.txt"), "brand new\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("keep.txt")).unwrap();
        index.remove_path(Path::new("old.txt")).unwrap();
        index.add_path(Path::new("added.txt")).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let sig = git2::Signature::now("Test Author", "test@example.invalid").unwrap();
        let parent = repo.find_commit(sha1).unwrap();
        let sha2 = repo
            .commit(Some("HEAD"), &sig, &sig, "pr commit 2", &tree, &[&parent])
            .unwrap();
        drop(tree);
        drop(parent);

        // Create detached PR review worktree at sha1
        let pr_v1 =
            create_managed_worktree_in_repo(&repo, &detached_pr_input("pr-77", sha1)).unwrap();
        assert!(!pr_v1.reused);
        assert_eq!(pr_v1.branch, None);
        assert_eq!(pr_v1.head.as_deref(), Some(sha1.to_string().as_str()));
        assert_eq!(
            fs::read_to_string(Path::new(&pr_v1.path).join("keep.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "v1\n"
        );
        assert!(Path::new(&pr_v1.path).join("old.txt").exists());

        // Reusing at the same sha1 returns immediately with reused = true
        let pr_v1_again =
            create_managed_worktree_in_repo(&repo, &detached_pr_input("pr-77", sha1)).unwrap();
        assert!(pr_v1_again.reused);
        assert_eq!(pr_v1_again.head.as_deref(), Some(sha1.to_string().as_str()));

        // Clean worktree updates safely to sha2 when PR head drifts
        let pr_v2 =
            create_managed_worktree_in_repo(&repo, &detached_pr_input("pr-77", sha2)).unwrap();
        assert!(pr_v2.reused);
        assert_eq!(pr_v2.path, pr_v1.path);
        assert_eq!(pr_v2.branch, None);
        assert_eq!(pr_v2.head.as_deref(), Some(sha2.to_string().as_str()));
        assert_eq!(
            fs::read_to_string(Path::new(&pr_v2.path).join("keep.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "v2\n"
        );
        assert!(!Path::new(&pr_v2.path).join("old.txt").exists());
        assert_eq!(
            fs::read_to_string(Path::new(&pr_v2.path).join("added.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "brand new\n"
        );
        let clean_after_update =
            inspect_worktree_safety_in_repo(&repo, Path::new(&pr_v2.path)).unwrap();
        assert_eq!(clean_after_update.dirty_files, 0);
        assert_eq!(clean_after_update.untracked_files, 0);

        // Dirty tracked file prevents overwriting when switching back to sha1
        fs::write(Path::new(&pr_v2.path).join("keep.txt"), "user local edit\n").unwrap();
        let dirty_err =
            create_managed_worktree_in_repo(&repo, &detached_pr_input("pr-77", sha1)).unwrap_err();
        assert!(
            dirty_err.starts_with("worktree_dirty::"),
            "unexpected err: {dirty_err}"
        );
        assert_eq!(
            fs::read_to_string(Path::new(&pr_v2.path).join("keep.txt")).unwrap(),
            "user local edit\n"
        );

        // Restore tracked file and add untracked file: must still refuse
        fs::write(Path::new(&pr_v2.path).join("keep.txt"), "v2\n").unwrap();
        fs::write(Path::new(&pr_v2.path).join("scratch_notes.txt"), "wip\n").unwrap();
        let untracked_err =
            create_managed_worktree_in_repo(&repo, &detached_pr_input("pr-77", sha1)).unwrap_err();
        assert!(
            untracked_err.starts_with("worktree_dirty::"),
            "unexpected err: {untracked_err}"
        );
        assert_eq!(
            fs::read_to_string(Path::new(&pr_v2.path).join("scratch_notes.txt")).unwrap(),
            "wip\n"
        );
    }

    #[test]
    fn counts_unpushed_commits_on_branch_without_upstream_tracking() {
        let sandbox = tempfile::tempdir().unwrap();
        let repo_root = sandbox.path().join("no-upstream-repo");
        fs::create_dir(&repo_root).unwrap();
        let (repo, base_oid) =
            init_repo_with_commit(&repo_root, &[("app.txt", "v1\n")], "initial commit");

        // Simulate fetched remote tracking ref refs/remotes/origin/main at base_oid
        repo.remote("origin", "https://github.com/org/repo.git")
            .unwrap();
        repo.reference("refs/remotes/origin/main", base_oid, true, "remote main")
            .unwrap();

        let created = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                branch_name: Some("feat/123-slug".to_owned()),
                base_ref: None,
                target_sha: None,
                detached: false,
                worktree_name: "issue-123".to_owned(),
            },
        )
        .unwrap();

        // Newly branched at origin/main with 0 new commits -> 0 unpushed, safe to remove
        let initial_report =
            inspect_worktree_safety_in_repo(&repo, Path::new(&created.path)).unwrap();
        assert_eq!(initial_report.unpushed_commits, 0);
        assert!(initial_report.safe_to_remove);

        // Make 2 local commits on feat/123-slug WITHOUT setting any upstream tracking branch
        let wt_repo = git2::Repository::open(&created.path).unwrap();
        commit_files(
            &wt_repo,
            Path::new(&created.path),
            &[("app.txt", "v2\n")],
            "local commit 1",
        );
        let tip_oid = commit_files(
            &wt_repo,
            Path::new(&created.path),
            &[("app.txt", "v3\n")],
            "local commit 2",
        );

        let unpushed_report =
            inspect_worktree_safety_in_repo(&repo, Path::new(&created.path)).unwrap();
        assert_eq!(unpushed_report.dirty_files, 0);
        assert_eq!(unpushed_report.untracked_files, 0);
        assert_eq!(unpushed_report.unpushed_commits, 2);
        assert!(!unpushed_report.safe_to_remove);

        // Non-forced removal must be refused
        let err =
            remove_managed_worktree_in_repo(&repo, Path::new(&created.path), false).unwrap_err();
        assert!(err.starts_with("worktree_not_clean::"), "unexpected: {err}");

        // Once pushed/reachable from a remote tracking ref (even without upstream config), count becomes 0
        repo.reference(
            "refs/remotes/origin/feat/123-slug",
            tip_oid,
            true,
            "pushed remote ref",
        )
        .unwrap();
        let pushed_report =
            inspect_worktree_safety_in_repo(&repo, Path::new(&created.path)).unwrap();
        assert_eq!(pushed_report.unpushed_commits, 0);
        assert!(pushed_report.safe_to_remove);

        // Also test a local-only repository with NO refs/remotes/* at all
        let local_sandbox = tempfile::tempdir().unwrap();
        let local_root = local_sandbox.path().join("local-only");
        fs::create_dir(&local_root).unwrap();
        let (local_repo, _) = init_repo_with_commit(&local_root, &[("file.txt", "base\n")], "base");
        let local_wt = create_managed_worktree_in_repo(
            &local_repo,
            &CreateManagedWorktreeInput {
                branch_name: Some("feat/local-work".to_owned()),
                base_ref: None,
                target_sha: None,
                detached: false,
                worktree_name: "local-work".to_owned(),
            },
        )
        .unwrap();
        let local_wt_repo = git2::Repository::open(&local_wt.path).unwrap();
        commit_files(
            &local_wt_repo,
            Path::new(&local_wt.path),
            &[("file.txt", "changed\n")],
            "unpushed local work",
        );
        let local_report =
            inspect_worktree_safety_in_repo(&local_repo, Path::new(&local_wt.path)).unwrap();
        assert_eq!(local_report.unpushed_commits, 1);
        assert!(!local_report.safe_to_remove);
    }

    #[test]
    fn updating_detached_review_preserves_divergent_commits() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path();
        let (repo, base_sha) = init_repo_with_commit(root, &[("app.txt", "base\n")], "base");
        let review =
            create_managed_worktree_in_repo(&repo, &detached_pr_input("pr-42-review", base_sha))
                .unwrap();
        let review_repo = git2::Repository::open(&review.path).unwrap();
        let local_sha = commit_files(
            &review_repo,
            Path::new(&review.path),
            &[("local.txt", "review edit\n")],
            "local review commit",
        );
        let remote_sha = commit_files(
            &repo,
            root,
            &[("remote.txt", "new PR head\n")],
            "updated PR",
        );
        let refreshed =
            create_managed_worktree_in_repo(&repo, &detached_pr_input("pr-42-review", remote_sha))
                .unwrap();
        assert_eq!(
            refreshed.head.as_deref(),
            Some(remote_sha.to_string().as_str())
        );
        let backup = repo
            .find_reference(&format!(
                "refs/nodalstudio/review-backups/pr-42-review/{local_sha}"
            ))
            .unwrap();
        assert_eq!(backup.target(), Some(local_sha));
    }

    #[cfg(unix)]
    #[test]
    fn finds_registered_worktree_across_symlinked_parent_paths() {
        let sandbox = tempfile::tempdir().unwrap();
        let real_base = sandbox.path().join("real");
        let link_base = sandbox.path().join("link");
        fs::create_dir(&real_base).unwrap();
        std::os::unix::fs::symlink(&real_base, &link_base).unwrap();

        let repo_root = real_base.join("sym-repo");
        fs::create_dir(&repo_root).unwrap();
        let (repo, _) = init_repo_with_commit(&repo_root, &[("a.txt", "1\n")], "init");

        let created = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                branch_name: Some("feat/sym".to_owned()),
                base_ref: None,
                target_sha: None,
                detached: false,
                worktree_name: "wt-sym".to_owned(),
            },
        )
        .unwrap();

        let (primary_repo, _, _) = open_primary_repo(&repo).unwrap();
        let alias_path = link_base
            .join(WORKTREES_DIR_NAME)
            .join("sym-repo")
            .join("wt-sym");
        assert_eq!(
            find_registered_worktree_name(&primary_repo, &alias_path).as_deref(),
            Some("wt-sym")
        );

        // Removing via canonical path succeeds cleanly
        remove_managed_worktree_in_repo(&repo, Path::new(&created.path), false).unwrap();
        assert!(!Path::new(&created.path).exists());
    }

    #[test]
    fn detached_worktree_name_collision_preserves_non_managed_worktree_and_cleans_temp_branch() {
        let sandbox = tempfile::tempdir().unwrap();
        let repo_root = sandbox.path().join("repo");
        fs::create_dir(&repo_root).unwrap();
        let (repo, head_oid) = init_repo_with_commit(&repo_root, &[("a.txt", "1\n")], "init");

        // User creates their own non-managed worktree named "pr-42-review" outside .nodalstudio-worktrees
        let user_wt_path = sandbox.path().join("user-pr-42");
        let head_commit = repo.find_commit(head_oid).unwrap();
        let user_branch = repo.branch("user-work", &head_commit, false).unwrap();
        let mut opts = WorktreeAddOptions::new();
        opts.reference(Some(user_branch.get()));
        repo.worktree("pr-42-review", &user_wt_path, Some(&opts))
            .unwrap();
        let dirty_file = user_wt_path.join("important-unsaved.txt");
        fs::write(&dirty_file, "do not delete me\n").unwrap();

        let err = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                branch_name: None,
                base_ref: None,
                target_sha: Some(head_oid.to_string()),
                detached: true,
                worktree_name: "pr-42-review".to_owned(),
            },
        )
        .unwrap_err();
        assert!(
            err.starts_with("worktree_name_conflict::"),
            "expected worktree_name_conflict error, got: {err}"
        );
        // User's non-managed dirty worktree MUST still exist untouched
        assert!(dirty_file.exists());
        assert_eq!(
            fs::read_to_string(&dirty_file).unwrap(),
            "do not delete me\n"
        );
        // No leaked temporary init branches
        let leaked = repo
            .branches(Some(BranchType::Local))
            .unwrap()
            .filter_map(Result::ok)
            .filter_map(|(branch, _)| branch.name().ok().flatten().map(str::to_owned))
            .any(|name| name.starts_with("__nodal-wt-init-"));
        assert!(!leaked);
    }

    #[test]
    fn refuses_removing_active_worktree_and_scrubs_pat_in_git_output() {
        let sandbox = tempfile::tempdir().unwrap();
        let repo_root = sandbox.path().join("active-repo");
        fs::create_dir(&repo_root).unwrap();
        let (repo, _) = init_repo_with_commit(&repo_root, &[("a.txt", "1\n")], "init");

        let created = create_managed_worktree_in_repo(
            &repo,
            &CreateManagedWorktreeInput {
                branch_name: Some("feat/active-check".to_owned()),
                base_ref: None,
                target_sha: None,
                detached: false,
                worktree_name: "wt-active".to_owned(),
            },
        )
        .unwrap();
        let active_wt_repo = git2::Repository::open(&created.path).unwrap();
        let err = remove_managed_worktree_in_repo(&active_wt_repo, Path::new(&created.path), true)
            .unwrap_err();
        assert!(
            err.starts_with("worktree_is_active::"),
            "expected worktree_is_active error, got: {err}"
        );

        #[cfg(not(feature = "mac-app-store"))]
        {
            let scrubbed = truncate_git_output(
                "fatal: unable to access 'https://ghp_secret12345@github.com/org/repo.git/': 403",
            );
            assert!(!scrubbed.contains("ghp_secret12345"));
            assert!(scrubbed.contains("https://github.com/org/repo.git/"));
        }
    }

    #[test]
    fn switches_branches_only_after_tracked_changes_are_cleared() {
        let sandbox = tempfile::tempdir().unwrap();
        let repo_root = sandbox.path().join("sync-repo");
        fs::create_dir(&repo_root).unwrap();
        let (repo, _) = init_repo_with_commit(&repo_root, &[("README.md", "v1\n")], "init");
        // Modify file and verify dirty check blocks branch switch
        fs::write(repo_root.join("README.md"), "v2\n").unwrap();
        assert!(has_dirty_tracked_changes(&repo).unwrap());
        assert!(
            switch_branch_in_repo(&repo, "feat/new", true, None)
                .unwrap_err()
                .starts_with("git_dirty_worktree::")
        );

        fs::write(repo_root.join("README.md"), "v1\n").unwrap();
        assert!(!has_dirty_tracked_changes(&repo).unwrap());

        // Create and switch branch
        let switched = switch_branch_in_repo(&repo, "feat/new", true, None).unwrap();
        assert_eq!(switched.branch, "feat/new");
        assert_eq!(repo.head().unwrap().shorthand().ok(), Some("feat/new"));

        // Switch back to initial branch
        let back = switch_branch_in_repo(&repo, "master", false, None)
            .or_else(|_| switch_branch_in_repo(&repo, "main", false, None))
            .unwrap();
        assert!(back.branch == "master" || back.branch == "main");
    }

    #[test]
    fn commits_strictly_staged_changes_and_supports_unborn_head() {
        let sandbox = tempfile::tempdir().unwrap();
        let repo_root = sandbox.path().join("commit-repo");
        fs::create_dir(&repo_root).unwrap();
        let repo = git2::Repository::init(&repo_root).unwrap();
        let mut config = repo.config().unwrap();
        config.set_str("user.name", "Test Author").unwrap();
        config
            .set_str("user.email", "test@example.invalid")
            .unwrap();

        config.set_bool("commit.gpgsign", false).unwrap();
        config.set_str("core.hooksPath", "fixture-hooks").unwrap();

        // Reject empty message and empty/unstaged unborn repo
        assert!(
            commit_in_repo(&repo, "   \n ")
                .unwrap_err()
                .starts_with("git_commit_empty_message::")
        );
        fs::write(repo_root.join("README.md"), "hello\n").unwrap();
        assert!(
            commit_in_repo(&repo, "init")
                .unwrap_err()
                .starts_with("git_commit_nothing_staged::")
        );

        // Stage README.md and create initial commit on unborn HEAD
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("README.md")).unwrap();
        index.write().unwrap();

        let first = commit_in_repo(&repo, "feat: initial commit").unwrap();
        assert_eq!(first.summary, "feat: initial commit");
        assert_eq!(first.short_sha.len(), 7);
        assert!(first.branch.is_some());

        // Reject committing when only unstaged changes exist
        fs::write(repo_root.join("unstaged.txt"), "unstaged\n").unwrap();
        assert!(
            commit_in_repo(&repo, "should fail without staged changes")
                .unwrap_err()
                .starts_with("git_commit_nothing_staged::")
        );

        // Stage one file while leaving unstaged.txt untouched; commit only staged file
        fs::write(repo_root.join("staged.txt"), "staged\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("staged.txt")).unwrap();
        index.write().unwrap();

        let second = commit_in_repo(&repo, "feat: staged only\n\nBody details").unwrap();
        assert_eq!(second.summary, "feat: staged only");
        let head_commit = repo.head().unwrap().peel_to_commit().unwrap();
        assert_eq!(head_commit.id().to_string(), second.commit_sha);
        assert!(head_commit.tree().unwrap().get_name("staged.txt").is_some());
        assert!(
            head_commit
                .tree()
                .unwrap()
                .get_name("unstaged.txt")
                .is_none()
        );

        // Undo last commit (`git reset --soft HEAD~1`): HEAD moves back to `first`,
        // staged.txt remains staged in the index, and unstaged.txt stays untouched.
        let undone = undo_last_commit_in_repo(
            &repo,
            second.branch.as_deref(),
            Oid::from_str(&second.commit_sha).unwrap(),
        )
        .unwrap();
        assert_eq!(undone.undone_sha, second.commit_sha);
        assert_eq!(undone.head_sha, first.commit_sha);
        assert_eq!(undone.summary, "feat: staged only");
        assert_eq!(undone.message, "feat: staged only\n\nBody details");
        assert_eq!(
            repo.head()
                .unwrap()
                .peel_to_commit()
                .unwrap()
                .id()
                .to_string(),
            first.commit_sha
        );
        let idx = repo.index().unwrap();
        assert!(idx.get_path(Path::new("staged.txt"), 0).is_some());
        assert_eq!(
            fs::read_to_string(repo_root.join("unstaged.txt")).unwrap(),
            "unstaged\n"
        );

        // Cannot undo root commit
        assert!(
            undo_last_commit_in_repo(
                &repo,
                first.branch.as_deref(),
                Oid::from_str(&first.commit_sha).unwrap()
            )
            .unwrap_err()
            .starts_with("git_undo_root_commit::")
        );
    }
    #[test]
    fn undo_refuses_a_stale_branch_or_commit_before_moving_any_ref() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path();
        let (repo, initial) = init_repo_with_commit(root, &[("base.txt", "base")], "base");
        let branch = read_head_branch_and_sha(&repo).0.unwrap();
        let second = commit_files(&repo, root, &[("base.txt", "second")], "second");
        let peer = git2::Repository::open(root).unwrap();
        let second_commit = peer.find_commit(second).unwrap();
        let alternate = peer.branch("alternate", &second_commit, false).unwrap();
        peer.set_head(alternate.get().name().unwrap()).unwrap();
        assert_eq!(
            undo_last_commit_in_repo(&repo, Some(&branch), second).unwrap_err(),
            STALE
        );
        assert_eq!(repo.refname_to_id("refs/heads/alternate").unwrap(), second);
        assert_eq!(
            repo.refname_to_id(&format!("refs/heads/{branch}")).unwrap(),
            second
        );
        assert_eq!(
            undo_last_commit_in_repo(&repo, Some("alternate"), initial).unwrap_err(),
            STALE
        );
        let result = undo_last_commit_in_repo(&repo, Some("alternate"), second).unwrap();
        assert_eq!(result.head_sha, initial.to_string());
        assert_eq!(
            repo.refname_to_id(&format!("refs/heads/{branch}")).unwrap(),
            second
        );
    }

    #[test]
    fn sandbox_commit_refuses_required_signing_and_configured_hooks() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path();
        let (repo, _) = init_repo_with_commit(root, &[("base.txt", "base")], "base");
        fs::write(root.join("staged"), "fixture").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("staged")).unwrap();
        index.write().unwrap();
        let mut config = repo.config().unwrap();
        config.set_str("user.name", "Test Author").unwrap();
        config
            .set_str("user.email", "test@example.invalid")
            .unwrap();
        config.set_bool("commit.gpgsign", true).unwrap();
        assert!(
            commit_in_repo(&repo, "signed")
                .unwrap_err()
                .starts_with("git_commit_policy_unavailable::")
        );
        config.set_bool("commit.gpgsign", false).unwrap();
        config.set_str("core.hooksPath", "custom-hooks").unwrap();
        install_rejecting_hook(root, "custom-hooks");
        assert!(
            commit_in_repo(&repo, "hook")
                .unwrap_err()
                .starts_with("git_commit_policy_unavailable::")
        );
    }

    fn install_rejecting_hook(base: &Path, hooks_path: &str) {
        let directory = base.join(hooks_path);
        fs::create_dir_all(&directory).unwrap();
        let file = directory.join("pre-commit");
        fs::write(
            &file,
            "#!/bin/sh\necho 'fixture hook rejected commit' >&2\nexit 1\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(file, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[cfg(all(not(feature = "mac-app-store"), unix))]
    #[tokio::test]
    async fn desktop_git_commit_binds_index_and_branch_and_detects_hook_changes() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path();
        let (repo, original) = init_repo_with_commit(root, &[("base.txt", "base")], "base");
        let mut config = repo.config().unwrap();
        config.set_str("user.name", "Test Author").unwrap();
        config
            .set_str("user.email", "test@example.invalid")
            .unwrap();
        config.set_str("core.hooksPath", "custom-hooks").unwrap();
        config.set_bool("commit.gpgsign", false).unwrap();
        let project = Arc::new(Project::open(root.to_path_buf()).unwrap());
        let mut index = repo.index().unwrap();
        fs::write(root.join("staged"), "one").unwrap();
        index.add_path(Path::new("staged")).unwrap();
        index.write().unwrap();
        let before = project.git_revision().unwrap();
        fs::write(root.join("staged"), "two").unwrap();
        index.add_path(Path::new("staged")).unwrap();
        index.write().unwrap();
        let attempt = |revision| commit_with_git(Arc::clone(&project), "test", revision);
        assert_eq!(attempt(before).await.unwrap_err(), STALE);
        let before_switch = project.git_revision().unwrap();
        repo.branch("new", &repo.find_commit(original).unwrap(), false)
            .unwrap();
        repo.set_head("refs/heads/new").unwrap();
        assert_eq!(attempt(before_switch).await.unwrap_err(), STALE);
        let before_hook = project.git_revision().unwrap();
        let original_index = fs::read(repo.path().join("index")).unwrap();
        let lock = repo.path().join("index.lock");
        fs::write(&lock, "busy").unwrap();
        assert_eq!(
            attempt(before_hook.clone()).await.unwrap_err(),
            "codeReviewIndexLocked"
        );
        assert_eq!(fs::read_to_string(&lock).unwrap(), "busy");
        fs::remove_file(&lock).unwrap();
        assert_eq!(repo.head().unwrap().target(), Some(original));
        install_rejecting_hook(root, "custom-hooks");
        fs::write(root.join("extra"), "hook").unwrap();
        fs::write(
            root.join("custom-hooks/pre-commit"),
            "#!/bin/sh\ntest -f .git/index.lock || exit 1\ngit add extra\n",
        )
        .unwrap();
        let error = attempt(before_hook).await.unwrap_err();
        let committed = repo.head().unwrap().target().unwrap();
        assert_eq!(error, format!("git_commit_tree_changed::{committed}"));
        assert_ne!(repo.head().unwrap().target(), Some(original));
        assert_eq!(fs::read(repo.path().join("index")).unwrap(), original_index);
        assert!(!lock.exists());
    }

    #[cfg(all(not(feature = "mac-app-store"), unix))]
    #[tokio::test]
    async fn desktop_git_commit_honors_the_hook_and_signing_requirement() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path();
        let (repo, original) = init_repo_with_commit(root, &[("base.txt", "base")], "base");
        let project = Arc::new(Project::open(root.to_path_buf()).unwrap());
        let mut config = repo.config().unwrap();
        config.set_str("user.name", "Test Author").unwrap();
        config
            .set_str("user.email", "test@example.invalid")
            .unwrap();
        config.set_str("core.hooksPath", "custom-hooks").unwrap();
        install_rejecting_hook(root, "custom-hooks");
        fs::write(root.join("staged"), "fixture").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("staged")).unwrap();
        index.write().unwrap();
        let expected = project.git_revision().unwrap();
        let error = commit_with_git(Arc::clone(&project), "changes", expected.clone())
            .await
            .unwrap_err();
        assert!(error.contains("fixture hook rejected commit"), "{error}");
        fs::remove_file(root.join("custom-hooks/pre-commit")).unwrap();

        config.set_bool("commit.gpgsign", true).unwrap();
        config.set_str("gpg.format", "openpgp").unwrap();
        config
            .set_str("gpg.program", root.join("missing-gpg").to_str().unwrap())
            .unwrap();
        let error = commit_with_git(Arc::clone(&project), "changes", expected.clone())
            .await
            .unwrap_err();
        assert!(error.contains("failed to write commit object"), "{error}");
        assert_eq!(repo.head().unwrap().target(), Some(original));
        config.set_bool("commit.gpgsign", false).unwrap();
        let committed = commit_with_git(project, "changes", expected).await.unwrap();
        assert_eq!(committed.summary, "changes");
    }

    #[cfg(not(feature = "mac-app-store"))]
    #[tokio::test]
    async fn current_push_honors_tracking_and_refuses_ambiguous_or_bulk_destinations() {
        let sandbox = tempfile::tempdir().unwrap();
        let bare_path = sandbox.path().join("origin.git");
        let remote = git2::Repository::init_bare(&bare_path).unwrap();
        let work_path = sandbox.path().join("work");
        fs::create_dir_all(&work_path).unwrap();
        let (repo, initial) = init_repo_with_commit(&work_path, &[("base.txt", "base")], "base");
        let branch = read_head_branch_and_sha(&repo).0.unwrap();
        repo.remote("origin", bare_path.to_str().unwrap()).unwrap();
        let mut config = repo.config().unwrap();
        config
            .set_str(&format!("branch.{branch}.remote"), "origin")
            .unwrap();
        config
            .set_str(
                &format!("branch.{branch}.merge"),
                "refs/heads/review-fixture",
            )
            .unwrap();
        config.set_str("push.default", "simple").unwrap();
        assert!(current_push_target(&repo, &branch).is_err());

        config.set_str("push.default", "upstream").unwrap();
        let target = current_push_target(&repo, &branch).unwrap();
        assert_eq!(
            (
                target.remote.as_str(),
                target.branch.as_str(),
                target.publish
            ),
            ("origin", "review-fixture", false)
        );
        let applied = push_current_commit(&work_path, &branch, initial, target)
            .await
            .unwrap();
        assert_eq!(applied.branch, "review-fixture");
        assert_eq!(
            remote.refname_to_id("refs/heads/review-fixture").unwrap(),
            initial
        );
        assert!(
            remote
                .find_reference(&format!("refs/heads/{branch}"))
                .is_err()
        );

        config.set_str("push.default", "matching").unwrap();
        assert!(current_push_target(&repo, &branch).is_err());
        let mapping = format!("refs/heads/{branch}:refs/heads/deploy");
        config.set_str("remote.origin.push", &mapping).unwrap();
        assert_eq!(
            current_push_target(&repo, &branch).unwrap().branch,
            "deploy"
        );
        config
            .set_str("remote.origin.push", &format!("+{mapping}"))
            .unwrap();
        assert!(current_push_target(&repo, &branch).is_err());
    }

    #[cfg(not(feature = "mac-app-store"))]
    #[tokio::test]
    async fn pull_refuses_divergence_by_default_and_reports_autostash_conflicts() {
        let sandbox = tempfile::tempdir().unwrap();
        let bare_path = sandbox.path().join("origin.git");
        git2::Repository::init_bare(&bare_path).unwrap();
        let writer = sandbox.path().join("writer");
        fs::create_dir_all(&writer).unwrap();
        let (upstream, _) = init_repo_with_commit(&writer, &[("shared", "base\n")], "base");
        upstream
            .remote("origin", bare_path.to_str().unwrap())
            .unwrap();
        let branch = read_head_branch_and_sha(&upstream).0.unwrap();
        let remote_ref = format!("refs/heads/{branch}");
        run_git_network_command(&writer, &["push", "-u", "origin", &remote_ref], "test")
            .await
            .unwrap();
        let local_path = sandbox.path().join("local");
        let local = git2::build::RepoBuilder::new()
            .branch(&branch)
            .clone(bare_path.to_str().unwrap(), &local_path)
            .unwrap();
        let mut config = local.config().unwrap();
        config.set_str("user.name", "Test Author").unwrap();
        config
            .set_str("user.email", "test@example.invalid")
            .unwrap();
        config.set_bool("commit.gpgsign", false).unwrap();
        let original = commit_files(&local, &local_path, &[("local", "local commit\n")], "local");
        commit_files(
            &upstream,
            &writer,
            &[("shared", "remote version\n")],
            "remote",
        );
        run_git_network_command(&writer, &["push", "origin", &remote_ref], "test")
            .await
            .unwrap();
        let failed = run_git_pull_command(&local_path, "ff_only", "origin", &branch, true)
            .await
            .unwrap_err();
        assert!(failed.starts_with("git_diverged::"), "{failed}");
        assert_eq!(local.head().unwrap().target(), Some(original));

        fs::write(local_path.join("shared"), "uncommitted local version\n").unwrap();
        let conflict = run_git_pull_command(&local_path, "rebase", "origin", &branch, true)
            .await
            .unwrap_err();
        assert!(
            conflict.starts_with("git_pull_autostash_conflict::"),
            "{conflict}"
        );
        let mut refreshed_index = local.index().unwrap();
        refreshed_index.read(true).unwrap();
        assert!(refreshed_index.has_conflicts());
        assert!(local.find_reference("refs/stash").is_ok());
    }
}
