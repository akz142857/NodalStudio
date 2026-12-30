//! Git2 worktree overlay and Tier 0 live workspace builder.
//!
//! Reads dirty/untracked files exclusively through `cap_std::fs::Dir` with
//! `FollowSymlinks::No` and strict byte/count caps. Overlay state lives strictly
//! in memory and never mutates the shared base `SQLite` snapshot.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque},
    ffi::OsStr,
    io::Read as _,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{Duration, Instant, UNIX_EPOCH},
};

use git2::{Delta, DiffOptions, RepositoryOpenFlags};
use ignore::WalkBuilder;
use regex::Regex;
use schema_model::DatabaseSnapshot;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::code_view::{
    files::{Repository, RootIdentity, open_nested_directory, open_regular_file_nofollow},
    table_links::{
        CodeRefSourceKind, DetailedCodeTableLink, DetailedTableLookup, classify_language_label,
        is_safe_mcp_relative_path,
    },
};

use super::{
    CodeGraphProjectTarget, EdgeKind, GraphEdgeRecord, GraphSymbolRecord, TableLineageRecord,
    canonical_table_key_from_json, compute_repo_key, compute_source_key, sanitize_short_name,
    scip::MAX_NAME_CHARS,
};

pub(crate) const MAX_OVERLAY_FILES: usize = 200;
pub(crate) const MAX_OVERLAY_FILE_BYTES: u64 = 64 * 1024;
pub(crate) const MAX_OVERLAY_CACHE_ENTRIES: usize = 16;
pub(crate) const OVERLAY_CACHE_TTL: Duration = Duration::from_mins(1);
pub(crate) const MAX_TIER0_BASE_FILES: usize = 600;
const MAX_CENSUS_WALK_ENTRIES: usize = 50_000;
const MAX_TIER0_EDGES_PER_FILE: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DirtyFileKind {
    Modified,
    Deleted,
}

#[derive(Clone, Debug)]
pub(crate) struct RepoIdentityInfo {
    pub repo_key: String,
    pub head_commit_sha: Option<String>,
    pub is_git_repo: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct DirtyWorktreeScan {
    pub files: BTreeMap<String, DirtyFileKind>,
    pub total_dirty_files: usize,
    pub truncated: bool,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct WorktreeOverlay {
    pub suppressed_paths: HashSet<String>,
    pub dirty_paths: BTreeSet<String>,
    pub symbols: Vec<GraphSymbolRecord>,
    pub edges: Vec<GraphEdgeRecord>,
    pub table_lineage: Vec<TableLineageRecord>,
    pub dirty_file_count: usize,
    pub truncated: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct BuiltTier0Base {
    pub repo_key: String,
    pub head_commit_sha: Option<String>,
    pub workspace_fingerprint: Option<String>,
    pub indexed_paths: BTreeSet<String>,
    pub symbols: Vec<GraphSymbolRecord>,
    pub edges: Vec<GraphEdgeRecord>,
    pub table_lineage: Vec<TableLineageRecord>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct WorkspaceCensusScan {
    pub languages: BTreeMap<String, usize>,
    pub scannable_files: usize,
    pub skipped_files: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct OverlayCacheKey {
    pub repo_key: String,
    pub root_identity: RootIdentity,
    pub canonical_root_sha256: [u8; 32],
    pub head_commit_sha: Option<String>,
    pub worktree_fingerprint: String,
    pub base_snapshot_id: Option<String>,
    pub source_id: Option<Uuid>,
    pub db_snapshot_id: Option<Uuid>,
}

struct CachedOverlayEntry {
    cached_at: Instant,
    overlay: WorktreeOverlay,
}

pub(crate) struct OverlayLruCache {
    order: VecDeque<OverlayCacheKey>,
    entries: HashMap<OverlayCacheKey, CachedOverlayEntry>,
}

impl OverlayLruCache {
    pub(crate) fn new() -> Self {
        Self {
            order: VecDeque::new(),
            entries: HashMap::new(),
        }
    }

    fn prune_expired(&mut self, now: Instant) {
        self.entries
            .retain(|_, entry| now.saturating_duration_since(entry.cached_at) < OVERLAY_CACHE_TTL);
        self.order.retain(|key| self.entries.contains_key(key));
    }

    pub(crate) fn get(&mut self, key: &OverlayCacheKey, now: Instant) -> Option<WorktreeOverlay> {
        self.prune_expired(now);
        let overlay = self.entries.get(key)?.overlay.clone();
        if let Some(pos) = self.order.iter().position(|existing| existing == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.clone());
        Some(overlay)
    }

    pub(crate) fn insert(&mut self, key: OverlayCacheKey, overlay: WorktreeOverlay, now: Instant) {
        self.prune_expired(now);
        if let Some(pos) = self.order.iter().position(|existing| existing == &key) {
            self.order.remove(pos);
        } else {
            while self.entries.len() >= MAX_OVERLAY_CACHE_ENTRIES {
                let Some(oldest) = self.order.pop_front() else {
                    break;
                };
                self.entries.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.entries.insert(
            key,
            CachedOverlayEntry {
                cached_at: now,
                overlay,
            },
        );
    }

    pub(crate) fn clear(&mut self) {
        self.order.clear();
        self.entries.clear();
    }

    pub(crate) fn remove_repo(&mut self, repo_key: &str) {
        self.entries.retain(|key, _| key.repo_key != repo_key);
        self.order.retain(|key| key.repo_key != repo_key);
    }
}

pub(crate) fn open_git_checked(
    directory: &Repository,
    canonical_root: &Path,
) -> Option<git2::Repository> {
    let marker = directory.dir.symlink_metadata(".git").ok()?;
    if !marker.is_dir() && !marker.is_file() {
        return None;
    }
    let repo = git2::Repository::open_ext(
        canonical_root,
        RepositoryOpenFlags::NO_SEARCH,
        &[] as &[&OsStr],
    )
    .ok()?;
    let expected = canonical_root.canonicalize().ok()?;
    if repo
        .workdir()
        .and_then(|workdir| workdir.canonicalize().ok())
        .as_ref()
        != Some(&expected)
    {
        return None;
    }
    Some(repo)
}

pub(crate) fn resolve_repo_identity(
    target: &CodeGraphProjectTarget,
) -> Result<(Repository, Option<git2::Repository>, RepoIdentityInfo), String> {
    let (directory, verified_identity) =
        Repository::open_directory(&target.canonical_root, Some(&target.root_identity))?;
    let git_repo = open_git_checked(&directory, &target.canonical_root);
    let repo_key = if let Some(ref repo) = git_repo
        && let Ok(commondir) = repo.commondir().canonicalize()
    {
        // Parallel worktrees share one commondir, therefore one base SQLite snapshot.
        compute_repo_key(commondir.as_os_str().as_encoded_bytes())
    } else {
        let mut seed = Vec::new();
        seed.extend_from_slice(b"nongit:");
        seed.extend_from_slice(format!("{verified_identity:?}:").as_bytes());
        seed.extend_from_slice(target.canonical_root.as_os_str().as_encoded_bytes());
        compute_repo_key(&seed)
    };
    let head_commit_sha = git_repo
        .as_ref()
        .and_then(|repo| repo.head().ok())
        .and_then(|head| head.peel_to_commit().ok())
        .map(|commit| commit.id().to_string());
    let info = RepoIdentityInfo {
        repo_key,
        head_commit_sha,
        is_git_repo: git_repo.is_some(),
    };
    Ok((directory, git_repo, info))
}

pub(crate) fn commits_behind_head(
    git_repo: Option<&git2::Repository>,
    base_commit: Option<&str>,
    head_commit: Option<&str>,
) -> Option<u32> {
    let (Some(repo), Some(base_sha), Some(head_sha)) = (git_repo, base_commit, head_commit) else {
        return None;
    };
    if base_sha == head_sha {
        return Some(0);
    }
    let base_oid = git2::Oid::from_str(base_sha).ok()?;
    let head_oid = git2::Oid::from_str(head_sha).ok()?;
    let (ahead, _behind) = repo.graph_ahead_behind(head_oid, base_oid).ok()?;
    u32::try_from(ahead).ok()
}

pub(crate) fn collect_dirty_files(repo: &git2::Repository) -> DirtyWorktreeScan {
    let mut merged: BTreeMap<String, DirtyFileKind> = BTreeMap::new();

    // 1. HEAD tree -> index (staged changes)
    let mut index_opts = DiffOptions::new();
    index_opts.ignore_submodules(true).skip_binary_check(true);
    let mut partial = false;
    let head_tree = match repo.head().and_then(|head| head.peel_to_tree()) {
        Ok(tree) => Some(tree),
        Err(err) => {
            partial = err.code() != git2::ErrorCode::UnbornBranch;
            None
        }
    };
    if let Ok(diff) = repo.diff_tree_to_index(head_tree.as_ref(), None, Some(&mut index_opts)) {
        partial |= record_diff_deltas(&diff, &mut merged);
    } else {
        partial = true;
    }

    // 2. index -> workdir (unstaged + untracked changes)
    let mut workdir_opts = DiffOptions::new();
    workdir_opts
        .ignore_submodules(true)
        .skip_binary_check(true)
        .include_untracked(true)
        .recurse_untracked_dirs(true);
    if let Ok(diff) = repo.diff_index_to_workdir(None, Some(&mut workdir_opts)) {
        partial |= record_diff_deltas(&diff, &mut merged);
    } else {
        partial = true;
    }

    let total_dirty_files = merged.len();
    let truncated = partial || total_dirty_files > MAX_OVERLAY_FILES;
    let files = merged.into_iter().take(MAX_OVERLAY_FILES).collect();

    DirtyWorktreeScan {
        files,
        total_dirty_files,
        truncated,
    }
}

// Return whether any changed path could not be represented in the overlay.
fn record_diff_deltas(diff: &git2::Diff<'_>, out: &mut BTreeMap<String, DirtyFileKind>) -> bool {
    let mut partial = false;
    for delta in diff.deltas() {
        let mut record = |path: Option<&Path>, kind| {
            if let Some(path) = path.and_then(normalize_rel_path)
                && is_safe_mcp_relative_path(&path)
            {
                out.insert(path, kind);
            } else {
                partial = true;
            }
        };
        match delta.status() {
            Delta::Deleted => record(delta.old_file().path(), DirtyFileKind::Deleted),
            Delta::Renamed => {
                record(delta.old_file().path(), DirtyFileKind::Deleted);
                record(delta.new_file().path(), DirtyFileKind::Modified);
            }
            Delta::Added
            | Delta::Modified
            | Delta::Copied
            | Delta::Typechange
            | Delta::Untracked
            | Delta::Conflicted => record(
                delta.new_file().path().or_else(|| delta.old_file().path()),
                DirtyFileKind::Modified,
            ),
            Delta::Unreadable => partial = true,
            Delta::Unmodified | Delta::Ignored => {}
        }
    }
    partial
}

fn normalize_rel_path(path: &Path) -> Option<String> {
    let raw = path.to_str()?;
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.strip_prefix("./").unwrap_or(&normalized);
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

pub(crate) fn compute_worktree_fingerprint(
    directory: &Repository,
    dirty: &DirtyWorktreeScan,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"overlay-v1\0");
    hasher.update([u8::from(dirty.truncated)]);
    hasher.update((dirty.total_dirty_files as u64).to_le_bytes());
    let mut dir_cache: HashMap<PathBuf, Option<cap_std::fs::Dir>> = HashMap::new();

    for (rel_path, kind) in &dirty.files {
        hasher.update(rel_path.as_bytes());
        hasher.update(b"\0");
        match kind {
            DirtyFileKind::Deleted => hasher.update([b'D']),
            DirtyFileKind::Modified => {
                hasher.update([b'M']);
                let path = Path::new(rel_path);
                let Some(file_name) = path.file_name() else {
                    hasher.update([0u8]);
                    continue;
                };
                let parent = path.parent().unwrap_or_else(|| Path::new(""));
                let meta = if parent.as_os_str().is_empty() {
                    directory.dir.symlink_metadata(file_name).ok()
                } else {
                    let parent_dir = dir_cache
                        .entry(parent.to_path_buf())
                        .or_insert_with(|| open_nested_directory(&directory.dir, parent).ok())
                        .as_ref();
                    parent_dir.and_then(|d| d.symlink_metadata(file_name).ok())
                };
                if let Some(meta) = meta
                    && meta.is_file()
                {
                    let (secs, nanos) = meta
                        .modified()
                        .ok()
                        .and_then(|ts| ts.into_std().duration_since(UNIX_EPOCH).ok())
                        .map_or((0, 0), |dur| (dur.as_secs(), dur.subsec_nanos()));
                    hasher.update([1u8]);
                    hasher.update(meta.len().to_le_bytes());
                    hasher.update(secs.to_le_bytes());
                    hasher.update(nanos.to_le_bytes());
                } else {
                    hasher.update([0u8]);
                }
            }
        }
    }
    hex::encode(hasher.finalize())
}

pub(crate) fn compute_nongit_workspace_fingerprint(
    directory: &Repository,
    canonical_root: &Path,
) -> String {
    let candidates = collect_workspace_code_files(canonical_root, MAX_TIER0_BASE_FILES);
    let mut hasher = Sha256::new();
    hasher.update(b"nongit-tier0-v1\0");
    hasher.update((candidates.len() as u64).to_le_bytes());
    let mut dir_cache: HashMap<PathBuf, Option<cap_std::fs::Dir>> = HashMap::new();

    for rel_path in &candidates {
        hasher.update(rel_path.as_bytes());
        hasher.update(b"\0");
        let path = Path::new(rel_path);
        let Some(file_name) = path.file_name() else {
            hasher.update([0u8]);
            continue;
        };
        let parent = path.parent().unwrap_or_else(|| Path::new(""));
        let meta = if parent.as_os_str().is_empty() {
            directory.dir.symlink_metadata(file_name).ok()
        } else {
            let parent_dir = dir_cache
                .entry(parent.to_path_buf())
                .or_insert_with(|| open_nested_directory(&directory.dir, parent).ok())
                .as_ref();
            parent_dir.and_then(|d| d.symlink_metadata(file_name).ok())
        };
        if let Some(meta) = meta
            && meta.is_file()
        {
            let (secs, nanos) = meta
                .modified()
                .ok()
                .and_then(|ts| ts.into_std().duration_since(UNIX_EPOCH).ok())
                .map_or((0, 0), |dur| (dur.as_secs(), dur.subsec_nanos()));
            hasher.update([1u8]);
            hasher.update(meta.len().to_le_bytes());
            hasher.update(secs.to_le_bytes());
            hasher.update(nanos.to_le_bytes());
        } else {
            hasher.update([0u8]);
        }
    }
    hex::encode(hasher.finalize())
}

pub(crate) fn safe_read_workspace_file(
    root: &cap_std::fs::Dir,
    rel_path: &str,
    max_bytes: u64,
) -> Option<String> {
    if !is_safe_mcp_relative_path(rel_path) {
        return None;
    }
    let path = Path::new(rel_path);
    let file_name = path.file_name()?;
    let parent = path.parent().unwrap_or_else(|| Path::new(""));
    let parent_dir = if parent.as_os_str().is_empty() {
        root.try_clone().ok()?
    } else {
        open_nested_directory(root, parent).ok()?
    };
    let (file, _) =
        open_regular_file_nofollow(&parent_dir, Path::new(file_name), max_bytes).ok()?;
    let mut buf = Vec::new();
    file.take(max_bytes + 1).read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > max_bytes || buf.contains(&0) {
        return None;
    }
    String::from_utf8(buf).ok()
}

pub(crate) fn build_worktree_overlay(
    directory: &Repository,
    dirty: &DirtyWorktreeScan,
    base_symbols: &[GraphSymbolRecord],
    snapshot: Option<&DatabaseSnapshot>,
    source_id: Option<Uuid>,
) -> WorktreeOverlay {
    let mut partial = dirty.truncated;
    let mut suppressed_paths = HashSet::new();
    let mut dirty_paths = BTreeSet::new();
    let mut file_contents: Vec<(String, String)> = Vec::new();

    for (rel_path, kind) in &dirty.files {
        if !is_safe_mcp_relative_path(rel_path) {
            partial = true;
            continue;
        }
        match kind {
            // Deleted paths suppress base records but cannot seed live impact traversal.
            DirtyFileKind::Deleted => {
                partial = true;
                suppressed_paths.insert(rel_path.clone());
            }
            DirtyFileKind::Modified => {
                // Every modified path is part of the diff, even when it cannot be re-read.
                dirty_paths.insert(rel_path.clone());
                // Only replace base records once the live content was read and re-extracted;
                // an unreadable (e.g. oversized) file keeps its last indexed records instead
                // of silently vanishing from callers, lineage and blast radius.
                if let Some(content) =
                    safe_read_workspace_file(&directory.dir, rel_path, MAX_OVERLAY_FILE_BYTES)
                {
                    suppressed_paths.insert(rel_path.clone());
                    file_contents.push((rel_path.clone(), content));
                } else {
                    partial = true;
                }
            }
        }
    }

    let mut overlay_symbols = Vec::new();
    let mut symbols_by_file: HashMap<String, Vec<GraphSymbolRecord>> = HashMap::new();
    for (rel_path, content) in &file_contents {
        let extracted = extract_tier0_file_symbols(rel_path, content);
        symbols_by_file.insert(rel_path.clone(), extracted.clone());
        overlay_symbols.extend(extracted);
    }

    // Build combined name lookup (non-suppressed base symbols + live overlay symbols) so
    // dirty callers can resolve callees defined in unmodified base files too.
    let mut name_to_ids: HashMap<String, Vec<String>> = HashMap::new();
    for sym in base_symbols {
        if !suppressed_paths.contains(&sym.rel_path) {
            name_to_ids
                .entry(sym.name.clone())
                .or_default()
                .push(sym.symbol_id.clone());
        }
    }
    for sym in &overlay_symbols {
        name_to_ids
            .entry(sym.name.clone())
            .or_default()
            .push(sym.symbol_id.clone());
    }

    let mut overlay_edges = Vec::new();
    for (rel_path, content) in &file_contents {
        let file_syms = symbols_by_file.get(rel_path).map_or(&[][..], Vec::as_slice);
        overlay_edges.extend(extract_tier0_file_edges(
            rel_path,
            content,
            file_syms,
            &name_to_ids,
        ));
    }

    let mut table_lineage = Vec::new();
    if let (Some(snap), Some(src_id)) = (snapshot, source_id) {
        let lookup = DetailedTableLookup::from_snapshot(snap);
        if !lookup.is_empty() {
            let source_key = compute_source_key(src_id);
            for (rel_path, content) in &file_contents {
                let links = lookup.scan_file(rel_path, content);
                let file_syms = symbols_by_file.get(rel_path).map_or(&[][..], Vec::as_slice);
                table_lineage.extend(convert_detailed_links_to_lineage(
                    &source_key,
                    &links,
                    file_syms,
                ));
            }
        }
    }

    WorktreeOverlay {
        suppressed_paths,
        dirty_paths,
        symbols: overlay_symbols,
        edges: overlay_edges,
        table_lineage,
        dirty_file_count: dirty.total_dirty_files,
        truncated: partial,
    }
}

/// Both tiers share a Git base across checkouts. Pin reads to the recorded commit,
/// even if HEAD has advanced since import. Only non-Git bases read working files.
pub(super) fn load_base_code_files(
    directory: &Repository,
    canonical_root: &Path,
    git_repo: Option<&git2::Repository>,
    commit_sha: Option<&str>,
    indexed_paths: Option<&BTreeSet<String>>,
) -> Result<Vec<(String, String)>, String> {
    if let Some(sha) = commit_sha {
        let repo = git_repo.ok_or("Code graph repository is unavailable.")?;
        let tree = git2::Oid::from_str(sha)
            .and_then(|oid| repo.find_commit(oid))
            .and_then(|commit| commit.tree())
            .map_err(|_| "Code graph base commit is unavailable. Rebuild the index.".to_owned())?;
        return Ok(collect_commit_tree_code_files(
            repo,
            &tree,
            MAX_TIER0_BASE_FILES,
            MAX_OVERLAY_FILE_BYTES,
        ));
    }
    if git_repo.is_some() {
        // Before the first commit all files belong to the worktree overlay.
        return Ok(Vec::new());
    }

    let mut paths = indexed_paths.cloned().unwrap_or_default();
    paths.extend(collect_workspace_code_files(
        canonical_root,
        MAX_TIER0_BASE_FILES,
    ));
    Ok(paths
        .into_iter()
        .take(MAX_TIER0_BASE_FILES)
        .filter_map(|rel_path| {
            safe_read_workspace_file(&directory.dir, &rel_path, MAX_OVERLAY_FILE_BYTES)
                .map(|content| (rel_path, content))
        })
        .collect())
}

pub(crate) fn build_tier0_base_snapshot(
    target: &CodeGraphProjectTarget,
    snapshot: Option<&DatabaseSnapshot>,
    source_id: Option<Uuid>,
) -> Result<BuiltTier0Base, String> {
    let (directory, git_repo, identity) = resolve_repo_identity(target)?;
    let workspace_fingerprint = git_repo
        .is_none()
        .then(|| compute_nongit_workspace_fingerprint(&directory, &target.canonical_root));
    let loaded = load_base_code_files(
        &directory,
        &target.canonical_root,
        git_repo.as_ref(),
        identity.head_commit_sha.as_deref(),
        None,
    )?;
    let indexed_paths: BTreeSet<String> = loaded.iter().map(|(path, _)| path.clone()).collect();

    let mut all_symbols = Vec::new();
    let mut symbols_by_file: HashMap<String, Vec<GraphSymbolRecord>> = HashMap::new();
    for (rel_path, content) in &loaded {
        let extracted = extract_tier0_file_symbols(rel_path, content);
        symbols_by_file.insert(rel_path.clone(), extracted.clone());
        all_symbols.extend(extracted);
    }

    let mut name_to_ids: HashMap<String, Vec<String>> = HashMap::new();
    for sym in &all_symbols {
        name_to_ids
            .entry(sym.name.clone())
            .or_default()
            .push(sym.symbol_id.clone());
    }

    let mut all_edges = Vec::new();
    for (rel_path, content) in &loaded {
        let file_syms = symbols_by_file.get(rel_path).map_or(&[][..], Vec::as_slice);
        all_edges.extend(extract_tier0_file_edges(
            rel_path,
            content,
            file_syms,
            &name_to_ids,
        ));
    }

    let mut table_lineage = Vec::new();
    if let (Some(snap), Some(src_id)) = (snapshot, source_id) {
        let lookup = DetailedTableLookup::from_snapshot(snap);
        if !lookup.is_empty() {
            let source_key = compute_source_key(src_id);
            for (rel_path, content) in &loaded {
                let links = lookup.scan_file(rel_path, content);
                let file_syms = symbols_by_file.get(rel_path).map_or(&[][..], Vec::as_slice);
                table_lineage.extend(convert_detailed_links_to_lineage(
                    &source_key,
                    &links,
                    file_syms,
                ));
            }
        }
    }

    Ok(BuiltTier0Base {
        repo_key: identity.repo_key,
        head_commit_sha: identity.head_commit_sha,
        workspace_fingerprint,
        indexed_paths,
        symbols: all_symbols,
        edges: all_edges,
        table_lineage,
    })
}

pub(super) fn scan_base_lineage(
    files: &[(String, String)],
    symbols: &[GraphSymbolRecord],
    snapshot: &DatabaseSnapshot,
    source_id: Uuid,
) -> Vec<TableLineageRecord> {
    let lookup = DetailedTableLookup::from_snapshot(snapshot);
    if lookup.is_empty() {
        return Vec::new();
    }
    let source_key = compute_source_key(source_id);
    let mut syms_by_file: HashMap<&str, Vec<GraphSymbolRecord>> = HashMap::new();
    for sym in symbols {
        syms_by_file
            .entry(sym.rel_path.as_str())
            .or_default()
            .push(sym.clone());
    }
    let mut out = Vec::new();
    for (rel_path, content) in files {
        let links = lookup.scan_file(rel_path, content);
        let file_syms = syms_by_file
            .get(rel_path.as_str())
            .map_or(&[][..], Vec::as_slice);
        out.extend(convert_detailed_links_to_lineage(
            &source_key,
            &links,
            file_syms,
        ));
    }
    out
}

pub(crate) fn scan_workspace_census_counts(canonical_root: &Path) -> WorkspaceCensusScan {
    let mut scan = WorkspaceCensusScan::default();
    let mut seen_entries = 0usize;
    let walker = WalkBuilder::new(canonical_root)
        .hidden(false)
        .follow_links(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .max_depth(Some(24))
        .filter_entry(|entry| {
            let name = entry.file_name().to_str().unwrap_or("");
            !is_ignored_dir_name(name)
        })
        .build();

    for entry in walker {
        seen_entries += 1;
        if seen_entries > MAX_CENSUS_WALK_ENTRIES {
            scan.skipped_files += 1;
            break;
        }
        let Ok(entry) = entry else {
            scan.skipped_files += 1;
            continue;
        };
        let Some(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            continue;
        }
        if !ft.is_file() {
            scan.skipped_files += 1;
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(canonical_root) else {
            scan.skipped_files += 1;
            continue;
        };
        let Some(rel_str) = normalize_rel_path(rel) else {
            scan.skipped_files += 1;
            continue;
        };
        if !is_safe_mcp_relative_path(&rel_str) {
            scan.skipped_files += 1;
            continue;
        }
        if let Some(lang) = classify_language_label(&rel_str) {
            scan.scannable_files += 1;
            *scan.languages.entry(lang.to_owned()).or_insert(0) += 1;
        } else {
            scan.skipped_files += 1;
        }
    }
    scan
}

pub(crate) fn collect_workspace_code_files(canonical_root: &Path, limit: usize) -> Vec<String> {
    let mut paths = Vec::new();
    let mut seen_entries = 0usize;
    let walker = WalkBuilder::new(canonical_root)
        .hidden(false)
        .follow_links(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .max_depth(Some(24))
        .filter_entry(|entry| {
            let name = entry.file_name().to_str().unwrap_or("");
            !is_ignored_dir_name(name)
        })
        .build();

    for entry in walker {
        seen_entries += 1;
        if seen_entries > MAX_CENSUS_WALK_ENTRIES {
            break;
        }
        let Ok(entry) = entry else {
            continue;
        };
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(canonical_root) else {
            continue;
        };
        let Some(rel_str) = normalize_rel_path(rel) else {
            continue;
        };
        if is_safe_mcp_relative_path(&rel_str) && classify_language_label(&rel_str).is_some() {
            paths.push(rel_str);
        }
    }
    paths.sort();
    paths.truncate(limit);
    paths
}

/// Committed code files from the pinned base tree, filtered like
/// [`collect_workspace_code_files`], with their blob contents (UTF-8, no NUL, `<= max_bytes`).
fn collect_commit_tree_code_files(
    repo: &git2::Repository,
    tree: &git2::Tree<'_>,
    limit: usize,
    max_bytes: u64,
) -> Vec<(String, String)> {
    let mut candidates: Vec<(String, git2::Oid)> = Vec::new();
    let mut seen_entries = 0usize;
    let _ = tree.walk(git2::TreeWalkMode::PreOrder, |parent, entry| {
        seen_entries += 1;
        if seen_entries > MAX_CENSUS_WALK_ENTRIES {
            return git2::TreeWalkResult::Abort;
        }
        let Ok(name) = entry.name() else {
            return git2::TreeWalkResult::Skip;
        };
        match entry.kind() {
            Some(git2::ObjectType::Tree) => {
                if is_ignored_dir_name(name) {
                    git2::TreeWalkResult::Skip
                } else {
                    git2::TreeWalkResult::Ok
                }
            }
            Some(git2::ObjectType::Blob) => {
                // Regular (0o100644) and executable (0o100755) files only; never symlinks.
                if matches!(entry.filemode(), 0o100_644 | 0o100_755) {
                    let rel_path = format!("{parent}{name}");
                    if is_safe_mcp_relative_path(&rel_path)
                        && classify_language_label(&rel_path).is_some()
                    {
                        candidates.push((rel_path, entry.id()));
                    }
                }
                git2::TreeWalkResult::Ok
            }
            _ => git2::TreeWalkResult::Skip,
        }
    });
    candidates.sort_by(|left, right| left.0.cmp(&right.0));
    candidates.truncate(limit);
    candidates
        .into_iter()
        .filter_map(|(rel_path, oid)| {
            let blob = repo.find_blob(oid).ok()?;
            let bytes = blob.content();
            if bytes.len() as u64 > max_bytes || bytes.contains(&0) {
                return None;
            }
            let content = std::str::from_utf8(bytes).ok()?.to_owned();
            Some((rel_path, content))
        })
        .collect()
}

fn is_ignored_dir_name(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | "target"
            | "dist"
            | "build"
            | ".venv"
            | "venv"
            | "__pycache__"
            | ".next"
            | ".nuxt"
            | ".turbo"
            | ".cache"
            | ".pnpm-store"
            | "Pods"
            | "DerivedData"
            | ".gradle"
    )
}

fn convert_detailed_links_to_lineage(
    source_key: &str,
    links: &[DetailedCodeTableLink],
    file_symbols: &[GraphSymbolRecord],
) -> Vec<TableLineageRecord> {
    let mut records = Vec::new();
    for link in links {
        let Some(canonical_table) = canonical_table_key_from_json(&link.table_key) else {
            continue;
        };
        let matched_sym = match_lineage_symbol(file_symbols, link.symbol.as_deref(), link.line);
        let symbol_id = matched_sym.map(|s| s.symbol_id.clone());
        let symbol_name = link
            .symbol
            .as_deref()
            .or_else(|| matched_sym.map(|s| s.name.as_str()))
            .map(|name| sanitize_short_name(name, MAX_NAME_CHARS))
            .filter(|name| !name.is_empty());
        let confidence = match link.confidence {
            extension_model::LineageConfidence::Declared => "declared",
            extension_model::LineageConfidence::Convention => "convention",
            extension_model::LineageConfidence::Inferred => "inferred",
        };
        let framework = match link.source_kind {
            CodeRefSourceKind::Orm => "orm",
            CodeRefSourceKind::Sql => "sql",
            CodeRefSourceKind::EmbeddedSql => "embedded_sql",
        };
        records.push(TableLineageRecord {
            source_key: source_key.to_owned(),
            table_key: canonical_table,
            symbol_id,
            symbol_name,
            rel_path: link.file_path.clone(),
            line: link.line,
            confidence: confidence.to_owned(),
            framework: framework.to_owned(),
        });
    }
    records
}

fn match_lineage_symbol<'a>(
    file_symbols: &'a [GraphSymbolRecord],
    link_symbol: Option<&str>,
    link_line: Option<u32>,
) -> Option<&'a GraphSymbolRecord> {
    if let Some(sym_name) = link_symbol
        && let Some(found) = file_symbols.iter().find(|s| s.name == sym_name)
    {
        return Some(found);
    }
    if let Some(line) = link_line {
        if let Some(enclosing) = file_symbols
            .iter()
            .filter(|s| line >= s.start_line && line <= s.end_line)
            .min_by_key(|s| s.end_line.saturating_sub(s.start_line))
        {
            return Some(enclosing);
        }
        return file_symbols
            .iter()
            .filter(|s| s.start_line <= line)
            .max_by_key(|s| s.start_line);
    }
    None
}

// =============================================================================
// Lightweight Tier 0 symbol & call heuristic extractor
// =============================================================================

fn tier0_decl_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^\s*(?:export\s+)?(?:default\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:public|private|protected|internal|static|async|abstract|final|override|\s)*(class|struct|interface|trait|enum|model|type|fn|func|function|def)\s+(?:\([^)]*\)\s+)?([A-Za-z_][A-Za-z0-9_]*)",
        )
        .expect("valid tier0 decl regex")
    })
}

fn tier0_arrow_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_][A-Za-z0-9_]*)\s*=>",
        )
        .expect("valid tier0 arrow regex")
    })
}

fn tier0_method_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^\s+(?:(?:public|private|protected|static|async|override|get|set)\s+)*([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)(?:\s*:\s*[^{=;]+)?\s*\{",
        )
        .expect("valid tier0 method regex")
    })
}

fn tier0_call_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\b([A-Za-z_][A-Za-z0-9_]*)\s*\(").expect("valid tier0 call regex")
    })
}

pub(crate) fn extract_tier0_file_symbols(rel_path: &str, content: &str) -> Vec<GraphSymbolRecord> {
    let Some(language) = classify_language_label(rel_path) else {
        return Vec::new();
    };
    let lines: Vec<&str> = content.lines().collect();
    let total_lines = u32::try_from(lines.len()).unwrap_or(u32::MAX).max(1);
    let decl_re = tier0_decl_regex();
    let arrow_re = tier0_arrow_regex();
    let method_re = tier0_method_regex();
    let mut raw_decls: Vec<(String, &'static str, u32)> = Vec::new();

    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with('#')
            || trimmed.starts_with("/*")
            || trimmed.starts_with('*')
            || trimmed.starts_with("--")
        {
            continue;
        }
        let line_no = u32::try_from(idx + 1).unwrap_or(u32::MAX);
        if let Some(caps) = decl_re.captures(line)
            && let (Some(kw), Some(name)) = (caps.get(1), caps.get(2))
        {
            let kind = match kw.as_str() {
                "class" => "class",
                "struct" => "struct",
                "interface" => "interface",
                "trait" => "trait",
                "enum" => "enum",
                "model" | "type" => "type",
                "fn" | "func" | "function" | "def" => "function",
                _ => "symbol",
            };
            raw_decls.push((
                sanitize_short_name(name.as_str(), MAX_NAME_CHARS),
                kind,
                line_no,
            ));
        } else if let Some(caps) = arrow_re.captures(line)
            && let Some(name) = caps.get(1)
        {
            raw_decls.push((
                sanitize_short_name(name.as_str(), MAX_NAME_CHARS),
                "function",
                line_no,
            ));
        } else if let Some(caps) = method_re.captures(line)
            && let Some(name) = caps.get(1)
            && !is_call_keyword(name.as_str())
        {
            raw_decls.push((
                sanitize_short_name(name.as_str(), MAX_NAME_CHARS),
                "method",
                line_no,
            ));
        }
    }

    let mut symbols = Vec::with_capacity(raw_decls.len());
    for (pos, (name, kind, start_line)) in raw_decls.iter().enumerate() {
        if name.is_empty() {
            continue;
        }
        let next_start = raw_decls
            .get(pos + 1)
            .map_or(total_lines, |(_, _, next_line)| next_line.saturating_sub(1));
        let end_line = next_start.max(*start_line);
        let symbol_id = tier0_symbol_id(rel_path, name, *start_line);
        symbols.push(GraphSymbolRecord {
            symbol_id,
            name: name.clone(),
            kind: (*kind).to_owned(),
            rel_path: rel_path.to_owned(),
            start_line: *start_line,
            end_line,
            language: language.to_owned(),
        });
    }
    symbols
}

fn tier0_symbol_id(rel_path: &str, name: &str, start_line: u32) -> String {
    let seed = format!("tier0:v1:{rel_path}:{name}:{start_line}");
    let digest = hex::encode(Sha256::digest(seed.as_bytes()));
    digest[..32].to_owned()
}

pub(crate) fn extract_tier0_file_edges(
    rel_path: &str,
    content: &str,
    file_symbols: &[GraphSymbolRecord],
    name_to_ids: &HashMap<String, Vec<String>>,
) -> Vec<GraphEdgeRecord> {
    if file_symbols.is_empty() || name_to_ids.is_empty() {
        return Vec::new();
    }
    let call_re = tier0_call_regex();
    let mut seen: HashSet<(String, String, u32)> = HashSet::new();
    let mut edges = Vec::new();

    for (idx, line) in content.lines().enumerate() {
        if edges.len() >= MAX_TIER0_EDGES_PER_FILE {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with('#')
            || trimmed.starts_with("/*")
            || trimmed.starts_with('*')
            || trimmed.starts_with("--")
        {
            continue;
        }
        let line_no = u32::try_from(idx + 1).unwrap_or(u32::MAX);
        let Some(enclosing) = file_symbols
            .iter()
            .filter(|s| line_no >= s.start_line && line_no <= s.end_line)
            .min_by_key(|s| s.end_line.saturating_sub(s.start_line))
        else {
            continue;
        };

        // Strip trailing line comments before scanning call sites.
        let code_part = line.split("//").next().unwrap_or(line);
        for caps in call_re.captures_iter(code_part) {
            if edges.len() >= MAX_TIER0_EDGES_PER_FILE {
                break;
            }
            let Some(m) = caps.get(1) else {
                continue;
            };
            let callee = m.as_str();
            if is_call_keyword(callee) {
                continue;
            }
            // Do not treat the function's own declaration line as a self-call.
            if line_no == enclosing.start_line && callee == enclosing.name {
                continue;
            }
            let Some(targets) = name_to_ids.get(callee) else {
                continue;
            };
            for target_id in targets.iter().take(4) {
                if target_id == &enclosing.symbol_id {
                    continue;
                }
                if seen.insert((enclosing.symbol_id.clone(), target_id.clone(), line_no)) {
                    edges.push(GraphEdgeRecord {
                        from_symbol_id: enclosing.symbol_id.clone(),
                        to_symbol_id: target_id.clone(),
                        edge_kind: EdgeKind::Calls,
                        rel_path: rel_path.to_owned(),
                        line: line_no,
                    });
                }
            }
        }
    }
    edges
}

fn is_call_keyword(ident: &str) -> bool {
    matches!(
        ident,
        "if" | "for"
            | "while"
            | "match"
            | "switch"
            | "return"
            | "new"
            | "catch"
            | "typeof"
            | "sizeof"
            | "await"
            | "async"
            | "function"
            | "def"
            | "fn"
            | "func"
            | "class"
            | "struct"
            | "impl"
            | "super"
            | "self"
            | "this"
            | "print"
            | "println"
            | "assert"
            | "len"
            | "str"
            | "int"
    )
}
