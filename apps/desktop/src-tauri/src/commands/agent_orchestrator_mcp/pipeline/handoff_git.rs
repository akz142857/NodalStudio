//! Real native-Git (`git2`) isolated content handoff, synthetic ODB baseline
//! materialization, deduplicated multi-task integration, and dual diff inspection.
//!
//! Safety guarantees:
//! - Never creates, updates, or deletes any user branch (`refs/heads/*`), tag, or remote ref.
//! - Never mutates the primary worktree (`HEAD`, index, or working directory files).
//! - Rejects symlinks, submodules, path traversal, `.git` paths, `.gitignore`-ignored files,
//!   sensitive secret files, unauthorized untracked files, binary patches, and merge conflicts.
//! - Uses an unreachable ODB commit object + detached managed worktree so downstream tasks
//!   and integration tests start on a clean comparable HEAD even when upstream modified test files.

use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write as _,
    path::Path,
};

#[cfg(test)]
use git2::WorktreePruneOptions;
use git2::{
    DiffOptions, FileMode, ObjectType, Oid, Repository, RepositoryOpenFlags, Signature,
    StatusOptions, Tree,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use snapshot_store::milestones::MilestoneArtifactRecord;
#[cfg(test)]
use uuid::Uuid;

use super::super::fingerprint::compute_workspace_fingerprint_sync;
use crate::code_view::github_git::{
    canonicalize_or_normalize, create_detached_worktree, managed_worktrees_root, resolve_commit,
};

const MAX_HANDOFF_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_HANDOFF_FILES: usize = 512;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HandoffFileEntry {
    pub path: String,
    /// `"add"`, `"modify"`, or `"delete"`.
    pub action: String,
    /// POSIX file mode (`0o100644` or `0o100755`).
    pub mode: u32,
    /// Exact Git blob OID in the task's baseline tree (for `modify`/`delete`).
    pub base_blob_sha: Option<String>,
    /// SHA-256 hex digest of UTF-8 file content (for `add`/`modify`).
    pub content_sha256: Option<String>,
    /// UTF-8 file contents (for `add`/`modify`).
    pub content: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HandoffManifest {
    pub schema_version: u32,
    pub base_commit: String,
    pub commit_oid: Option<String>,
    pub entries: Vec<HandoffFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CapturedHandoff {
    pub base_commit: String,
    pub commit_oid: Option<String>,
    pub source_fingerprint: String,
    pub content_digest: String,
    pub manifest: HandoffManifest,
    pub manifest_json: String,
    pub patch_text: String,
}

#[derive(Debug, Clone)]
pub(crate) struct HandoffBundle {
    pub artifact_id: String,
    pub task_key: String,
    pub manifest: HandoffManifest,
    pub dedup_sources: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum HandoffMergeOutcome {
    Merged {
        entries: Vec<HandoffFileEntry>,
        dedup_order: Vec<String>,
        candidate_digest: String,
    },
    Conflict {
        conflict_paths: Vec<String>,
        reason: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MaterializedWorktree {
    pub worktree_path: String,
    pub worktree_name: String,
    pub synthetic_commit_oid: String,
    pub base_commit: String,
    pub clean_fingerprint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DualDiffReport {
    pub original_base_commit: String,
    pub synthetic_base_commit: String,
    pub incremental_changed_paths: Vec<String>,
    pub full_changed_paths: Vec<String>,
    pub incremental_patch: String,
    pub full_patch: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Validates a repository-relative path against traversal, absolute paths, `.git` tampering,
/// and sensitive secret filenames.
pub(crate) fn validate_handoff_path(rel_path: &str) -> Result<(), String> {
    if rel_path.is_empty()
        || rel_path.contains('\0')
        || rel_path.contains('\\')
        || rel_path.chars().any(char::is_control)
    {
        return Err(format!("invalid_path::Unsafe handoff path '{rel_path}'."));
    }
    let path = Path::new(rel_path);
    if path.is_absolute() {
        return Err(format!(
            "path_traversal::Absolute path '{rel_path}' is forbidden in handoff."
        ));
    }
    let mut segments = Vec::new();
    for comp in path.components() {
        match comp {
            std::path::Component::Normal(seg) => {
                let s = seg.to_str().ok_or_else(|| {
                    format!("invalid_path::Non-UTF-8 path segment in '{rel_path}'.")
                })?;
                if s == ".git" || s.eq_ignore_ascii_case(".gitmodules") {
                    return Err(format!(
                        "forbidden_git_path::Path '{rel_path}' touches Git metadata and is rejected."
                    ));
                }
                segments.push(s);
            }
            _ => {
                return Err(format!(
                    "path_traversal::Path '{rel_path}' contains forbidden traversal components."
                ));
            }
        }
    }
    if segments.is_empty() {
        return Err("invalid_path::Empty handoff path.".into());
    }
    if is_sensitive_path(&segments) {
        return Err(format!(
            "sensitive_file_rejected::Path '{rel_path}' matches sensitive credential/secret rules and cannot be handed off."
        ));
    }
    Ok(())
}

fn is_sensitive_path(segments: &[&str]) -> bool {
    let Some(&file_name_raw) = segments.last() else {
        return true;
    };
    let file_name = file_name_raw.to_ascii_lowercase();
    let full_lower = segments
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect::<Vec<_>>()
        .join("/");

    // Allow safe template/example env files.
    let is_env_template = matches!(
        file_name.as_str(),
        ".env.example" | ".env.sample" | ".env.template" | ".env.dist"
    );
    if !is_env_template && (file_name == ".env" || file_name.starts_with(".env.")) {
        return true;
    }

    if matches!(
        file_name.as_str(),
        "id_rsa"
            | "id_dsa"
            | "id_ed25519"
            | "id_ecdsa"
            | ".npmrc"
            | ".pypirc"
            | ".netrc"
            | "credentials.json"
            | "kubeconfig"
            | "secrets.json"
            | "secrets.yaml"
            | "secrets.yml"
            | "secrets.toml"
            | ".htpasswd"
    ) {
        return true;
    }

    let sensitive_exts = [
        ".pem",
        ".key",
        ".p12",
        ".pfx",
        ".jks",
        ".keystore",
        ".kdbx",
        ".secret",
    ];
    if sensitive_exts.iter().any(|ext| file_name.ends_with(ext)) {
        return true;
    }

    if file_name.starts_with("service-account")
        && Path::new(file_name_raw)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        return true;
    }
    if full_lower.contains(".aws/credentials") || full_lower.contains(".ssh/") {
        return true;
    }
    false
}

fn tree_blob_sha(tree: &Tree<'_>, rel_path: &str) -> Option<(String, u32)> {
    let entry = tree.get_path(Path::new(rel_path)).ok()?;
    let mode = u32::try_from(entry.filemode()).unwrap_or(0o100_644);
    Some((entry.id().to_string(), mode))
}

fn read_validated_utf8_file(worktree_path: &Path, rel_path: &str) -> Result<(String, u32), String> {
    let full = worktree_path.join(rel_path);
    let meta = std::fs::symlink_metadata(&full)
        .map_err(|err| format!("handoff_read_failed::Cannot inspect '{rel_path}': {err}"))?;
    if meta.file_type().is_symlink() {
        return Err(format!(
            "symlink_rejected::Symlink '{rel_path}' is rejected in isolated handoff."
        ));
    }
    if !meta.is_file() {
        return Err(format!(
            "unsupported_entry::Non-regular file '{rel_path}' is rejected in isolated handoff."
        ));
    }
    let len = usize::try_from(meta.len()).unwrap_or(usize::MAX);
    if len > MAX_HANDOFF_FILE_BYTES {
        return Err(format!(
            "file_too_large::File '{rel_path}' exceeds the handoff size limit."
        ));
    }
    let bytes = std::fs::read(&full)
        .map_err(|err| format!("handoff_read_failed::Cannot read '{rel_path}': {err}"))?;
    if bytes.contains(&0) {
        return Err(format!(
            "unsupported_binary_handoff::Binary file '{rel_path}' cannot be handed off without an explicit binary policy."
        ));
    }
    let text = String::from_utf8(bytes).map_err(|_| {
        format!("unsupported_binary_handoff::Non-UTF-8 file '{rel_path}' cannot be handed off.")
    })?;
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 != 0 {
            0o100_755
        } else {
            0o100_644
        }
    };
    #[cfg(not(unix))]
    let mode = 0o100_644;
    Ok((text, mode))
}

fn render_simple_patch(entries: &[HandoffFileEntry]) -> String {
    let mut out = String::new();
    for entry in entries {
        let _ = writeln!(out, "--- a/{}\n+++ b/{}", entry.path, entry.path);
        match entry.action.as_str() {
            "delete" => {
                out.push_str("@@ deleted file @@\n");
            }
            "add" | "modify" => {
                let _ = writeln!(out, "@@ {} mode={:o} @@", entry.action, entry.mode);
                if let Some(ref content) = entry.content {
                    for line in content.lines() {
                        out.push('+');
                        out.push_str(line);
                        out.push('\n');
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// Captures a deterministic, security-checked handoff manifest + patch from a task worktree.
///
/// - When `allow_commit == true` and HEAD has a clean authorized commit ahead of `base_commit`,
///   captures that commit's full OID and validated diff against `base_commit`.
/// - When `allow_commit == false` (`no_commit`), never creates a commit or mutates any ref;
///   captures validated staged/unstaged/untracked changes relative to `base_commit`.
/// - Re-verifies workspace fingerprint before and after capture to reject concurrent mutations.
#[allow(clippy::too_many_lines)]
pub(crate) fn capture_task_handoff(
    worktree_path: &Path,
    base_commit: &str,
    allow_commit: bool,
    allowed_untracked: Option<&BTreeSet<String>>,
) -> Result<CapturedHandoff, String> {
    let wt_str = worktree_path
        .to_str()
        .ok_or_else(|| "invalid_worktree_path::Worktree path is not valid UTF-8.".to_owned())?;
    let before_fp = compute_workspace_fingerprint_sync(wt_str);
    if let Some(issue) = before_fp.issue {
        return Err(format!(
            "fingerprint_unavailable::Cannot verify source worktree state ({issue:?})."
        ));
    }

    let repo = Repository::open_ext(
        worktree_path,
        RepositoryOpenFlags::NO_SEARCH,
        &[] as &[&std::ffi::OsStr],
    )
    .map_err(|err| format!("git_open_failed::{err}"))?;

    let base_obj = resolve_commit(&repo, base_commit)?;
    let base_oid_str = base_obj.id().to_string();
    let base_tree = base_obj
        .tree()
        .map_err(|err| format!("git_base_tree_failed::{err}"))?;

    let head_commit = repo
        .head()
        .and_then(|h| h.peel_to_commit())
        .map_err(|err| format!("git_head_failed::{err}"))?;
    let head_oid_str = head_commit.id().to_string();

    if !allow_commit && head_oid_str != base_oid_str {
        return Err(format!(
            "commit_policy_violation::No-commit policy forbids commits beyond baseline {base_oid_str}, found HEAD {head_oid_str}."
        ));
    }

    let mut entries_map: BTreeMap<String, HandoffFileEntry> = BTreeMap::new();
    let committed_mode =
        allow_commit && head_oid_str != base_oid_str && before_fp.dirty_files.is_empty();

    if committed_mode {
        let head_tree = head_commit
            .tree()
            .map_err(|err| format!("git_head_tree_failed::{err}"))?;
        let mut diff_opts = DiffOptions::new();
        diff_opts.include_typechange(true);
        let diff = repo
            .diff_tree_to_tree(Some(&base_tree), Some(&head_tree), Some(&mut diff_opts))
            .map_err(|err| format!("git_diff_failed::{err}"))?;

        for delta in diff.deltas() {
            let path = delta
                .new_file()
                .path()
                .or_else(|| delta.old_file().path())
                .and_then(Path::to_str)
                .ok_or_else(|| "invalid_path::Non-UTF-8 path in commit diff.".to_owned())?
                .to_owned();
            validate_handoff_path(&path)?;

            let new_mode = delta.new_file().mode();
            let old_mode = delta.old_file().mode();
            if matches!(new_mode, FileMode::Link | FileMode::Commit)
                || matches!(old_mode, FileMode::Link | FileMode::Commit)
            {
                return Err(format!(
                    "symlink_or_submodule_rejected::Path '{path}' is a symlink or submodule and is rejected."
                ));
            }
            if repo.status_should_ignore(Path::new(&path)).unwrap_or(false) {
                return Err(format!(
                    "ignored_file_rejected::Ignored file '{path}' cannot be included in handoff."
                ));
            }

            let base_blob = tree_blob_sha(&base_tree, &path).map(|(sha, _)| sha);
            match delta.status() {
                git2::Delta::Deleted => {
                    entries_map.insert(
                        path.clone(),
                        HandoffFileEntry {
                            path,
                            action: "delete".into(),
                            mode: 0o100_644,
                            base_blob_sha: base_blob,
                            content_sha256: None,
                            content: None,
                        },
                    );
                }
                git2::Delta::Added | git2::Delta::Modified | git2::Delta::Typechange => {
                    let blob = repo
                        .find_blob(delta.new_file().id())
                        .map_err(|err| format!("git_blob_failed::{err}"))?;
                    if blob.content().len() > MAX_HANDOFF_FILE_BYTES {
                        return Err(format!(
                            "file_too_large::File '{path}' exceeds the handoff size limit."
                        ));
                    }
                    if blob.content().contains(&0) {
                        return Err(format!(
                            "unsupported_binary_handoff::Binary file '{path}' cannot be handed off."
                        ));
                    }
                    let text = String::from_utf8(blob.content().to_vec()).map_err(|_| {
                        format!("unsupported_binary_handoff::Non-UTF-8 file '{path}' cannot be handed off.")
                    })?;
                    let mode = if new_mode == FileMode::BlobExecutable {
                        0o100_755
                    } else {
                        0o100_644
                    };
                    let action = if base_blob.is_some() { "modify" } else { "add" };
                    let digest = sha256_hex(text.as_bytes());
                    entries_map.insert(
                        path.clone(),
                        HandoffFileEntry {
                            path,
                            action: action.into(),
                            mode,
                            base_blob_sha: base_blob,
                            content_sha256: Some(digest),
                            content: Some(text),
                        },
                    );
                }
                _ => {}
            }
        }
    } else {
        // Inspect working directory relative to base_tree without creating any commits or refs.
        let mut status_opts = StatusOptions::new();
        status_opts
            .include_untracked(true)
            .recurse_untracked_dirs(true)
            .include_ignored(false)
            .renames_head_to_index(false)
            .renames_index_to_workdir(false);
        let statuses = repo
            .statuses(Some(&mut status_opts))
            .map_err(|err| format!("git_status_failed::{err}"))?;

        let mut candidate_paths = BTreeSet::new();
        for entry in statuses.iter() {
            let st = entry.status();
            let Ok(rel) = entry.path() else {
                return Err("invalid_path::Non-UTF-8 status path in worktree.".into());
            };
            if st.is_ignored() {
                continue;
            }
            validate_handoff_path(rel)?;
            if st.is_wt_new() && !st.is_index_new() {
                // Default-deny untracked files: only explicitly declared new files may be handed off.
                let explicitly_allowed = allowed_untracked.is_some_and(|set| set.contains(rel));
                if !explicitly_allowed {
                    return Err(format!(
                        "unauthorized_untracked_file::Untracked file '{rel}' is not explicitly declared in allowed handoff scope."
                    ));
                }
            }
            candidate_paths.insert(rel.to_owned());
        }

        // Also check tree-to-index changes in case base_commit differs from HEAD under allow_commit with dirty files.
        if head_oid_str != base_oid_str {
            let head_tree = head_commit
                .tree()
                .map_err(|err| format!("git_head_tree_failed::{err}"))?;
            let diff = repo
                .diff_tree_to_tree(Some(&base_tree), Some(&head_tree), None)
                .map_err(|err| format!("git_diff_failed::{err}"))?;
            for delta in diff.deltas() {
                if let Some(p) = delta
                    .new_file()
                    .path()
                    .or_else(|| delta.old_file().path())
                    .and_then(Path::to_str)
                {
                    candidate_paths.insert(p.to_owned());
                }
            }
        }

        if candidate_paths.len() > MAX_HANDOFF_FILES {
            return Err(format!(
                "handoff_too_many_files::Too many changed files ({}) in handoff.",
                candidate_paths.len()
            ));
        }

        for rel in candidate_paths {
            validate_handoff_path(&rel)?;
            if repo.status_should_ignore(Path::new(&rel)).unwrap_or(false) {
                return Err(format!(
                    "ignored_file_rejected::Ignored file '{rel}' cannot be included in handoff."
                ));
            }

            let base_entry = base_tree.get_path(Path::new(&rel)).ok();
            if let Some(ref be) = base_entry
                && matches!(be.filemode(), 0o120_000 | 0o160_000)
            {
                return Err(format!(
                    "symlink_or_submodule_rejected::Path '{rel}' is a symlink or submodule in base tree."
                ));
            }
            let base_blob = base_entry.as_ref().map(|e| e.id().to_string());

            let full = worktree_path.join(&rel);
            match std::fs::symlink_metadata(&full) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        return Err(format!(
                            "symlink_rejected::Symlink '{rel}' is rejected in isolated handoff."
                        ));
                    }
                    if meta.is_dir() {
                        // A nested git repo / submodule directory inside a tracked path must be rejected.
                        if full.join(".git").exists() {
                            return Err(format!(
                                "submodule_rejected::Nested repository or submodule '{rel}' is rejected."
                            ));
                        }
                        continue;
                    }
                    let (content, mode) = read_validated_utf8_file(worktree_path, &rel)?;
                    let content_sha = sha256_hex(content.as_bytes());
                    let action = if base_blob.is_some() { "modify" } else { "add" };
                    entries_map.insert(
                        rel.clone(),
                        HandoffFileEntry {
                            path: rel,
                            action: action.into(),
                            mode,
                            base_blob_sha: base_blob,
                            content_sha256: Some(content_sha),
                            content: Some(content),
                        },
                    );
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    if base_blob.is_some() {
                        entries_map.insert(
                            rel.clone(),
                            HandoffFileEntry {
                                path: rel,
                                action: "delete".into(),
                                mode: 0o100_644,
                                base_blob_sha: base_blob,
                                content_sha256: None,
                                content: None,
                            },
                        );
                    }
                }
                Err(err) => {
                    return Err(format!(
                        "handoff_read_failed::Cannot inspect '{rel}': {err}"
                    ));
                }
            }
        }
    }

    let after_fp = compute_workspace_fingerprint_sync(wt_str);
    if after_fp.issue.is_some()
        || after_fp.fingerprint != before_fp.fingerprint
        || after_fp.head_commit != before_fp.head_commit
    {
        return Err(
            "source_changed_during_capture::Worktree changed while capturing handoff artifact."
                .into(),
        );
    }

    let entries: Vec<HandoffFileEntry> = entries_map.into_values().collect();
    let commit_oid = committed_mode.then_some(head_oid_str);
    let manifest = HandoffManifest {
        schema_version: 1,
        base_commit: base_oid_str.clone(),
        commit_oid: commit_oid.clone(),
        entries,
    };
    let manifest_json =
        serde_json::to_string(&manifest).map_err(|err| format!("manifest_serialize::{err}"))?;
    let content_digest = sha256_hex(manifest_json.as_bytes());
    let patch_text = render_simple_patch(&manifest.entries);

    Ok(CapturedHandoff {
        base_commit: base_oid_str,
        commit_oid,
        source_fingerprint: after_fp.fingerprint,
        content_digest,
        manifest,
        manifest_json,
        patch_text,
    })
}

#[derive(Debug, Clone)]
struct EffectiveEntry {
    entry: HandoffFileEntry,
    /// Task keys that have contributed to the current effective state of this path.
    owner_tasks: BTreeSet<String>,
    /// Current Git blob OID if written into ODB or inherited from base tree.
    effective_blob_oid: Option<String>,
}

/// Merges an ordered list of handoff bundles on top of `original_base_commit` with:
/// - Transitive ancestor deduplication (`A -> B` + `C` applies `A` only once);
/// - Strict conflict detection (never auto-overwrites incompatible concurrent changes).
#[allow(clippy::too_many_lines)]
pub(crate) fn merge_handoff_bundles(
    primary_repo: &Repository,
    original_base_commit: &str,
    bundles: &[HandoffBundle],
) -> Result<HandoffMergeOutcome, String> {
    let base_commit = resolve_commit(primary_repo, original_base_commit)?;
    let base_tree = base_commit
        .tree()
        .map_err(|err| format!("git_base_tree_failed::{err}"))?;

    let mut applied_artifact_ids = BTreeSet::new();
    let mut applied_task_keys = BTreeSet::new();
    let mut dedup_order = Vec::new();
    let mut effective: BTreeMap<String, EffectiveEntry> = BTreeMap::new();
    let mut conflict_paths = BTreeSet::new();

    for bundle in bundles {
        if !applied_artifact_ids.insert(bundle.artifact_id.clone()) {
            continue;
        }
        if !applied_task_keys.insert(bundle.task_key.clone()) {
            continue;
        }
        dedup_order.push(bundle.task_key.clone());

        let known_ancestors: BTreeSet<&str> =
            bundle.dedup_sources.iter().map(String::as_str).collect();

        for entry in &bundle.manifest.entries {
            validate_handoff_path(&entry.path)?;

            let new_git_blob_oid = if let Some(ref content) = entry.content {
                // Compute Git blob OID without mutating refs.
                let oid = primary_repo
                    .blob(content.as_bytes())
                    .map_err(|err| format!("git_blob_hash_failed::{err}"))?;
                Some(oid.to_string())
            } else {
                None
            };

            if let Some(prev) = effective.get(&entry.path) {
                // Identical change from another branch (idempotent) or already applied.
                if prev.entry.action == entry.action
                    && prev.entry.mode == entry.mode
                    && prev.entry.content_sha256 == entry.content_sha256
                {
                    continue;
                }

                // Downstream task B building on top of upstream A may modify A's file
                // ONLY if A is declared in B's dedup_sources AND B's base_blob_sha matches A's output.
                let builds_on_previous = prev
                    .owner_tasks
                    .iter()
                    .all(|owner| known_ancestors.contains(owner.as_str()));
                let base_matches_prev = match (&prev.entry.action[..], &entry.action[..]) {
                    ("delete", "add") => entry.base_blob_sha.is_none(),
                    ("add" | "modify", "modify" | "delete") => {
                        entry.base_blob_sha == prev.effective_blob_oid
                    }
                    _ => false,
                };

                if builds_on_previous && base_matches_prev {
                    let mut owners = prev.owner_tasks.clone();
                    owners.insert(bundle.task_key.clone());
                    effective.insert(
                        entry.path.clone(),
                        EffectiveEntry {
                            entry: entry.clone(),
                            owner_tasks: owners,
                            effective_blob_oid: new_git_blob_oid,
                        },
                    );
                } else {
                    conflict_paths.insert(entry.path.clone());
                }
            } else {
                // First change to this path: verify its base_blob_sha matches original_base_tree.
                let base_oid = tree_blob_sha(&base_tree, &entry.path).map(|(oid, _)| oid);
                let base_ok = match entry.action.as_str() {
                    "add" => base_oid.is_none() || entry.base_blob_sha == base_oid,
                    "modify" | "delete" => {
                        entry.base_blob_sha.is_some() && entry.base_blob_sha == base_oid
                    }
                    _ => false,
                };
                if !base_ok {
                    conflict_paths.insert(entry.path.clone());
                    continue;
                }
                let mut owners = BTreeSet::new();
                owners.insert(bundle.task_key.clone());
                effective.insert(
                    entry.path.clone(),
                    EffectiveEntry {
                        entry: entry.clone(),
                        owner_tasks: owners,
                        effective_blob_oid: new_git_blob_oid,
                    },
                );
            }
        }
    }

    if !conflict_paths.is_empty() {
        let paths: Vec<String> = conflict_paths.into_iter().collect();
        return Ok(HandoffMergeOutcome::Conflict {
            reason: format!(
                "integration_conflict::Conflicting changes detected on path(s): {}",
                paths.join(", ")
            ),
            conflict_paths: paths,
        });
    }

    let entries: Vec<HandoffFileEntry> = effective.into_values().map(|e| e.entry).collect();
    let digest_payload = serde_json::json!({
        "baseCommit": base_commit.id().to_string(),
        "dedupOrder": dedup_order,
        "entries": entries,
    });
    let candidate_digest = sha256_hex(digest_payload.to_string().as_bytes());
    Ok(HandoffMergeOutcome::Merged {
        entries,
        dedup_order,
        candidate_digest,
    })
}

/// Recursively applies sorted path updates (`Some((blob_oid, mode))` to upsert, `None` to delete)
/// onto a base `git2::Tree`, writing new tree objects solely into the repository's ODB.
fn apply_updates_to_tree(
    repo: &Repository,
    base_tree: Option<&Tree<'_>>,
    updates: &BTreeMap<String, Option<(Oid, i32)>>,
) -> Result<Oid, String> {
    let mut direct_files: BTreeMap<String, Option<(Oid, i32)>> = BTreeMap::new();
    let mut subdirs: BTreeMap<String, BTreeMap<String, Option<(Oid, i32)>>> = BTreeMap::new();

    for (path, change) in updates {
        if let Some((dir, rest)) = path.split_once('/') {
            subdirs
                .entry(dir.to_owned())
                .or_default()
                .insert(rest.to_owned(), *change);
        } else {
            direct_files.insert(path.clone(), *change);
        }
    }

    let mut builder = repo
        .treebuilder(base_tree)
        .map_err(|err| format!("git_treebuilder_failed::{err}"))?;

    for (name, change) in direct_files {
        match change {
            Some((oid, mode)) => {
                builder
                    .insert(&name, oid, mode)
                    .map_err(|err| format!("git_tree_insert_failed::{err}"))?;
            }
            None => {
                if builder.get(&name).ok().flatten().is_some() {
                    builder
                        .remove(&name)
                        .map_err(|err| format!("git_tree_remove_failed::{err}"))?;
                }
            }
        }
    }

    for (dir_name, child_updates) in subdirs {
        let existing_sub = base_tree
            .and_then(|t| t.get_name(&dir_name))
            .filter(|e| e.kind() == Some(ObjectType::Tree))
            .and_then(|e| repo.find_tree(e.id()).ok());
        let new_sub_oid = apply_updates_to_tree(repo, existing_sub.as_ref(), &child_updates)?;
        let new_sub_tree = repo
            .find_tree(new_sub_oid)
            .map_err(|err| format!("git_find_tree_failed::{err}"))?;
        if new_sub_tree.is_empty() {
            if builder.get(&dir_name).ok().flatten().is_some() {
                builder
                    .remove(&dir_name)
                    .map_err(|err| format!("git_tree_remove_failed::{err}"))?;
            }
        } else {
            builder
                .insert(&dir_name, new_sub_oid, i32::from(FileMode::Tree))
                .map_err(|err| format!("git_tree_insert_failed::{err}"))?;
        }
    }

    builder
        .write()
        .map_err(|err| format!("git_tree_write_failed::{err}"))
}

/// Creates an unreachable synthetic commit object in the repository's ODB representing
/// `base_commit + entries`, without touching ANY user ref (`refs/heads/*`, `refs/tags/*`, etc.)
/// or primary worktree files.
pub(crate) fn write_synthetic_baseline_commit(
    primary_repo: &Repository,
    base_commit_spec: &str,
    entries: &[HandoffFileEntry],
    label: &str,
) -> Result<Oid, String> {
    let base_commit = resolve_commit(primary_repo, base_commit_spec)?;
    let base_tree = base_commit
        .tree()
        .map_err(|err| format!("git_base_tree_failed::{err}"))?;

    let mut updates: BTreeMap<String, Option<(Oid, i32)>> = BTreeMap::new();
    for entry in entries {
        validate_handoff_path(&entry.path)?;
        match entry.action.as_str() {
            "delete" => {
                updates.insert(entry.path.clone(), None);
            }
            "add" | "modify" => {
                let content = entry.content.as_deref().ok_or_else(|| {
                    format!(
                        "missing_handoff_content::Entry '{}' lacks content.",
                        entry.path
                    )
                })?;
                let blob_oid = primary_repo
                    .blob(content.as_bytes())
                    .map_err(|err| format!("git_blob_write_failed::{err}"))?;
                let git_mode = if entry.mode == 0o100_755 {
                    i32::from(FileMode::BlobExecutable)
                } else {
                    i32::from(FileMode::Blob)
                };
                updates.insert(entry.path.clone(), Some((blob_oid, git_mode)));
            }
            other => {
                return Err(format!("invalid_handoff_action::Unknown action '{other}'."));
            }
        }
    }

    let tree_oid = apply_updates_to_tree(primary_repo, Some(&base_tree), &updates)?;
    let tree = primary_repo
        .find_tree(tree_oid)
        .map_err(|err| format!("git_find_tree_failed::{err}"))?;

    let sig = Signature::new(
        "NodalStudio Isolated Baseline",
        "isolated-baseline@nodalstudio.local",
        &git2::Time::new(0, 0),
    )
    .map_err(|err| format!("git_sig_failed::{err}"))?;
    let buf = primary_repo
        .commit_create_buffer(
            &sig,
            &sig,
            &format!("NodalStudio isolated baseline: {label}"),
            &tree,
            &[&base_commit],
        )
        .map_err(|err| format!("git_commit_buffer_failed::{err}"))?;
    let odb = primary_repo
        .odb()
        .map_err(|err| format!("git_odb_failed::{err}"))?;
    odb.write(ObjectType::Commit, &buf)
        .map_err(|err| format!("git_odb_write_failed::{err}"))
}

fn ensure_dir_no_symlink(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.is_dir() => Ok(()),
        Ok(_) => {
            Err("worktree_path_invalid::Managed worktree root is not a regular directory.".into())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(path).map_err(|e| format!("worktree_dir_create_failed::{e}"))
        }
        Err(err) => Err(format!("worktree_dir_inspect_failed::{err}")),
    }
}

/// Reads the exact 40-character full Git HEAD commit OID natively via `git2`.
pub(crate) fn read_full_head_commit(root: &Path) -> Result<String, String> {
    let repo = Repository::open_ext(
        root,
        RepositoryOpenFlags::NO_SEARCH,
        &[] as &[&std::ffi::OsStr],
    )
    .map_err(|_| {
        "baseline_unavailable::Could not verify the active Git repository baseline.".to_owned()
    })?;
    let head = repo.head().and_then(|h| h.peel_to_commit()).map_err(|_| {
        "baseline_missing::Repository has no committed HEAD baseline to authorize against."
            .to_owned()
    })?;
    Ok(head.id().to_string())
}

/// Verifies the repository's live HEAD commit (exact 40-char OID). If `claimed` is supplied,
/// accepts either the exact 40-char HEAD OID or a hex prefix (>= 7 chars) that unambiguously
/// resolves in this repository to the exact same commit OID as HEAD, normalizing to the full
/// 40-char OID before locking.
pub(crate) fn verify_and_normalize_head_commit(
    root: &Path,
    claimed: Option<&str>,
) -> Result<String, String> {
    let repo = Repository::open_ext(
        root,
        RepositoryOpenFlags::NO_SEARCH,
        &[] as &[&std::ffi::OsStr],
    )
    .map_err(|_| {
        "baseline_unavailable::Could not verify the active Git repository baseline.".to_owned()
    })?;
    let verified_head = repo
        .head()
        .and_then(|h| h.peel_to_commit())
        .map_err(|_| {
            "baseline_missing::Repository has no committed HEAD baseline to authorize against."
                .to_owned()
        })?
        .id()
        .to_string();

    if let Some(raw) = claimed
        && !raw.trim().is_empty()
    {
        let trimmed = raw.trim();
        if trimmed == verified_head {
            return Ok(verified_head);
        }
        let valid_hex_prefix =
            (7..=40).contains(&trimmed.len()) && trimmed.bytes().all(|b| b.is_ascii_hexdigit());
        if valid_hex_prefix
            && let Ok(obj) = repo.revparse_single(trimmed)
            && let Ok(commit) = obj.peel_to_commit()
            && commit.id().to_string() == verified_head
        {
            return Ok(verified_head);
        }
        return Err(format!(
            "baseline_mismatch::Requested base commit '{trimmed}' does not match repository HEAD '{verified_head}'."
        ));
    }

    Ok(verified_head)
}

/// Materializes an isolated detached managed worktree checked out at a synthetic ODB commit
/// (`base_commit + entries`).
///
/// Crucially:
/// - Reuses `create_detached_worktree` (creating and immediately deleting an isolated random
///   temporary init branch so zero user refs are ever created or modified).
/// - Never mutates the primary worktree.
/// - Never prunes an existing registered worktree or deletes any pre-existing directory/symlink
///   at the target path: returns an error preserving existing registration and contents.
/// - Produces a clean worktree (`dirty_files == []`) so strict test-file checks pass even when
///   upstream tasks modified test files.
pub(crate) fn materialize_synthetic_baseline_worktree(
    primary_root: &Path,
    base_commit_spec: &str,
    entries: &[HandoffFileEntry],
    worktree_name: &str,
    label: &str,
) -> Result<MaterializedWorktree, String> {
    let primary_repo = Repository::open_ext(
        primary_root,
        RepositoryOpenFlags::NO_SEARCH,
        &[] as &[&std::ffi::OsStr],
    )
    .map_err(|err| format!("git_open_failed::{err}"))?;

    let base_commit_obj = resolve_commit(&primary_repo, base_commit_spec)?;
    let base_oid = base_commit_obj.id();
    let base_commit_oid = base_oid.to_string();
    let (target_oid, target_commit) = if entries.is_empty() {
        (base_oid, base_commit_obj)
    } else {
        let synthetic_oid =
            write_synthetic_baseline_commit(&primary_repo, &base_commit_oid, entries, label)?;
        let synthetic_commit = primary_repo
            .find_commit(synthetic_oid)
            .map_err(|err| format!("git_commit_lookup_failed::{err}"))?;
        (synthetic_oid, synthetic_commit)
    };

    let managed_root = managed_worktrees_root(primary_root)?;
    ensure_dir_no_symlink(&managed_root)?;

    let safe_name: String = worktree_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '-'
            }
        })
        .collect();
    if safe_name.is_empty() || safe_name.trim_matches('-').is_empty() {
        return Err("invalid_worktree_name::Managed worktree name is empty.".into());
    }
    let target_path = managed_root.join(&safe_name);

    // Data-safety guarantee: NEVER force-prune an existing registered worktree or remove an
    // existing directory/symlink. Preserve existing contents and registration and fail closed.
    if primary_repo.find_worktree(&safe_name).is_ok() {
        return Err(format!(
            "worktree_already_exists::Managed worktree '{safe_name}' already exists; preserving existing registration and contents."
        ));
    }
    match std::fs::symlink_metadata(&target_path) {
        Ok(_) => {
            return Err(format!(
                "worktree_path_exists::Target path for '{safe_name}' already exists or is a symlink; preserving existing contents."
            ));
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(format!("worktree_dir_inspect_failed::{err}")),
    }

    create_detached_worktree(&primary_repo, &safe_name, &target_path, &target_commit)?;

    let canonical_wt = canonicalize_or_normalize(&target_path);
    let wt_str = canonical_wt.to_string_lossy().into_owned();
    let fp = compute_workspace_fingerprint_sync(&wt_str);
    if fp.issue.is_some() || !fp.dirty_files.is_empty() {
        return Err(format!(
            "isolated_baseline_not_clean::Materialized worktree is not clean (dirty={:?}, issue={:?}).",
            fp.dirty_files, fp.issue
        ));
    }

    Ok(MaterializedWorktree {
        worktree_path: wt_str,
        worktree_name: safe_name,
        synthetic_commit_oid: target_oid.to_string(),
        base_commit: base_commit_oid,
        clean_fingerprint: fp.fingerprint,
    })
}

/// Computes both the incremental diff (vs. `synthetic_base_commit`) and the full diff
/// (vs. `original_base_commit`) for independent review inspection.
pub(crate) fn compute_full_and_incremental_diff(
    worktree_path: &Path,
    original_base_commit: &str,
    synthetic_base_commit: &str,
) -> Result<DualDiffReport, String> {
    let repo = Repository::open_ext(
        worktree_path,
        RepositoryOpenFlags::NO_SEARCH,
        &[] as &[&std::ffi::OsStr],
    )
    .map_err(|err| format!("git_open_failed::{err}"))?;

    let diff_vs = |spec: &str| -> Result<(String, Vec<String>, String), String> {
        let commit = resolve_commit(&repo, spec)?;
        let tree = commit
            .tree()
            .map_err(|err| format!("git_tree_failed::{err}"))?;
        let mut opts = DiffOptions::new();
        opts.include_untracked(true)
            .recurse_untracked_dirs(true)
            .show_untracked_content(true);
        let diff = repo
            .diff_tree_to_workdir_with_index(Some(&tree), Some(&mut opts))
            .map_err(|err| format!("git_diff_failed::{err}"))?;
        let mut paths = BTreeSet::new();
        for delta in diff.deltas() {
            if let Some(p) = delta
                .new_file()
                .path()
                .or_else(|| delta.old_file().path())
                .and_then(Path::to_str)
            {
                paths.insert(p.to_owned());
            }
        }
        let mut patch = String::new();
        let _ = diff.print(git2::DiffFormat::Patch, |_delta, _hunk, line| {
            if patch.len() < 64_000
                && let Ok(text) = std::str::from_utf8(line.content())
            {
                let origin = line.origin();
                if matches!(origin, '+' | '-' | ' ') {
                    patch.push(origin);
                }
                patch.push_str(text);
            }
            true
        });
        Ok((commit.id().to_string(), paths.into_iter().collect(), patch))
    };

    let (orig_oid, full_changed_paths, full_patch) = diff_vs(original_base_commit)?;
    let (synth_oid, incremental_changed_paths, incremental_patch) = diff_vs(synthetic_base_commit)?;

    Ok(DualDiffReport {
        original_base_commit: orig_oid,
        synthetic_base_commit: synth_oid,
        incremental_changed_paths,
        full_changed_paths,
        incremental_patch,
        full_patch,
    })
}

/// Re-verifies a stored milestone artifact against its canonical manifest digest and,
/// when the source worktree still exists on disk, re-computes its live workspace fingerprint
/// to detect any post-verification drift before claim, launch, integration, or acceptance.
pub(crate) fn verify_artifact_source_on_disk(
    artifact: &MilestoneArtifactRecord,
) -> Result<(), String> {
    if artifact.status != "valid" {
        return Err(format!(
            "artifact_invalidated::Artifact '{}' for task '{}' is '{}'.",
            artifact.id, artifact.task_key, artifact.status
        ));
    }
    let recomputed_digest = sha256_hex(artifact.manifest_json.as_bytes());
    if recomputed_digest != artifact.content_digest {
        return Err(format!(
            "artifact_digest_mismatch::Stored manifest for task '{}' does not match content digest.",
            artifact.task_key
        ));
    }
    let manifest: HandoffManifest = serde_json::from_str(&artifact.manifest_json)
        .map_err(|err| format!("manifest_corrupt::{err}"))?;
    for entry in &manifest.entries {
        validate_handoff_path(&entry.path)?;
        if let Some(ref expected_sha) = entry.content_sha256 {
            let content = entry.content.as_deref().ok_or_else(|| {
                format!(
                    "manifest_corrupt::Entry '{}' is missing content.",
                    entry.path
                )
            })?;
            if sha256_hex(content.as_bytes()) != *expected_sha {
                return Err(format!(
                    "artifact_entry_corrupt::Content digest mismatch for '{}'.",
                    entry.path
                ));
            }
        }
    }
    if let Some(ref wt_path) = artifact.source_worktree_path
        && !wt_path.trim().is_empty()
    {
        let meta = std::fs::symlink_metadata(wt_path).map_err(|_| {
            format!(
                "source_worktree_missing::Bound source worktree for task '{}' no longer exists on disk.",
                artifact.task_key
            )
        })?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!(
                "source_worktree_replaced::Bound source worktree for task '{}' is no longer a valid directory.",
                artifact.task_key
            ));
        }
        let live_fp = compute_workspace_fingerprint_sync(wt_path);
        if live_fp.issue.is_some()
            || live_fp.fingerprint == "unavailable"
            || live_fp.fingerprint != artifact.source_fingerprint
        {
            return Err(format!(
                "source_worktree_drifted::Source worktree for task '{}' changed on disk after verification.",
                artifact.task_key
            ));
        }
    } else if artifact.commit_oid.is_none() {
        return Err(format!(
            "source_worktree_missing::No-commit artifact for task '{}' has no verifiable source worktree path.",
            artifact.task_key
        ));
    }
    Ok(())
}

/// Cleans up a temporary isolated worktree created for handoff/integration.
#[cfg(test)]
pub(crate) fn remove_isolated_worktree(primary_root: &Path, worktree_name: &str) {
    if let Ok(repo) = Repository::open_ext(
        primary_root,
        RepositoryOpenFlags::NO_SEARCH,
        &[] as &[&std::ffi::OsStr],
    ) && let Ok(wt) = repo.find_worktree(worktree_name)
    {
        let mut prune = WorktreePruneOptions::new();
        prune.working_tree(true).valid(true).locked(true);
        let _ = wt.prune(Some(&mut prune));
    }
    if let Ok(managed_root) = managed_worktrees_root(primary_root) {
        let target = managed_root.join(worktree_name);
        if target.exists() {
            let _ = std::fs::remove_dir_all(&target);
        }
    }
}

/// Snapshots every ref in `primary_repo` (name -> target OID/symbolic) for zero-ref-mutation assertions.
#[cfg(test)]
pub(crate) fn snapshot_all_refs(repo: &Repository) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    if let Ok(refs) = repo.references() {
        for r in refs.flatten() {
            if let Ok(name) = r.name() {
                let target = r
                    .target()
                    .map(|oid| oid.to_string())
                    .or_else(|| r.symbolic_target().ok().flatten().map(ToOwned::to_owned))
                    .unwrap_or_default();
                map.insert(name.to_owned(), target);
            }
        }
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf};

    fn init_temp_git_repo(name: &str) -> (PathBuf, PathBuf, String) {
        let parent = std::env::temp_dir().join(format!("nodal-handoff-{name}-{}", Uuid::new_v4()));
        let root = parent.join("repo");
        fs::create_dir_all(&root).unwrap();
        let repo = Repository::init(&root).unwrap();
        fs::write(root.join(".gitignore"), "ignored_build/\n*.tmp\n").unwrap();
        fs::write(root.join("app.py"), "def base():\n    return 'ok'\n").unwrap();
        fs::write(root.join("shared.txt"), "line1\n").unwrap();
        let mut idx = repo.index().unwrap();
        for f in [".gitignore", "app.py", "shared.txt"] {
            idx.add_path(Path::new(f)).unwrap();
        }
        idx.write().unwrap();
        let tree = repo.find_tree(idx.write_tree().unwrap()).unwrap();
        let sig = Signature::now("Test", "test@nodalstudio.local").unwrap();
        let oid = repo
            .commit(Some("HEAD"), &sig, &sig, "Initial", &tree, &[])
            .unwrap();
        (parent, root, oid.to_string())
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn no_commit_handoff_with_test_files_synthetic_baseline_dedup_and_zero_ref_mutations() {
        let (parent, primary_root, base_commit) = init_temp_git_repo("success");
        let primary_repo = Repository::open(&primary_root).unwrap();
        let refs_before = snapshot_all_refs(&primary_repo);
        let fp_before = compute_workspace_fingerprint_sync(primary_root.to_str().unwrap());
        assert!(fp_before.dirty_files.is_empty());

        // Task A: isolated detached worktree on base_commit; adds export_mod.py + test_export.py WITHOUT committing.
        let wt_a = materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &[],
            "wt-task-a",
            "Task A",
        )
        .unwrap();
        fs::write(
            Path::new(&wt_a.worktree_path).join("export_mod.py"),
            "def export_val(x):\n    return f'EXP:{x}'\n",
        )
        .unwrap();
        fs::write(
            Path::new(&wt_a.worktree_path).join("test_export.py"),
            "import unittest\nimport export_mod\n\nclass T(unittest.TestCase):\n    def test_exp(self):\n        self.assertEqual(export_mod.export_val('a'), 'EXP:a')\n",
        )
        .unwrap();
        // Default-deny: omitting allowed_untracked rejects undeclared untracked files!
        assert!(
            capture_task_handoff(Path::new(&wt_a.worktree_path), &base_commit, false, None)
                .unwrap_err()
                .contains("unauthorized_untracked_file::")
        );
        let allow_a = BTreeSet::from(["export_mod.py".to_owned(), "test_export.py".to_owned()]);
        let cap_a = capture_task_handoff(
            Path::new(&wt_a.worktree_path),
            &base_commit,
            false,
            Some(&allow_a),
        )
        .unwrap();
        assert!(cap_a.commit_oid.is_none());
        assert_eq!(cap_a.manifest.entries.len(), 2);

        // Task B: inherits A via synthetic baseline commit (even though A added test_export.py!).
        // Materialized worktree for B must have clean HEAD & dirty_files == []!
        let wt_b = materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &cap_a.manifest.entries,
            "wt-task-b",
            "Task B on A",
        )
        .unwrap();
        assert!(
            Path::new(&wt_b.worktree_path)
                .join("test_export.py")
                .exists()
        );
        let b_clean = compute_workspace_fingerprint_sync(&wt_b.worktree_path);
        assert!(b_clean.dirty_files.is_empty());

        // B adds ui_export.py and edits export_mod.py on top of A.
        fs::write(
            Path::new(&wt_b.worktree_path).join("export_mod.py"),
            "def export_val(x):\n    return f'EXP_V2:{x}'\n",
        )
        .unwrap();
        fs::write(
            Path::new(&wt_b.worktree_path).join("ui_export.py"),
            "import export_mod\n\ndef render(x):\n    return f'[{export_mod.export_val(x)}]'\n",
        )
        .unwrap();
        let allow_b = BTreeSet::from(["ui_export.py".to_owned()]);
        let cap_b = capture_task_handoff(
            Path::new(&wt_b.worktree_path),
            &wt_b.synthetic_commit_oid,
            false,
            Some(&allow_b),
        )
        .unwrap();

        // Dual diff inspection: incremental sees B's 2 files, full sees A+B's 3 files.
        let dual = compute_full_and_incremental_diff(
            Path::new(&wt_b.worktree_path),
            &base_commit,
            &wt_b.synthetic_commit_oid,
        )
        .unwrap();
        assert_eq!(
            dual.incremental_changed_paths,
            vec!["export_mod.py".to_owned(), "ui_export.py".to_owned()]
        );
        assert_eq!(
            dual.full_changed_paths,
            vec![
                "export_mod.py".to_owned(),
                "test_export.py".to_owned(),
                "ui_export.py".to_owned()
            ]
        );

        // Task C: parallel independent branch adds docs.md.
        let wt_c = materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &[],
            "wt-task-c",
            "Task C",
        )
        .unwrap();
        fs::write(Path::new(&wt_c.worktree_path).join("docs.md"), "# Export\n").unwrap();
        let allow_c = BTreeSet::from(["docs.md".to_owned()]);
        let cap_c = capture_task_handoff(
            Path::new(&wt_c.worktree_path),
            &base_commit,
            false,
            Some(&allow_c),
        )
        .unwrap();

        // Merge A -> B + C with duplicate A entry to prove deduplication applies A only once.
        let bundle_a = HandoffBundle {
            artifact_id: "art-a".into(),
            task_key: "A".into(),
            manifest: cap_a.manifest.clone(),
            dedup_sources: vec![],
        };
        let bundle_b = HandoffBundle {
            artifact_id: "art-b".into(),
            task_key: "B".into(),
            manifest: cap_b.manifest.clone(),
            dedup_sources: vec!["A".into()],
        };
        let bundle_c = HandoffBundle {
            artifact_id: "art-c".into(),
            task_key: "C".into(),
            manifest: cap_c.manifest.clone(),
            dedup_sources: vec![],
        };
        let merged = merge_handoff_bundles(
            &primary_repo,
            &base_commit,
            &[bundle_a.clone(), bundle_a, bundle_b, bundle_c],
        )
        .unwrap();
        let HandoffMergeOutcome::Merged {
            entries,
            dedup_order,
            ..
        } = merged
        else {
            panic!("expected conflict-free merged candidate");
        };
        assert_eq!(dedup_order, vec!["A", "B", "C"]);

        let integ = materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &entries,
            "wt-integ",
            "Integration",
        )
        .unwrap();
        let integ_dir = Path::new(&integ.worktree_path);
        assert!(integ_dir.join("export_mod.py").exists());
        assert!(integ_dir.join("test_export.py").exists());
        assert!(integ_dir.join("ui_export.py").exists());
        assert!(integ_dir.join("docs.md").exists());
        assert!(
            fs::read_to_string(integ_dir.join("export_mod.py"))
                .unwrap()
                .contains("EXP_V2")
        );

        // Verify ZERO user refs were created/modified and primary worktree is 100% untouched!
        let refs_after = snapshot_all_refs(&primary_repo);
        assert_eq!(refs_before, refs_after);
        let fp_after = compute_workspace_fingerprint_sync(primary_root.to_str().unwrap());
        assert_eq!(fp_before.head_commit, fp_after.head_commit);
        assert_eq!(fp_before.fingerprint, fp_after.fingerprint);
        assert!(fp_after.dirty_files.is_empty());

        for name in ["wt-task-a", "wt-task-b", "wt-task-c", "wt-integ"] {
            remove_isolated_worktree(&primary_root, name);
        }
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn rejects_sensitive_ignored_untracked_symlink_path_traversal_and_conflicts() {
        let (parent, primary_root, base_commit) = init_temp_git_repo("reject");
        let primary_repo = Repository::open(&primary_root).unwrap();

        // Path traversal & .git rejection
        assert!(
            validate_handoff_path("../escape.txt")
                .unwrap_err()
                .contains("path_traversal::")
        );
        assert!(
            validate_handoff_path(".git/config")
                .unwrap_err()
                .contains("forbidden_git_path::")
        );
        assert!(
            validate_handoff_path(".env")
                .unwrap_err()
                .contains("sensitive_file_rejected::")
        );
        assert!(
            validate_handoff_path("certs/private.pem")
                .unwrap_err()
                .contains("sensitive_file_rejected::")
        );
        assert!(validate_handoff_path(".env.example").is_ok());

        let wt = materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &[],
            "wt-sec",
            "Security checks",
        )
        .unwrap();
        let wt_path = Path::new(&wt.worktree_path);

        // Sensitive file in worktree rejected
        fs::write(wt_path.join(".env"), "API_KEY=secret\n").unwrap();
        assert!(
            capture_task_handoff(wt_path, &base_commit, false, None)
                .unwrap_err()
                .contains("sensitive_file_rejected::")
        );
        fs::remove_file(wt_path.join(".env")).unwrap();

        // Ignored file is excluded (never leaked into handoff manifest)
        fs::write(wt_path.join("scratch.tmp"), "ignore me\n").unwrap();
        let cap_ignored = capture_task_handoff(wt_path, &base_commit, false, None).unwrap();
        assert!(cap_ignored.manifest.entries.is_empty());
        fs::remove_file(wt_path.join("scratch.tmp")).unwrap();

        // Unauthorized untracked file rejected both when allowlist is None (default-deny) and when not in allowlist
        fs::write(wt_path.join("unexpected.txt"), "hi\n").unwrap();
        assert!(
            capture_task_handoff(wt_path, &base_commit, false, None)
                .unwrap_err()
                .contains("unauthorized_untracked_file::")
        );
        let allowed = BTreeSet::from(["allowed.txt".to_owned()]);
        assert!(
            capture_task_handoff(wt_path, &base_commit, false, Some(&allowed))
                .unwrap_err()
                .contains("unauthorized_untracked_file::")
        );
        fs::remove_file(wt_path.join("unexpected.txt")).unwrap();

        // Binary file rejected even if explicitly listed in allowlist
        fs::write(wt_path.join("bin.dat"), b"\x00\x01\x02\x03").unwrap();
        let allow_bin = BTreeSet::from(["bin.dat".to_owned()]);
        assert!(
            capture_task_handoff(wt_path, &base_commit, false, Some(&allow_bin))
                .unwrap_err()
                .contains("unsupported_binary_handoff::")
        );
        fs::remove_file(wt_path.join("bin.dat")).unwrap();

        // Symlink rejected even if explicitly listed in allowlist
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(primary_root.join("app.py"), wt_path.join("link.py"))
                .unwrap();
            let allow_link = BTreeSet::from(["link.py".to_owned()]);
            assert!(
                capture_task_handoff(wt_path, &base_commit, false, Some(&allow_link))
                    .unwrap_err()
                    .contains("symlink_rejected::")
            );
            fs::remove_file(wt_path.join("link.py")).unwrap();
        }

        // Independent branches B & C editing shared.txt incompatibly -> Conflict (no auto-overwrite!)
        let wt_b = materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &[],
            "wt-conf-b",
            "Conflict B",
        )
        .unwrap();
        fs::write(
            Path::new(&wt_b.worktree_path).join("shared.txt"),
            "branch B\n",
        )
        .unwrap();
        let cap_b = capture_task_handoff(Path::new(&wt_b.worktree_path), &base_commit, false, None)
            .unwrap();

        let wt_c = materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &[],
            "wt-conf-c",
            "Conflict C",
        )
        .unwrap();
        fs::write(
            Path::new(&wt_c.worktree_path).join("shared.txt"),
            "branch C\n",
        )
        .unwrap();
        let cap_c = capture_task_handoff(Path::new(&wt_c.worktree_path), &base_commit, false, None)
            .unwrap();

        let outcome = merge_handoff_bundles(
            &primary_repo,
            &base_commit,
            &[
                HandoffBundle {
                    artifact_id: "b".into(),
                    task_key: "B".into(),
                    manifest: cap_b.manifest,
                    dedup_sources: vec![],
                },
                HandoffBundle {
                    artifact_id: "c".into(),
                    task_key: "C".into(),
                    manifest: cap_c.manifest,
                    dedup_sources: vec![],
                },
            ],
        )
        .unwrap();
        match outcome {
            HandoffMergeOutcome::Conflict { conflict_paths, .. } => {
                assert_eq!(conflict_paths, vec!["shared.txt".to_owned()]);
            }
            HandoffMergeOutcome::Merged { .. } => panic!("expected conflict on shared.txt"),
        }

        for name in ["wt-sec", "wt-conf-b", "wt-conf-c"] {
            remove_isolated_worktree(&primary_root, name);
        }
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn materialize_preserves_existing_dir_symlink_and_registered_worktree_and_normalizes_head() {
        let (parent, primary_root, base_commit) = init_temp_git_repo("preserve");
        let primary_repo = Repository::open(&primary_root).unwrap();
        let managed_root = managed_worktrees_root(&primary_root).unwrap();
        fs::create_dir_all(&managed_root).unwrap();

        // 1. Pre-existing directory with user files MUST be preserved and return error.
        let existing_dir = managed_root.join("wt-existing-dir");
        fs::create_dir_all(&existing_dir).unwrap();
        let sentinel_file = existing_dir.join("important.txt");
        fs::write(&sentinel_file, "DO NOT DELETE\n").unwrap();
        let dir_err = materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &[],
            "wt-existing-dir",
            "Should fail",
        )
        .unwrap_err();
        assert!(dir_err.contains("worktree_path_exists::"), "err={dir_err}");
        assert_eq!(
            fs::read_to_string(&sentinel_file).unwrap(),
            "DO NOT DELETE\n"
        );
        assert!(primary_repo.find_worktree("wt-existing-dir").is_err());

        // 2. Pre-existing symlink MUST be preserved and return error.
        #[cfg(unix)]
        {
            let real_target = parent.join("external-keep");
            fs::create_dir_all(&real_target).unwrap();
            let keep_file = real_target.join("keep.txt");
            fs::write(&keep_file, "SYMLINK TARGET SAFE\n").unwrap();
            let link_path = managed_root.join("wt-existing-link");
            std::os::unix::fs::symlink(&real_target, &link_path).unwrap();
            let link_err = materialize_synthetic_baseline_worktree(
                &primary_root,
                &base_commit,
                &[],
                "wt-existing-link",
                "Should fail on symlink",
            )
            .unwrap_err();
            assert!(
                link_err.contains("worktree_path_exists::"),
                "err={link_err}"
            );
            assert!(
                fs::symlink_metadata(&link_path)
                    .unwrap()
                    .file_type()
                    .is_symlink()
            );
            assert_eq!(
                fs::read_to_string(&keep_file).unwrap(),
                "SYMLINK TARGET SAFE\n"
            );
        }

        // 3. Existing registered worktree with same name MUST keep its registration AND contents.
        let first_wt = materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &[],
            "wt-registered",
            "Original worktree",
        )
        .unwrap();
        let kept_work = Path::new(&first_wt.worktree_path).join("uncommitted-user-work.txt");
        fs::write(&kept_work, "PRECIOUS WORK\n").unwrap();
        let dup_err = materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &[],
            "wt-registered",
            "Duplicate attempt",
        )
        .unwrap_err();
        assert!(
            dup_err.contains("worktree_already_exists::"),
            "err={dup_err}"
        );
        let registered = primary_repo.find_worktree("wt-registered").unwrap();
        assert!(registered.validate().is_ok());
        assert_eq!(fs::read_to_string(&kept_work).unwrap(), "PRECIOUS WORK\n");

        remove_isolated_worktree(&primary_root, "wt-registered");
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn full_head_verification_and_short_prefix_normalization() {
        let (parent, primary_root, base_commit) = init_temp_git_repo("head-norm");
        assert_eq!(base_commit.len(), 40);
        assert_eq!(read_full_head_commit(&primary_root).unwrap(), base_commit);
        assert_eq!(
            verify_and_normalize_head_commit(&primary_root, Some(&base_commit)).unwrap(),
            base_commit
        );
        assert_eq!(
            verify_and_normalize_head_commit(&primary_root, Some(&base_commit[..7])).unwrap(),
            base_commit
        );
        assert!(
            verify_and_normalize_head_commit(
                &primary_root,
                Some("0000000000000000000000000000000000000000")
            )
            .unwrap_err()
            .contains("baseline_mismatch::")
        );
        assert!(
            verify_and_normalize_head_commit(&primary_root, Some("0000000"))
                .unwrap_err()
                .contains("baseline_mismatch::")
        );
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn empty_entries_reuses_exact_head_and_missing_no_commit_source_fails_closed() {
        let (parent, primary_root, base_commit) = init_temp_git_repo("empty-base");
        let wt = materialize_synthetic_baseline_worktree(
            &primary_root,
            &base_commit,
            &[],
            "wt-empty-base",
            "Empty base",
        )
        .unwrap();
        assert_eq!(wt.synthetic_commit_oid, base_commit);
        assert_eq!(
            read_full_head_commit(Path::new(&wt.worktree_path)).unwrap(),
            base_commit
        );

        fs::write(Path::new(&wt.worktree_path).join("note.txt"), "hello\n").unwrap();
        let allow = BTreeSet::from(["note.txt".to_owned()]);
        let cap = capture_task_handoff(
            Path::new(&wt.worktree_path),
            &base_commit,
            false,
            Some(&allow),
        )
        .unwrap();
        assert!(cap.commit_oid.is_none());

        let record = MilestoneArtifactRecord {
            id: "msa-test".into(),
            repo_key: "repo".into(),
            milestone_id: "ms-1".into(),
            task_key: "A".into(),
            task_id: "lead-1".into(),
            task_revision: 1,
            plan_id: None,
            plan_version: None,
            base_commit: cap.base_commit,
            commit_oid: None,
            source_fingerprint: cap.source_fingerprint,
            source_worktree_path: Some(wt.worktree_path.clone()),
            content_digest: cap.content_digest,
            manifest_json: cap.manifest_json,
            patch_text: cap.patch_text,
            dedup_sources_json: "[]".into(),
            status: "valid".into(),
            created_at: String::new(),
            invalidated_at: None,
        };
        assert!(verify_artifact_source_on_disk(&record).is_ok());

        // Deleting the bound no_commit source worktree directory MUST fail closed!
        remove_isolated_worktree(&primary_root, "wt-empty-base");
        assert!(
            verify_artifact_source_on_disk(&record)
                .unwrap_err()
                .contains("source_worktree_missing::")
        );

        // No-commit artifact without source_worktree_path MUST ALSO fail closed!
        let mut unbound = record;
        unbound.source_worktree_path = None;
        assert!(
            verify_artifact_source_on_disk(&unbound)
                .unwrap_err()
                .contains("source_worktree_missing::")
        );

        let _ = fs::remove_dir_all(&parent);
    }
}
