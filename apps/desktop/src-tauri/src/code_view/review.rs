//! Project review and file actions backed by user-selected directories.
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    ffi::OsStr,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use cap_fs_ext::DirExt;
use cap_std::{ambient_authority, fs::Dir};
use git2::{Delta, Diff, DiffFindOptions, DiffOptions, FileMode, Oid, RepositoryOpenFlags};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use snapshot_store::LocalSnapshotStore;
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

use super::definition::{
    DefinitionRequest, DefinitionResult, Definitions, DocumentHighlightRange,
    DocumentOutlineRequest, DocumentOutlineResult, LanguageServiceStatus, SourcePosition,
    warmup_sources,
};
#[cfg(any(test, not(feature = "mac-app-store")))]
use super::files::RootIdentity;
use super::files::{
    MAX_FILE_BYTES, NewEntryKind, Repository, compare_file_names, compare_relative_paths,
    create_review_entry, move_review_entry, open_nested_directory, read_nested, read_review_media,
    rename_review_entry, review_relative_path,
};
#[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
use super::finder::clipboard_paths;
#[cfg(target_os = "macos")]
use super::finder::{FinderAction, FinderTarget, LocatedItem, PasteResult};
use super::projects::{
    PROJECT_UNAVAILABLE, ProjectCatalog, ProjectCatalogInfo, ProjectFolderIdentity,
    ProjectGroupAction, SavedProject, StableFolderKey,
};
use super::review_index;
use crate::file_access::{SelectionKind, pick_workspace_path_from};
use crate::{AppState, effective_settings};

pub(crate) mod conflicts;
pub(crate) mod history;
mod hunks;
pub(crate) mod round;

const MAX_ENTRIES: usize = 2_000;
const MAX_COMPACT_SEGMENTS: usize = 16;
const MAX_COMPACT_LOOKAHEAD: usize = 256;
const MAX_CHANGES: usize = 1_000;
pub(super) const UNAVAILABLE: &str = "codeReviewUnavailable";
pub(super) const STALE: &str = "codeReviewStale";
const LANGUAGE_OFFLINE: &str = "codeReviewLanguageOffline";

#[derive(Default)]
pub(crate) struct ReviewState(Mutex<ReviewSession>);

impl ReviewState {
    pub(crate) fn matches_agent_project(&self, app: &AppHandle, root: &Path, key: &str) -> bool {
        self.agent_project_repo_key(app, root).as_deref() == Some(key)
    }

    pub(crate) fn agent_project_repo_key(&self, app: &AppHandle, root: &Path) -> Option<String> {
        let normalized = crate::file_access::normalize_path(root);
        if let Ok(Some(project)) = self.current()
            && crate::file_access::normalize_path(&project.root) == normalized
        {
            return Some(project.info.repo_key.clone());
        }
        let (dir, identity) = Repository::open_directory(&normalized, None).ok()?;
        let folder = ProjectFolderIdentity::from_directory(&dir, identity);
        let _lock = CATALOG_LOCK.lock().ok()?;
        app.path()
            .app_data_dir()
            .ok()
            .and_then(|dir| ProjectCatalog::load(&dir.join("code-review-projects.json")).ok())
            .and_then(|catalog| catalog.review_key(&normalized, &folder).map(str::to_owned))
    }

    #[cfg(not(feature = "mac-app-store"))]
    pub(crate) fn active_project_root(&self) -> Option<PathBuf> {
        self.0
            .lock()
            .ok()
            .and_then(|session| session.project.as_ref().map(|project| project.root.clone()))
    }

    #[cfg(not(feature = "mac-app-store"))]
    pub(crate) fn root_for_repo_key(&self, app: &AppHandle, key: &str) -> Option<PathBuf> {
        if let Ok(Some(project)) = self.current()
            && project.info.repo_key == key
        {
            return Some(project.root.clone());
        }
        let file = app
            .path()
            .app_data_dir()
            .ok()?
            .join("code-review-projects.json");
        let roots = {
            let _lock = CATALOG_LOCK.lock().ok()?;
            ProjectCatalog::load(&file).ok()?.roots()
        };
        roots
            .into_iter()
            .find(|root| self.matches_agent_project(app, root, key))
    }

    // Code can be displaying a task checkout while Lead still reads the saved
    // project. Only the selected project's own root may authorize a launch.
    #[cfg(not(feature = "mac-app-store"))]
    pub(crate) fn is_active_lead_project(&self, app: &AppHandle, root: &Path, key: &str) -> bool {
        let Ok(Some(active)) = self.current() else {
            return false;
        };
        if active.info.repo_key != key || active.directory().is_err() {
            return false;
        }
        if crate::file_access::normalize_path(&active.root) == root {
            return true;
        }
        let Ok(dir) = app.path().app_data_dir() else {
            return false;
        };
        let Ok(_lock) = CATALOG_LOCK.lock() else {
            return false;
        };
        let Ok(catalog) = ProjectCatalog::load(&dir.join("code-review-projects.json")) else {
            return false;
        };
        active
            .matches_saved_lead_root(&catalog, root)
            .unwrap_or(false)
            && self
                .current()
                .ok()
                .flatten()
                .is_some_and(|now| Arc::ptr_eq(&now, &active))
    }

    /// Resolves a caller-supplied workspace path against backend-authorized project roots
    /// (the active Code Review project and saved projects in `ProjectCatalog`).
    /// Never trusts an arbitrary caller-supplied path outside registered workspaces.
    pub(crate) fn authorized_project_root(
        &self,
        app: &AppHandle,
        requested: Option<&str>,
    ) -> Option<PathBuf> {
        let active = self.current().ok().flatten();
        let req_raw = requested.map(str::trim).filter(|s| !s.is_empty());
        let Some(req_str) = req_raw else {
            return active
                .filter(|project| project.directory().is_ok())
                .map(|project| project.root.clone());
        };
        let req_path = Path::new(req_str);
        if !local_workspace_path(req_str) {
            return None;
        }
        if req_path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return None;
        }

        let requested = crate::file_access::normalize_path(req_path);
        if active.is_some_and(|project| {
            requested.starts_with(crate::file_access::normalize_path(&project.root))
                && project.directory().is_ok()
        }) {
            return Some(requested);
        }
        let file = app
            .path()
            .app_data_dir()
            .ok()?
            .join("code-review-projects.json");
        let _lock = CATALOG_LOCK.lock().ok()?;
        let catalog = ProjectCatalog::load(&file).ok()?;
        catalog.authorizes_path(&requested).then_some(requested)
    }

    /// Binds a caller-supplied path to an immutable authorized code project snapshot
    /// (`project_id`, `canonical_root`, and `RootIdentity`) after verifying membership
    /// in the active project (or its git worktrees) or a saved `ProjectCatalog` entry.
    /// Fail-closed: returns `None` if `path` is outside authorized workspaces.
    #[cfg(not(feature = "mac-app-store"))]
    pub(crate) fn bind_authorized_project_for_path(
        &self,
        app: &AppHandle,
        path: &Path,
    ) -> Option<BoundCodeProject> {
        let catalog_file = app
            .path()
            .app_data_dir()
            .ok()
            .map(|dir| dir.join("code-review-projects.json"));
        self.bind_authorized_project_for_path_with_catalog(catalog_file.as_deref(), path)
    }

    #[cfg(not(feature = "mac-app-store"))]
    fn bind_authorized_project_for_path_with_catalog(
        &self,
        catalog_file: Option<&Path>,
        path: &Path,
    ) -> Option<BoundCodeProject> {
        if path.as_os_str().is_empty() {
            return None;
        }
        if let Some(raw) = path.to_str()
            && !local_workspace_path(raw)
        {
            return None;
        }
        if path
            .components()
            .any(|component| matches!(component, std::path::Component::ParentDir))
        {
            return None;
        }
        let canonical_input = std::fs::canonicalize(path).ok()?;

        if let Ok(Some(active)) = self.current()
            && let Some(bound) = bind_against_active_project(&active, &canonical_input)
        {
            return Some(bound);
        }

        let file = catalog_file?;
        bind_against_project_catalog(file, &canonical_input)
    }

    /// Unconditionally resolves a `CodeGraphProjectTarget` by `project_id` in both Community and
    /// MAS builds. Re-opens and verifies the directory identity (`O_NOFOLLOW` + `RootIdentity` /
    /// `StableFolderKey`). Saved IDs require a catalog entry. Session IDs require the active
    /// checkout. Deleted, moved or replaced directories fail closed.
    pub(crate) fn resolve_code_graph_target_by_id(
        &self,
        app: &AppHandle,
        project_id: Uuid,
    ) -> Option<crate::local_code_graph::CodeGraphProjectTarget> {
        let catalog_file = app
            .path()
            .app_data_dir()
            .ok()
            .map(|dir| dir.join("code-review-projects.json"));
        self.resolve_code_graph_target_by_id_with_catalog(catalog_file.as_deref(), project_id)
    }

    pub(crate) fn resolve_code_graph_target_by_id_with_catalog(
        &self,
        catalog_file: Option<&Path>,
        project_id: Uuid,
    ) -> Option<crate::local_code_graph::CodeGraphProjectTarget> {
        if let Some(file) = catalog_file {
            let saved = {
                let _lock = CATALOG_LOCK.lock().ok()?;
                ProjectCatalog::load(file)
                    .ok()
                    .and_then(|catalog| catalog.get(project_id).ok().cloned())
            };
            if let Some(saved) = saved {
                let (saved_dir, verified_folder) = saved.open_directory().ok()?;
                let verified_key = verified_folder.stable_key();
                let canonical_root = saved.root.canonicalize().ok()?;
                let (dir, root_identity) =
                    Repository::open_directory(&canonical_root, None).ok()?;
                drop(saved_dir);
                let opened_folder =
                    ProjectFolderIdentity::from_directory(&dir, root_identity.clone());
                if opened_folder.stable_key() != verified_key {
                    return None;
                }
                return Some(crate::local_code_graph::CodeGraphProjectTarget {
                    project_id: saved.id,
                    canonical_root,
                    root_identity,
                });
            }
        }

        let active = self.current().ok().flatten()?;
        // Switching to a linked worktree retains the saved ID of the original root.
        // Only a session ID authorizes using the active checkout without its catalog entry.
        if active.info.id != project_id {
            return None;
        }
        let active_dir = active.directory().ok()?;
        let canonical_root = active.root.canonicalize().ok()?;
        let (dir, root_identity) = Repository::open_directory(&canonical_root, None).ok()?;
        drop(active_dir);
        let opened_folder = ProjectFolderIdentity::from_directory(&dir, root_identity.clone());
        if opened_folder.stable_key() != active.folder.stable_key() {
            return None;
        }
        Some(crate::local_code_graph::CodeGraphProjectTarget {
            project_id,
            canonical_root,
            root_identity,
        })
    }

    /// Binds an authorized code project by `project_id` against live `ProjectCatalog` and
    /// active `ReviewState`, re-opening and verifying its directory identity (`O_NOFOLLOW` +
    /// `RootIdentity` / `StableFolderKey`). A removed saved ID never binds to the active session.
    #[cfg(any(test, not(feature = "mac-app-store")))]
    pub(crate) fn bind_authorized_project_by_id(
        &self,
        app: &AppHandle,
        project_id: Uuid,
    ) -> Option<BoundCodeProject> {
        let catalog_file = app
            .path()
            .app_data_dir()
            .ok()
            .map(|dir| dir.join("code-review-projects.json"));
        self.bind_authorized_project_by_id_with_catalog(catalog_file.as_deref(), project_id)
    }

    #[cfg(any(test, not(feature = "mac-app-store")))]
    pub(crate) fn bind_authorized_project_by_id_with_catalog(
        &self,
        catalog_file: Option<&Path>,
        project_id: Uuid,
    ) -> Option<BoundCodeProject> {
        let target = self.resolve_code_graph_target_by_id_with_catalog(catalog_file, project_id)?;
        Some(BoundCodeProject {
            project_id: target.project_id,
            canonical_root: target.canonical_root,
            root_identity: target.root_identity,
        })
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BoundCodeProject {
    pub(crate) project_id: Uuid,
    pub(crate) canonical_root: PathBuf,
    pub(crate) root_identity: RootIdentity,
}

#[cfg(test)]
impl BoundCodeProject {
    pub(crate) fn bind_for_test(project_id: Uuid, root: &Path) -> Result<Self, String> {
        let canonical_root = std::fs::canonicalize(root).map_err(|_| UNAVAILABLE.to_owned())?;
        let (_directory, root_identity) = Repository::open_directory(&canonical_root, None)?;
        Ok(Self {
            project_id,
            canonical_root,
            root_identity,
        })
    }
}

#[cfg(not(feature = "mac-app-store"))]
fn bind_against_active_project(
    active: &Project,
    canonical_input: &Path,
) -> Option<BoundCodeProject> {
    let active_dir = active.directory().ok()?;
    let active_canonical = active.root.canonicalize().ok()?;
    let project_id = active.info.saved_project_id.unwrap_or(active.info.id);

    let git_info = open_git(&active_dir, &active.root).ok().and_then(|repo| {
        let common = repo.commondir().canonicalize().ok()?;
        let worktrees = review_worktrees_for_binding(&repo);
        Some((common, worktrees))
    });

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some((_, ref worktrees)) = git_info {
        for wt in worktrees {
            if let Ok(wt_canonical) = PathBuf::from(&wt.path).canonicalize()
                && canonical_input.starts_with(&wt_canonical)
            {
                candidates.push(wt_canonical);
            }
        }
    }
    if canonical_input.starts_with(&active_canonical) {
        candidates.push(active_canonical.clone());
    }
    candidates.sort_by(|left, right| {
        right
            .components()
            .count()
            .cmp(&left.components().count())
            .then_with(|| left.cmp(right))
    });
    candidates.dedup();

    for resolved_root in candidates {
        let Ok((dir, root_identity)) = Repository::open_directory(&resolved_root, None) else {
            continue;
        };
        if resolved_root == active_canonical {
            let opened_folder = ProjectFolderIdentity::from_directory(&dir, root_identity.clone());
            if opened_folder.stable_key() != active.folder.stable_key() {
                continue;
            }
            return Some(BoundCodeProject {
                project_id,
                canonical_root: resolved_root,
                root_identity,
            });
        }
        if let Some((ref active_common, _)) = git_info
            && let Ok(wt_repo) = open_git(&dir, &resolved_root)
            && wt_repo.commondir().canonicalize().ok().as_ref() == Some(active_common)
        {
            return Some(BoundCodeProject {
                project_id,
                canonical_root: resolved_root,
                root_identity,
            });
        }
    }
    None
}

#[cfg(not(feature = "mac-app-store"))]
#[derive(Deserialize)]
struct CatalogProjectIdIndex {
    #[serde(default)]
    projects: Vec<CatalogProjectIdRow>,
}

#[cfg(not(feature = "mac-app-store"))]
#[derive(Deserialize)]
struct CatalogProjectIdRow {
    id: Uuid,
}

#[cfg(not(feature = "mac-app-store"))]
enum CatalogBindCandidate {
    Direct {
        resolved_root: PathBuf,
        project_id: Uuid,
        verified_key: StableFolderKey,
    },
    Worktree {
        resolved_root: PathBuf,
        project_id: Uuid,
        saved_common: PathBuf,
    },
}

#[cfg(not(feature = "mac-app-store"))]
impl CatalogBindCandidate {
    fn resolved_root(&self) -> &Path {
        match self {
            Self::Direct { resolved_root, .. } | Self::Worktree { resolved_root, .. } => {
                resolved_root.as_path()
            }
        }
    }

    const fn is_direct(&self) -> bool {
        matches!(self, Self::Direct { .. })
    }
}

#[cfg(not(feature = "mac-app-store"))]
fn bind_against_project_catalog(
    catalog_file: &Path,
    canonical_input: &Path,
) -> Option<BoundCodeProject> {
    let saved_projects: Vec<SavedProject> = {
        let _lock = CATALOG_LOCK.lock().ok()?;
        let catalog = ProjectCatalog::load(catalog_file).ok()?;
        let index: CatalogProjectIdIndex =
            serde_json::from_value(serde_json::to_value(&catalog).ok()?).ok()?;
        index
            .projects
            .into_iter()
            .filter_map(|row| catalog.get(row.id).ok().cloned())
            .collect()
    };

    let mut candidates: Vec<CatalogBindCandidate> = Vec::new();
    for saved in saved_projects {
        let Ok((saved_dir, verified_folder)) = saved.open_directory() else {
            continue;
        };
        let Ok(saved_canonical) = saved.root.canonicalize() else {
            continue;
        };
        if canonical_input.starts_with(&saved_canonical) {
            candidates.push(CatalogBindCandidate::Direct {
                resolved_root: saved_canonical.clone(),
                project_id: saved.id,
                verified_key: verified_folder.stable_key(),
            });
        }
        if let Ok(repo) = open_git(&saved_dir, &saved.root)
            && let Ok(saved_common) = repo.commondir().canonicalize()
        {
            for wt in review_worktrees_for_binding(&repo) {
                if let Ok(wt_canonical) = PathBuf::from(&wt.path).canonicalize()
                    && wt_canonical != saved_canonical
                    && canonical_input.starts_with(&wt_canonical)
                {
                    candidates.push(CatalogBindCandidate::Worktree {
                        resolved_root: wt_canonical,
                        project_id: saved.id,
                        saved_common: saved_common.clone(),
                    });
                }
            }
        }
    }

    candidates.sort_by(|left, right| {
        right
            .resolved_root()
            .components()
            .count()
            .cmp(&left.resolved_root().components().count())
            .then_with(|| right.is_direct().cmp(&left.is_direct()))
            .then_with(|| left.resolved_root().cmp(right.resolved_root()))
    });

    for candidate in candidates {
        match candidate {
            CatalogBindCandidate::Direct {
                resolved_root,
                project_id,
                verified_key,
            } => {
                let Ok((dir, root_identity)) = Repository::open_directory(&resolved_root, None)
                else {
                    continue;
                };
                let opened_folder =
                    ProjectFolderIdentity::from_directory(&dir, root_identity.clone());
                if opened_folder.stable_key() != verified_key {
                    continue;
                }
                return Some(BoundCodeProject {
                    project_id,
                    canonical_root: resolved_root,
                    root_identity,
                });
            }
            CatalogBindCandidate::Worktree {
                resolved_root,
                project_id,
                saved_common,
            } => {
                let Ok((dir, root_identity)) = Repository::open_directory(&resolved_root, None)
                else {
                    continue;
                };
                if let Ok(wt_repo) = open_git(&dir, &resolved_root)
                    && wt_repo.commondir().canonicalize().ok().as_ref() == Some(&saved_common)
                {
                    return Some(BoundCodeProject {
                        project_id,
                        canonical_root: resolved_root,
                        root_identity,
                    });
                }
            }
        }
    }
    None
}

static CATALOG_LOCK: Mutex<()> = Mutex::new(());

fn local_workspace_path(raw: &str) -> bool {
    if !raw.starts_with("\\\\") && !raw.starts_with("//") {
        return true;
    }
    #[cfg(windows)]
    {
        let path = Path::new(raw);
        path.is_absolute()
            && matches!(path.components().next(),
            Some(std::path::Component::Prefix(prefix)) if matches!(prefix.kind(), std::path::Prefix::VerbatimDisk(_)))
    }
    #[cfg(not(windows))]
    false
}

pub(crate) fn close_on_exit(app: &AppHandle) {
    if let Ok(mut session) = app.state::<ReviewState>().0.lock() {
        session.close_project();
    }
}

pub(crate) async fn reset_local_data(app: &AppHandle, review: &ReviewState) {
    if let Ok(mut session) = review.0.lock() {
        session.close_project();
        session.worktree_baselines.clear();
        session.language_grants.clear();
    }
    let Ok(file) = app
        .path()
        .app_data_dir()
        .map(|dir| dir.join("code-review-projects.json"))
    else {
        return;
    };
    let _ = tokio::task::spawn_blocking(move || {
        let Ok(_lock) = CATALOG_LOCK.lock() else {
            return;
        };
        if let Ok(catalog) = ProjectCatalog::load(&file) {
            for root in catalog.roots() {
                let _ = crate::file_access::forget(&root);
            }
        }
        let _ = std::fs::remove_file(&file);
    })
    .await;
}

#[derive(Default)]
struct ReviewSession {
    project: Option<Arc<Project>>,
    worktree_baselines: HashMap<(PathBuf, StableFolderKey), (String, GitHead)>,
    language_grants: HashMap<(PathBuf, StableFolderKey), Arc<AtomicBool>>,
}

pub(super) struct Project {
    info: ProjectInfo,
    pub(super) root: PathBuf,
    language_root: Option<PathBuf>,
    folder: ProjectFolderIdentity,
    changes: Mutex<ReviewChanges>,
    languages: Mutex<ProjectLanguages>,
    watcher: Mutex<ProjectWatcher>,
    references: Mutex<Option<ReferenceIndex>>,
    pub(super) file_index: Arc<super::file_index::FileIndex>,
    pub(super) search: super::search::SearchSession,
    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    pub(super) eslint: super::eslint::EslintSession,
    #[cfg(all(
        target_os = "macos",
        not(feature = "code-syntax-only"),
        not(feature = "mac-app-store")
    ))]
    pub(super) debugger: super::python_debug::DebugSession,
}

#[derive(Default)]
struct ProjectWatcher {
    active: Option<super::watcher::WorkspaceWatcher>,
    starting: bool,
    closed: bool,
}

#[derive(Default)]
struct ProjectLanguages {
    definitions: Arc<Definitions>,
    warmup: Option<tokio::task::JoinHandle<()>>,
    watch: Option<tokio::task::JoinHandle<()>>,
    closed: bool,
}

impl ProjectLanguages {
    fn stop(&mut self) {
        self.definitions.stopped.cancel();
        if let Some(task) = self.warmup.take() {
            task.abort();
        }
        if let Some(task) = self.watch.take() {
            task.abort();
        }
        self.definitions = Arc::new(Definitions::with_grant(Arc::clone(
            &self.definitions.enabled,
        )));
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectInfo {
    id: Uuid,
    saved_project_id: Option<Uuid>,
    key: String,
    repo_key: String,
    name: String,
    baseline: Option<String>,
    git: GitState,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum GitState {
    Folder,
    Ready,
    NoBaseline,
    Unavailable,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum ChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
    Conflict,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Change {
    path: String,
    previous_path: Option<String>,
    kind: ChangeKind,
    staged: bool,
    index_only: bool,
    evidence: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    comparison: Option<Comparison>,
    #[serde(skip)]
    before: Option<BlobVersion>,
    #[serde(skip)]
    index: Option<BlobVersion>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct BlobVersion {
    id: Oid,
    mode: FileMode,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Comparison {
    Staged,
    Unstaged,
}

#[derive(Clone, Default, PartialEq, Eq)]
struct GitHead {
    branch_ref: Option<String>,
    commit: Option<Oid>,
}

impl GitHead {
    fn load(repo: &git2::Repository) -> Result<Self, git2::Error> {
        let reference = repo.find_reference("HEAD")?;
        let branch_ref = reference.symbolic_target()?.map(str::to_owned);
        let commit = match reference.resolve() {
            Ok(head) => Some(head.peel_to_commit()?.id()),
            Err(error)
                if branch_ref.is_some()
                    && matches!(
                        error.code(),
                        git2::ErrorCode::NotFound | git2::ErrorCode::UnbornBranch
                    ) =>
            {
                None
            }
            Err(error) => return Err(error),
        };
        Ok(Self { branch_ref, commit })
    }

    fn branch(&self) -> Option<String> {
        self.branch_ref
            .as_deref()
            .and_then(|name| name.strip_prefix("refs/heads/"))
            .map(str::to_owned)
    }
}

#[derive(Default)]
struct ReviewChanges {
    baseline: GitHead,
    index_head: GitHead,
    files: BTreeMap<String, Change>,
    staged: BTreeMap<String, Change>,
    unstaged: BTreeMap<String, Change>,
    previous: Option<PreviousReview>,
    committed: Option<CommittedReview>,
}

struct PreviousReview {
    files: ChangeMap,
    staged: ChangeMap,
    limited: bool,
}

impl ReviewChanges {
    fn get(&self, path: &str, comparison: Option<Comparison>, previous: bool) -> Option<&Change> {
        let historical = self.previous.as_ref().filter(|_| previous);
        let changes = match comparison {
            Some(Comparison::Staged) => historical.map_or(&self.staged, |review| &review.staged),
            Some(Comparison::Unstaged) => &self.unstaged,
            None => historical.map_or(&self.files, |review| &review.files),
        };
        changes.get(path)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GitComparison {
    branch: Option<String>,
    head: Option<String>,
    baseline: Option<String>,
    baseline_changed: bool,
    index_revision: String,
    staged_count: usize,
    staged_limited: bool,
    worktrees: Vec<ReviewWorktree>,
    upstream: Option<String>,
    ahead: usize,
    behind: usize,
    main_ref: Option<String>,
    behind_main: usize,
    last_fetched_at_ms: Option<u64>,
    can_sync_remote: bool,
    local_branches: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReviewWorktree {
    path: String,
    name: String,
    branch: Option<String>,
    head: Option<String>,
    primary: bool,
    current: bool,
    ahead: usize,
    behind: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BranchChanges {
    target: String,
    base: String,
    head: String,
    files: Vec<Change>,
    limited: bool,
}

struct CommittedReview {
    head: Oid,
    base: Oid,
    target: String,
    files: ChangeMap,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Changes {
    files: Vec<Change>,
    limited: bool,
    local_limited: bool,
    git: Option<GitComparison>,
    staged: Vec<Change>,
    unstaged: Vec<Change>,
    previous_files: Option<Vec<Change>>,
    previous_staged: Option<Vec<Change>>,
    previous_limited: bool,
    #[serde(rename = "branchChanges")]
    branch: Option<BranchChanges>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IndexChange {
    path: String,
    comparison: Comparison,
    evidence: String,
    index_revision: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestoreChanges {
    index_revision: String,
    files: Vec<RestoreChange>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestoreChange {
    path: String,
    evidence: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestoreResult {
    restored: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    name: String,
    path: String,
    directory: bool,
    ignored: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    compact_segments: Vec<String>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CompactFolders {
    Visible,
    All,
}

impl CompactFolders {
    fn includes(self, name: &str) -> bool {
        !name.eq_ignore_ascii_case(".git") && (matches!(self, Self::All) || !name.starts_with('.'))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Directory {
    entries: Vec<Entry>,
    limited: bool,
}

#[derive(Serialize)]
#[serde(tag = "state", content = "text", rename_all = "camelCase")]
pub(super) enum FileVersion {
    Text(String),
    Missing,
    Binary,
    Encoding,
    TooLarge,
    Unreadable,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Document {
    #[serde(skip_serializing_if = "Option::is_none")]
    stage_hunks: Option<Vec<hunks::StageHunk>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    edit_version: Option<String>,
    before: Option<FileVersion>,
    pub(super) after: FileVersion,
    pub(super) evidence: Option<String>,
    pub(super) index_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    executable_changed_to: Option<bool>,
    #[serde(skip)]
    worktree_mode: Option<u32>,
}

impl ReviewState {
    pub(super) fn current(&self) -> Result<Option<Arc<Project>>, String> {
        Ok(self.0.lock().map_err(|_| UNAVAILABLE)?.project.clone())
    }

    pub(super) fn project(&self, id: Uuid) -> Result<Arc<Project>, String> {
        self.current()?
            .filter(|project| project.info.id == id)
            .ok_or_else(|| STALE.into())
    }

    pub(super) fn project_matching(&self, id: Uuid) -> Result<Option<Arc<Project>>, String> {
        Ok(self
            .current()?
            .filter(|project| project.info.id == id || project.info.saved_project_id == Some(id)))
    }

    #[cfg(all(test, not(feature = "mac-app-store")))]
    pub(super) fn activate_for_test(&self, root: PathBuf) -> Result<Uuid, String> {
        let project = Project::open(root)?;
        let id = project.info.id;
        let mut session = self.0.lock().map_err(|_| UNAVAILABLE)?;
        session.activate(project);
        Ok(id)
    }
}

pub(super) struct ScannableProject {
    pub(super) directory: Repository,
    pub(super) paths: Vec<String>,
}

pub(super) fn open_scannable_project(
    active: Option<Arc<Project>>,
    catalog_file: Option<&Path>,
    project_id: Uuid,
) -> Result<ScannableProject, String> {
    if let Some(project) = active {
        let directory = project.directory()?;
        let paths = project.file_index.snapshot().paths;
        return Ok(ScannableProject { directory, paths });
    }
    let file = catalog_file.ok_or(PROJECT_UNAVAILABLE)?;
    let saved = {
        let _lock = CATALOG_LOCK.lock().map_err(|_| UNAVAILABLE)?;
        let catalog = ProjectCatalog::load(file)?;
        catalog.get(project_id)?.clone()
    };
    let (directory, _) = saved.open_directory()?;
    let paths = super::file_index::FileIndex::new(saved.root)
        .snapshot()
        .paths;
    Ok(ScannableProject { directory, paths })
}

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(super) fn open_bound_project(bound: &BoundCodeProject) -> Result<ScannableProject, String> {
    let (directory, _) =
        Repository::open_directory(&bound.canonical_root, Some(&bound.root_identity))?;
    let paths = super::file_index::FileIndex::new(bound.canonical_root.clone())
        .snapshot()
        .paths;
    Ok(ScannableProject { directory, paths })
}

impl ReviewSession {
    fn switch_worktree(
        &mut self,
        current: &Project,
        mut next: Project,
    ) -> Result<Arc<Project>, String> {
        if self
            .project
            .as_ref()
            .is_none_or(|project| project.info.id != current.info.id)
        {
            return Err(STALE.into());
        }
        let baseline = current
            .changes
            .lock()
            .map_err(|_| UNAVAILABLE)?
            .baseline
            .clone();
        let current_root = current.root.canonicalize().map_err(|_| UNAVAILABLE)?;
        self.worktree_baselines.insert(
            (current_root, current.folder.stable_key()),
            (current.info.key.clone(), baseline),
        );
        next.info.saved_project_id = current.info.saved_project_id;
        next.info.repo_key.clone_from(&current.info.repo_key);
        if let Some((key, baseline)) = self
            .worktree_baselines
            .remove(&(next.root.clone(), next.folder.stable_key()))
        {
            let changes = next.changes.get_mut().map_err(|_| UNAVAILABLE)?;
            next.info.key = key;
            next.info.baseline = baseline.commit.map(|id| id.to_string());
            changes.baseline = baseline;
        }
        Ok(self.activate(next))
    }

    fn activate(&mut self, mut project: Project) -> Arc<Project> {
        self.close_project();
        if let Some(root) = &project.language_root {
            self.language_grants
                .retain(|_, grant| grant.load(Ordering::Relaxed));
            let grant = self
                .language_grants
                .entry((root.clone(), project.folder.stable_key()))
                .or_default();
            project.languages = Mutex::new(ProjectLanguages {
                definitions: Arc::new(Definitions::with_grant(Arc::clone(grant))),
                ..ProjectLanguages::default()
            });
        }
        let project = Arc::new(project);
        self.project = Some(Arc::clone(&project));
        project
    }

    fn close_project(&mut self) {
        if let Some(old) = self.project.take() {
            if let Ok(mut languages) = old.languages.lock() {
                languages.closed = true;
                languages.stop();
            }
            old.stop_watcher();
            if let Ok(mut slot) = old.references.lock() {
                slot.take();
            }
            old.search.cancel();
            #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
            old.eslint.close();
            #[cfg(all(
                target_os = "macos",
                not(feature = "code-syntax-only"),
                not(feature = "mac-app-store")
            ))]
            old.debugger.close();
        }
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        if let Ok(languages) = self.languages.get_mut() {
            languages.stop();
        }
        if let Ok(watcher) = self.watcher.get_mut() {
            watcher.closed = true;
            watcher.active = None;
        }
    }
}

fn folder_key(root: &Path, folder: &ProjectFolderIdentity) -> Result<String, String> {
    let key_data = match folder.stable_key() {
        StableFolderKey::VolumeInode(volume_uuid, inode) => {
            serde_json::to_vec(&(root, volume_uuid, inode))
        }
        StableFolderKey::DeviceInode(identity) => serde_json::to_vec(&(root, identity)),
    }
    .map_err(|_| UNAVAILABLE)?;
    Ok(format!("{:x}", Sha256::digest(key_data)))
}

pub(crate) fn local_folder_key(root: &Path) -> Result<String, String> {
    let (dir, identity) = Repository::open_directory(root, None)?;
    folder_key(root, &ProjectFolderIdentity::from_directory(&dir, identity))
}

impl Project {
    #[cfg(not(feature = "mac-app-store"))]
    fn matches_saved_lead_root(
        &self,
        catalog: &ProjectCatalog,
        root: &Path,
    ) -> Result<bool, String> {
        let saved = catalog.get(self.info.saved_project_id.ok_or(STALE)?)?;
        if crate::file_access::normalize_path(&saved.root) != root
            || saved.review_key != self.info.repo_key
        {
            return Ok(false);
        }
        let (directory, _) = saved.open_directory()?;
        let original = open_git(&directory, &saved.root)?;
        let selected = open_git(&self.directory()?, &self.root)?;
        Ok(original
            .commondir()
            .canonicalize()
            .map_err(|_| UNAVAILABLE)?
            == selected
                .commondir()
                .canonicalize()
                .map_err(|_| UNAVAILABLE)?)
    }

    #[cfg(target_os = "macos")]
    pub(super) fn key(&self) -> &str {
        &self.info.key
    }

    pub(super) fn open(root: PathBuf) -> Result<Self, String> {
        let (directory, identity) = Repository::open_directory(&root, None)?;
        let folder = ProjectFolderIdentity::from_directory(&directory, identity);
        Self::from_directory(root, &directory, folder)
    }

    fn detect_git(directory: &Repository, root: &Path) -> (GitState, GitHead) {
        match directory.dir.symlink_metadata(".git") {
            Err(err) if err.kind() == ErrorKind::NotFound => (GitState::Folder, GitHead::default()),
            _ => match open_git(directory, root)
                .and_then(|repo| GitHead::load(&repo).map_err(|_| UNAVAILABLE.into()))
            {
                Ok(head) if head.commit.is_some() => (GitState::Ready, head),
                Ok(head) => (GitState::NoBaseline, head),
                Err(_) => (GitState::Unavailable, GitHead::default()),
            },
        }
    }

    // A local agent can initialize the folder without switching projects.
    // Keep the open project's identity and pinned review baseline intact.
    fn current_info(&self) -> ProjectInfo {
        let mut info = self.info.clone();
        if matches!(info.git, GitState::Folder | GitState::NoBaseline)
            && let Ok(directory) = self.directory()
        {
            info.git = Self::detect_git(&directory, &self.root).0;
        }
        info
    }

    fn from_directory(
        root: PathBuf,
        directory: &Repository,
        folder: ProjectFolderIdentity,
    ) -> Result<Self, String> {
        let (git, baseline) = Self::detect_git(directory, &root);
        let language_root = if cfg!(feature = "mac-app-store") {
            None
        } else {
            root.canonicalize().ok().map(normalize_local_path)
        };
        let key = folder_key(&root, &folder)?;
        let info = ProjectInfo {
            id: Uuid::new_v4(),
            saved_project_id: None,
            repo_key: key.clone(),
            key,
            name: root
                .file_name()
                .ok_or(UNAVAILABLE)?
                .to_string_lossy()
                .into_owned(),
            baseline: baseline.commit.map(|id| id.to_string()),
            git,
        };
        let file_index = Arc::new(super::file_index::FileIndex::new(root.clone()));
        Ok(Self {
            info,
            root,
            language_root,
            folder,
            changes: Mutex::new(ReviewChanges {
                baseline,
                ..ReviewChanges::default()
            }),
            languages: Mutex::default(),
            watcher: Mutex::default(),
            references: Mutex::default(),
            file_index,
            search: super::search::SearchSession::default(),
            #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
            eslint: super::eslint::EslintSession::default(),
            #[cfg(all(
                target_os = "macos",
                not(feature = "code-syntax-only"),
                not(feature = "mac-app-store")
            ))]
            debugger: super::python_debug::DebugSession::default(),
        })
    }

    fn registered(mut self, saved: SavedProject) -> Self {
        self.info.saved_project_id = Some(saved.id);
        self.info.repo_key.clone_from(&saved.review_key);
        self.info.key = saved.review_key;
        self
    }

    pub(super) fn directory(&self) -> Result<Repository, String> {
        self.folder
            .open_directory(&self.root)
            .map(|(directory, _)| directory)
    }

    fn stop_watcher(&self) {
        let taken = self.watcher.lock().ok().and_then(|mut watcher| {
            watcher.closed = true;
            watcher.starting = false;
            watcher.active.take()
        });
        if let Some(active) = taken {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || drop(active));
            } else {
                drop(active);
            }
        }
    }

    fn start_watcher(self: &Arc<Self>, app: &AppHandle) {
        {
            let Ok(mut slot) = self.watcher.lock() else {
                return;
            };
            if slot.closed || slot.starting || slot.active.is_some() {
                return;
            }
            slot.starting = true;
        }
        let project = Arc::clone(self);
        let app = app.clone();
        tokio::spawn(async move {
            let project_for_start = Arc::clone(&project);
            let started = tokio::task::spawn_blocking(move || {
                let git_dirs = if matches!(project_for_start.info.git, GitState::Folder) {
                    (None, None)
                } else if let Ok(directory) = project_for_start.directory()
                    && let Ok(repo) = open_git(&directory, &project_for_start.root)
                {
                    (
                        Some(repo.path().to_path_buf()),
                        Some(repo.commondir().to_path_buf()),
                    )
                } else {
                    (None, None)
                };
                project_for_start
                    .file_index
                    .set_common_dir(git_dirs.1.clone());
                project_for_start.file_index.warm_up();
                super::watcher::WorkspaceWatcher::start(
                    project_for_start.info.id,
                    &project_for_start.root,
                    git_dirs.0,
                    git_dirs.1,
                    Arc::clone(&project_for_start.file_index),
                    app,
                )
            })
            .await
            .ok()
            .flatten();

            let stale = {
                let Ok(mut slot) = project.watcher.lock() else {
                    return;
                };
                slot.starting = false;
                if slot.closed || slot.active.is_some() {
                    started
                } else {
                    slot.active = started;
                    None
                }
            };
            if let Some(unused) = stale {
                let _ = tokio::task::spawn_blocking(move || drop(unused)).await;
            }
        });
    }

    fn resume_language_services(self: &Arc<Self>, app: &AppHandle) {
        if !self
            .languages
            .lock()
            .is_ok_and(|languages| languages.definitions.is_enabled())
        {
            return;
        }
        let app_state = app.state::<AppState>();
        let store = app_state.store.clone();
        let offline_rx = app_state.subscribe_offline();
        let project = Arc::clone(self);
        tokio::spawn(async move {
            let _ = project
                .language_access(&store, Some(offline_rx), false)
                .await;
        });
    }

    async fn language_access(
        self: &Arc<Self>,
        store: &LocalSnapshotStore,
        offline_rx: Option<tokio::sync::watch::Receiver<bool>>,
        authorizing: bool,
    ) -> Result<Option<Arc<Definitions>>, String> {
        if cfg!(feature = "mac-app-store") {
            let languages = self.languages.lock().map_err(|_| UNAVAILABLE)?;
            if languages.closed {
                return Err(STALE.into());
            }
            return Ok(Some(Arc::clone(&languages.definitions)));
        }
        let offline = effective_settings(store, None)
            .await?
            .app
            .privacy
            .offline_mode;
        let mut languages = self.languages.lock().map_err(|_| UNAVAILABLE)?;
        if languages.closed {
            return Err(STALE.into());
        }
        if offline {
            if languages.watch.is_some() {
                languages.stop();
            }
            return Ok(None);
        }
        let definitions = Arc::clone(&languages.definitions);
        if languages.watch.is_none() && (authorizing || definitions.is_enabled()) {
            let project = Arc::downgrade(self);
            let store = store.clone();
            let watched = Arc::downgrade(&definitions);
            languages.watch = Some(tokio::spawn(async move {
                if let Some(mut rx) = offline_rx {
                    if rx.wait_for(|offline| *offline).await.is_err() {
                        return;
                    }
                } else {
                    loop {
                        tokio::time::sleep(Duration::from_secs(1)).await;
                        if effective_settings(&store, None)
                            .await
                            .is_ok_and(|settings| !settings.app.privacy.offline_mode)
                        {
                            continue;
                        }
                        break;
                    }
                }
                if let Some(project) = project.upgrade()
                    && let Ok(mut languages) = project.languages.lock()
                    && std::sync::Weak::ptr_eq(&watched, &Arc::downgrade(&languages.definitions))
                {
                    languages.stop();
                }
            }));
        }
        drop(languages);
        self.start_language_services(&definitions);
        Ok(Some(definitions))
    }

    fn start_language_services(self: &Arc<Self>, definitions: &Arc<Definitions>) {
        if !definitions.is_enabled() {
            return;
        }
        let Ok(mut languages) = self.languages.lock() else {
            return;
        };
        if languages.closed
            || languages.warmup.is_some()
            || !Arc::ptr_eq(definitions, &languages.definitions)
        {
            return;
        }
        let project = Arc::downgrade(self);
        let definitions = Arc::clone(definitions);
        languages.warmup = Some(tokio::spawn(async move {
            let sources = tokio::task::spawn_blocking(move || {
                let project = project.upgrade()?;
                let directory = project.directory().ok()?;
                let root = project.root.canonicalize().ok()?;
                let paths = project_paths(&project).ok()?.paths;
                let sources = warmup_sources(&root, &directory, paths);
                Some((root, sources))
            })
            .await
            .ok()
            .flatten();
            definitions.prewarm(sources).await;
        }));
    }

    fn refresh(&self) -> Result<Changes, String> {
        self.refresh_changes(false)
    }

    pub(super) fn git_revision(&self) -> Result<String, String> {
        let directory = self.directory()?;
        let repo = open_git(&directory, &self.root)?;
        let head = GitHead::load(&repo).map_err(|_| UNAVAILABLE)?;
        let index = repo.index().map_err(|_| UNAVAILABLE)?;
        Ok(review_index_revision(
            &review_index::revision(&index),
            &head,
        ))
    }

    fn refresh_changes(&self, use_current_head: bool) -> Result<Changes, String> {
        let directory = self.directory()?;
        if matches!(self.info.git, GitState::Unavailable)
            || (matches!(self.info.git, GitState::Folder)
                && matches!(directory.dir.symlink_metadata(".git"), Err(err) if err.kind() == ErrorKind::NotFound))
        {
            return Ok(Changes {
                files: Vec::new(),
                limited: false,
                local_limited: false,
                git: None,
                staged: Vec::new(),
                unstaged: Vec::new(),
                previous_files: None,
                previous_staged: None,
                previous_limited: false,
                branch: None,
            });
        }
        let repo = open_git(&directory, &self.root)?;
        let head = GitHead::load(&repo).map_err(|_| UNAVAILABLE)?;
        let baseline = if use_current_head {
            head.clone()
        } else {
            self.changes
                .lock()
                .map_err(|_| UNAVAILABLE)?
                .baseline
                .clone()
        };
        let index = repo.index().map_err(|_| UNAVAILABLE)?;
        let (mut staged, staged_limited, staged_count) =
            collect_staged(&repo, &index, head.commit).map_err(|_| UNAVAILABLE)?;
        let (mut unstaged, unstaged_limited) =
            collect_unstaged(&repo, &index).map_err(|_| UNAVAILABLE)?;
        let scoped_limited = staged_limited || unstaged_limited;
        for change in staged.values_mut().chain(unstaged.values_mut()) {
            change.evidence = compare_scoped(&directory, &repo, change).evidence;
        }
        let (files, limited) =
            collect_combined(&directory, &repo, head.commit).map_err(|_| UNAVAILABLE)?;
        let historical = if baseline == head {
            None
        } else {
            collect_previous_review(&directory, &repo, &index, baseline.commit).ok()
        };
        let sync_status = compute_git_sync_status(&repo, &head);
        let git = GitComparison {
            branch: head.branch(),
            head: head.commit.map(|commit| commit.to_string()),
            baseline: baseline.commit.map(|id| id.to_string()),
            baseline_changed: baseline != head,
            index_revision: review_index_revision(&review_index::revision(&index), &head),
            staged_count,
            staged_limited,
            worktrees: review_worktrees(&repo),
            upstream: sync_status.upstream,
            ahead: sync_status.ahead,
            behind: sync_status.behind,
            main_ref: sync_status.main_ref,
            behind_main: sync_status.behind_main,
            last_fetched_at_ms: sync_status.last_fetched_at_ms,
            can_sync_remote: sync_status.can_sync_remote,
            local_branches: sync_status.local_branches,
        };
        let branch = head
            .commit
            .and_then(|id| collect_branch_changes(&repo, id).ok().flatten());
        let (branch, committed) = branch.unzip();
        let result = Changes {
            files: sorted_changes(&files),
            staged: sorted_changes(&staged),
            unstaged: sorted_changes(&unstaged),
            limited: scoped_limited || limited,
            local_limited: scoped_limited,
            git: Some(git),
            previous_files: historical
                .as_ref()
                .map(|review| sorted_changes(&review.files)),
            previous_staged: historical
                .as_ref()
                .map(|review| sorted_changes(&review.staged)),
            previous_limited: historical
                .as_ref()
                .is_some_and(|review| review.limited || scoped_limited),
            branch,
        };
        let mut previous = self.changes.lock().map_err(|_| UNAVAILABLE)?;
        *previous = ReviewChanges {
            baseline,
            index_head: head,
            files,
            staged,
            unstaged,
            previous: historical,
            committed,
        };
        Ok(result)
    }

    fn change_index(&self, input: &IndexChange) -> Result<(), String> {
        self.change_index_selection(input, None)
    }

    fn change_index_selection(
        &self,
        input: &IndexChange,
        hunk_ids: Option<&[String]>,
    ) -> Result<(), String> {
        if hunk_ids.is_some() && !matches!(input.comparison, Comparison::Unstaged) {
            return Err(review_index::UNSUPPORTED.into());
        }
        let relative = review_relative_path(&input.path, false).map_err(|_| STALE)?;
        let directory = self.directory()?;
        let repo = open_git(&directory, &self.root)?;
        let (baseline, change) = {
            let state = self.changes.lock().map_err(|_| UNAVAILABLE)?;
            (
                state.index_head.clone(),
                state
                    .get(&input.path, Some(input.comparison), false)
                    .cloned()
                    .ok_or(STALE)?,
            )
        };
        if matches!(change.kind, ChangeKind::Conflict) {
            return Err("codeReviewIndexConflict".into());
        }
        if change.evidence.as_deref() != Some(&input.evidence) {
            return Err(STALE.into());
        }
        let require_current_head = || -> Result<(), String> {
            if GitHead::load(&repo).as_ref().ok() != Some(&baseline) {
                return Err(STALE.into());
            }
            Ok(())
        };
        let index = repo.index().map_err(|_| STALE)?;
        let revision = review_index::revision(&index);
        if review_index_revision(&revision, &baseline) != input.index_revision {
            return Err(STALE.into());
        }
        review_index::update(
            &repo,
            &directory,
            &revision,
            |index| {
                require_current_head()?;
                if !index_matches(index, &relative, &change) {
                    return Err(STALE.into());
                }
                let document = compare_scoped(&directory, &repo, &change);
                if document.evidence != change.evidence {
                    return Err(STALE.into());
                }
                match input.comparison {
                    Comparison::Unstaged => {
                        if let Some(ids) = hunk_ids {
                            let oid = hunks::stage(&repo, &change, &document, ids)?;
                            return review_index::set_entry(
                                index,
                                &relative,
                                Some((oid, document.worktree_mode.ok_or(STALE)?)),
                            );
                        }
                        if change.before.is_none()
                            && repo.status_should_ignore(&relative).map_err(|_| STALE)?
                        {
                            return Err(STALE.into());
                        }
                        let target = match document.after {
                            FileVersion::Text(text) => {
                                let id = review_index::blob_for_stage(&repo, &relative, &text)?;
                                Some((id, document.worktree_mode.ok_or(STALE)?))
                            }
                            FileVersion::Missing => None,
                            _ => return Err(review_index::UNSUPPORTED.into()),
                        };
                        review_index::set_entry(index, &relative, target)
                    }
                    Comparison::Staged => {
                        let target = change
                            .before
                            .map(|version| (version.id, u32::from(version.mode)));
                        if let Some(previous) = &change.previous_path {
                            review_index::set_entry(index, &relative, None)?;
                            review_index::set_entry(index, Path::new(previous), target)
                        } else {
                            review_index::set_entry(index, &relative, target)
                        }
                    }
                }
            },
            || {
                require_current_head()?;
                if matches!(input.comparison, Comparison::Unstaged)
                    && compare_scoped(&directory, &repo, &change).evidence != change.evidence
                {
                    return Err(STALE.into());
                }
                Ok(())
            },
        )
    }

    fn change_all_index(&self, comparison: Comparison, index_revision: &str) -> Result<(), String> {
        let directory = self.directory()?;
        let repo = open_git(&directory, &self.root)?;
        let head = GitHead::load(&repo).map_err(|_| STALE)?;
        let revision = review_index::revision(&repo.index().map_err(|_| UNAVAILABLE)?);
        if review_index_revision(&revision, &head) != index_revision {
            return Err(STALE.into());
        }
        review_index::update(
            &repo,
            &directory,
            &revision,
            |index| review_index::change_all(&repo, index, comparison, head.commit),
            || {
                if GitHead::load(&repo).as_ref().ok() == Some(&head) {
                    Ok(())
                } else {
                    Err(STALE.into())
                }
            },
        )
    }

    fn restore_worktree(&self, input: &RestoreChanges) -> Result<RestoreResult, String> {
        if input.files.is_empty() || input.files.len() > MAX_CHANGES {
            return Err(STALE.into());
        }
        let directory = self.directory()?;
        let repo = open_git(&directory, &self.root)?;
        let mut paths = BTreeSet::new();
        let (baseline, files) = {
            let state = self.changes.lock().map_err(|_| UNAVAILABLE)?;
            let files = input
                .files
                .iter()
                .map(|file| {
                    let path = review_relative_path(&file.path, false).map_err(|_| STALE)?;
                    let change = state.unstaged.get(&file.path).ok_or(STALE)?;
                    let supported = match change.kind {
                        ChangeKind::Added => change.before.is_none(),
                        ChangeKind::Modified | ChangeKind::Deleted => {
                            change.before.is_some_and(|blob| {
                                matches!(
                                    blob.mode,
                                    FileMode::Blob
                                        | FileMode::BlobExecutable
                                        | FileMode::BlobGroupWritable
                                )
                            })
                        }
                        _ => false,
                    };
                    if !paths.insert(&file.path)
                        || !supported
                        || change.previous_path.is_some()
                        || change.evidence.as_deref() != Some(file.evidence.as_str())
                    {
                        return Err(STALE);
                    }
                    Ok((path, change.clone()))
                })
                .collect::<Result<Vec<_>, _>>()?;
            (state.index_head.clone(), files)
        };

        let require_current_head = || -> Result<(), String> {
            if GitHead::load(&repo).as_ref().ok() != Some(&baseline) {
                return Err(STALE.into());
            }
            Ok(())
        };
        review_index::with_locked_index(&repo, &directory, |index| {
            require_current_head()?;
            if review_index_revision(&review_index::revision(index), &baseline)
                != input.index_revision
            {
                return Err(STALE.into());
            }
            let scratch = prepare_restore_checkout(&directory, &repo, index, &files)?;
            let staged = Dir::open_ambient_dir(scratch.path(), ambient_authority())
                .map_err(|_| UNAVAILABLE)?;
            for (restored, (path, change)) in files.iter().enumerate() {
                let added = matches!(change.kind, ChangeKind::Added);
                let validate = || {
                    require_current_head()?;
                    if compare_scoped(&directory, &repo, change).evidence != change.evidence
                        || (added && repo.status_should_ignore(path).unwrap_or(true))
                    {
                        return Err(STALE.into());
                    }
                    Ok(())
                };
                let result = if added {
                    review_index::remove_untracked_file(&directory.dir, path, validate)
                } else {
                    review_index::install_restored_file(
                        &directory.dir,
                        &staged,
                        path,
                        matches!(change.kind, ChangeKind::Deleted),
                        validate,
                    )
                };
                if let Err(error) = result {
                    return if restored == 0 {
                        Err(error)
                    } else {
                        Ok(RestoreResult { restored })
                    };
                }
            }
            Ok(RestoreResult {
                restored: files.len(),
            })
        })
    }

    fn read_branch_file(&self, path: &str) -> Result<Document, String> {
        let directory = self.directory()?;
        let repo = open_git(&directory, &self.root)?;
        let state = self.changes.lock().map_err(|_| UNAVAILABLE)?;
        let review = state.committed.as_ref().ok_or(STALE)?;
        let head = GitHead::load(&repo)
            .map_err(|_| STALE)?
            .commit
            .ok_or(STALE)?;
        if head != review.head
            || branch_base(&repo, head).as_ref() != Some(&(review.target.clone(), review.base))
        {
            return Err(STALE.into());
        }
        let change = review.files.get(path).cloned().ok_or(STALE)?;
        drop(state);
        let executable_changed_to = match (
            change.before.map(|blob| blob.mode),
            change.index.map(|blob| blob.mode),
        ) {
            (Some(FileMode::Blob), Some(FileMode::BlobExecutable)) => Some(true),
            (Some(FileMode::BlobExecutable), Some(FileMode::Blob)) => Some(false),
            _ => None,
        };
        Ok(Document {
            stage_hunks: None,
            edit_version: None,
            before: Some(read_blob(&repo, change.before)),
            after: read_blob(&repo, change.index),
            evidence: change.evidence,
            index_only: false,
            executable_changed_to,
            worktree_mode: None,
        })
    }

    #[cfg(all(test, not(feature = "mac-app-store")))]
    fn read(&self, path: &str, compare_file: bool) -> Result<Document, String> {
        self.read_comparison(path, compare_file, None)
    }

    #[cfg(all(not(feature = "mac-app-store"), any(target_os = "macos", test)))]
    pub(super) fn read_comparison(
        &self,
        path: &str,
        compare_file: bool,
        comparison: Option<Comparison>,
    ) -> Result<Document, String> {
        self.read_review_file(path, compare_file, comparison, false)
    }

    fn read_review_file(
        &self,
        path: &str,
        compare_file: bool,
        comparison: Option<Comparison>,
        previous: bool,
    ) -> Result<Document, String> {
        let relative = review_relative_path(path, false).map_err(|_| UNAVAILABLE)?;
        let directory = self.directory()?;
        if compare_file {
            let (change, head) = {
                let changes = self.changes.lock().map_err(|_| UNAVAILABLE)?;
                if previous && changes.previous.is_none() {
                    return Err(STALE.into());
                }
                (
                    changes
                        .get(path, comparison, previous)
                        .cloned()
                        .ok_or(STALE)?,
                    changes.index_head.clone(),
                )
            };
            let repo = open_git(&directory, &self.root)?;
            if !previous && GitHead::load(&repo).as_ref().ok() != Some(&head) {
                return Err(STALE.into());
            }
            let mut document = if comparison.is_some() {
                let index = repo.index().map_err(|_| STALE)?;
                if !index_matches(&index, &relative, &change) {
                    return Err(STALE.into());
                }
                compare_scoped(&directory, &repo, &change)
            } else {
                compare(&directory, &repo, &change)
            };
            if comparison.is_none() && document.index_only {
                let index = repo.index().map_err(|_| STALE)?;
                let current = index
                    .get_path(&relative, 0)
                    .map(|entry| (entry.id, entry.mode));
                if current
                    != change
                        .index
                        .map(|version| (version.id, u32::from(version.mode)))
                {
                    return Err(STALE.into());
                }
            }
            if document.evidence != change.evidence {
                return Err(STALE.into());
            }
            if !previous && matches!(comparison, Some(Comparison::Unstaged)) {
                document.stage_hunks =
                    Some(hunks::preview(&repo, &change, &document).unwrap_or_default());
            }
            return Ok(document);
        }
        let (after, edit_version) = read_source(&directory, &relative);
        Ok(Document {
            stage_hunks: None,
            edit_version,
            before: None,
            after,
            evidence: None,
            index_only: false,
            executable_changed_to: None,
            worktree_mode: None,
        })
    }
}

pub(super) fn open_git(directory: &Repository, root: &Path) -> Result<git2::Repository, String> {
    let marker = directory
        .dir
        .symlink_metadata(".git")
        .map_err(|_| UNAVAILABLE)?;
    if !marker.is_dir() && !marker.is_file() {
        return Err(UNAVAILABLE.into());
    }
    let repo = git2::Repository::open_ext(root, RepositoryOpenFlags::NO_SEARCH, &[] as &[&OsStr])
        .map_err(|_| UNAVAILABLE)?;
    let expected = root.canonicalize().map_err(|_| UNAVAILABLE)?;
    if repo
        .workdir()
        .and_then(|workdir| workdir.canonicalize().ok())
        .as_ref()
        != Some(&expected)
    {
        return Err(UNAVAILABLE.into());
    }
    Ok(repo)
}

pub(crate) fn open_agent_checkout(root: &Path) -> Result<git2::Repository, String> {
    let (directory, _) = Repository::open_directory(root, None)?;
    open_git(&directory, root)
}

type ChangeMap = BTreeMap<String, Change>;

fn sorted_changes(map: &ChangeMap) -> Vec<Change> {
    let mut items: Vec<Change> = map.values().cloned().collect();
    items.sort_unstable_by(|a, b| compare_relative_paths(&a.path, &b.path));
    items
}

fn review_index_revision(index_revision: &str, head: &GitHead) -> String {
    format!(
        "{}:{}:{}",
        index_revision,
        head.branch_ref.as_deref().unwrap_or_default(),
        head.commit.map(|id| id.to_string()).unwrap_or_default()
    )
}

struct GitSyncStatus {
    upstream: Option<String>,
    ahead: usize,
    behind: usize,
    main_ref: Option<String>,
    behind_main: usize,
    last_fetched_at_ms: Option<u64>,
    can_sync_remote: bool,
    local_branches: Vec<String>,
}

fn default_remote_name(repo: &git2::Repository) -> Option<String> {
    if repo.find_remote("origin").is_ok()
        || repo.find_reference("refs/remotes/origin/HEAD").is_ok()
        || repo.find_reference("refs/remotes/origin/main").is_ok()
        || repo.find_reference("refs/remotes/origin/master").is_ok()
    {
        return Some("origin".to_owned());
    }
    repo.remotes().ok().and_then(|remotes| {
        remotes
            .iter()
            .flatten()
            .flatten()
            .next()
            .map(ToOwned::to_owned)
    })
}

fn resolve_branch_upstream(repo: &git2::Repository, branch_name: &str) -> Option<(String, Oid)> {
    if let Ok(branch) = repo.find_branch(branch_name, git2::BranchType::Local)
        && let Ok(upstream) = branch.upstream()
        && let Ok(full_name) = upstream.get().name()
        && let Some(label) = full_name.strip_prefix("refs/remotes/")
        && let Ok(commit) = upstream.get().peel_to_commit()
    {
        return Some((label.to_owned(), commit.id()));
    }
    if let Some(remote) = default_remote_name(repo) {
        let fallback_ref = format!("refs/remotes/{remote}/{branch_name}");
        if let Ok(reference) = repo.find_reference(&fallback_ref)
            && let Ok(commit) = reference.peel_to_commit()
        {
            return Some((format!("{remote}/{branch_name}"), commit.id()));
        }
    }
    None
}

fn worktree_ahead_behind(repo: &git2::Repository, head: &GitHead) -> (usize, usize) {
    let Some(head_oid) = head.commit else {
        return (0, 0);
    };
    let Some(branch_name) = head.branch() else {
        return (0, 0);
    };
    let Some((_, upstream_oid)) = resolve_branch_upstream(repo, &branch_name) else {
        return (0, 0);
    };
    repo.graph_ahead_behind(head_oid, upstream_oid)
        .unwrap_or((0, 0))
}

fn resolve_default_main_target(repo: &git2::Repository) -> Option<(String, Oid)> {
    let remote = default_remote_name(repo);
    let remote_prefix = remote.as_deref().map(|r| format!("refs/remotes/{r}/"));
    let default = remote
        .as_deref()
        .and_then(|r| repo.find_reference(&format!("refs/remotes/{r}/HEAD")).ok());
    let target = default
        .as_ref()
        .and_then(|reference| reference.symbolic_target().ok().flatten());
    let resolve = |name: &str| {
        repo.find_reference(name)
            .ok()?
            .peel_to_commit()
            .ok()
            .map(|commit| (name.to_owned(), commit.id()))
    };
    let unambiguous = |prefix: &str| match (
        resolve(&format!("{prefix}main")),
        resolve(&format!("{prefix}master")),
    ) {
        (Some(branch), None) | (None, Some(branch)) => Some(branch),
        _ => None,
    };
    let from_target = target.and_then(|t| {
        resolve(t).or_else(|| {
            let prefix = remote_prefix.as_deref()?;
            let branch = t.strip_prefix(prefix)?;
            resolve(&format!("refs/heads/{branch}"))
        })
    });
    let (reference, target_commit) = from_target
        .or_else(|| remote_prefix.as_deref().and_then(unambiguous))
        .or_else(|| unambiguous("refs/heads/"))?;
    let label = reference
        .strip_prefix("refs/remotes/")
        .or_else(|| reference.strip_prefix("refs/heads/"))?;
    Some((label.to_owned(), target_commit))
}

fn list_local_branches(repo: &git2::Repository, current_branch: Option<&str>) -> Vec<String> {
    let Ok(iter) = repo.branches(Some(git2::BranchType::Local)) else {
        return Vec::new();
    };
    let mut names: Vec<String> = iter
        .filter_map(std::result::Result::ok)
        .filter_map(|(branch, _)| branch.name().ok().flatten().map(ToOwned::to_owned))
        .collect();
    names.sort_by(|left, right| {
        let rank = |name: &str| -> u8 {
            if Some(name) == current_branch {
                0
            } else if name == "main" || name == "master" {
                1
            } else {
                2
            }
        };
        rank(left).cmp(&rank(right)).then_with(|| left.cmp(right))
    });
    names.truncate(64);
    names
}

fn compute_git_sync_status(repo: &git2::Repository, head: &GitHead) -> GitSyncStatus {
    let branch_name = head.branch();
    let (upstream, ahead, behind) = match (head.commit, branch_name.as_deref()) {
        (Some(head_oid), Some(name)) => {
            if let Some((up_name, up_oid)) = resolve_branch_upstream(repo, name) {
                let (a, b) = repo.graph_ahead_behind(head_oid, up_oid).unwrap_or((0, 0));
                (Some(up_name), a, b)
            } else {
                (None, 0, 0)
            }
        }
        _ => (None, 0, 0),
    };
    let (main_ref, behind_main) = match (head.commit, resolve_default_main_target(repo)) {
        (Some(head_oid), Some((label, main_oid))) => {
            let (_, behind_count) = repo
                .graph_ahead_behind(head_oid, main_oid)
                .unwrap_or((0, 0));
            (Some(label), behind_count)
        }
        (_, Some((label, _))) => (Some(label), 0),
        _ => (None, 0),
    };
    let fetch_head_mtime = |dir: &std::path::Path| {
        std::fs::metadata(dir.join("FETCH_HEAD"))
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|ts| ts.duration_since(std::time::UNIX_EPOCH).ok())
            .and_then(|dur| u64::try_from(dur.as_millis()).ok())
    };
    let last_fetched_at_ms = fetch_head_mtime(repo.path())
        .into_iter()
        .chain(fetch_head_mtime(repo.commondir()))
        .max();
    #[cfg(feature = "mac-app-store")]
    let can_sync_remote = false;
    #[cfg(not(feature = "mac-app-store"))]
    let can_sync_remote = repo.remotes().is_ok_and(|remotes| !remotes.is_empty());
    let local_branches = list_local_branches(repo, branch_name.as_deref());
    GitSyncStatus {
        upstream,
        ahead,
        behind,
        main_ref,
        behind_main,
        last_fetched_at_ms,
        can_sync_remote,
        local_branches,
    }
}

fn review_worktrees(repo: &git2::Repository) -> Vec<ReviewWorktree> {
    collect_review_worktrees(repo, true)
}

/// Worktree enumeration for authorization/binding checks. Skips the per-worktree ahead/behind
/// commit-graph walk, which is only needed for display.
#[cfg(not(feature = "mac-app-store"))]
fn review_worktrees_for_binding(repo: &git2::Repository) -> Vec<ReviewWorktree> {
    collect_review_worktrees(repo, false)
}

fn collect_review_worktrees(
    repo: &git2::Repository,
    compute_ahead_behind: bool,
) -> Vec<ReviewWorktree> {
    let Some(current) = repo.workdir().and_then(|path| path.canonicalize().ok()) else {
        return Vec::new();
    };
    let Some(common) = repo.commondir().canonicalize().ok() else {
        return Vec::new();
    };
    let item = |candidate: &git2::Repository| -> Option<ReviewWorktree> {
        let path = candidate.workdir()?.canonicalize().ok()?;
        if candidate.commondir().canonicalize().ok()? != common {
            return None;
        }
        let head = GitHead::load(candidate).ok()?;
        let (ahead, behind) = if compute_ahead_behind {
            worktree_ahead_behind(candidate, &head)
        } else {
            Default::default()
        };
        Some(ReviewWorktree {
            path: path.to_str()?.to_owned(),
            name: path.file_name()?.to_string_lossy().into_owned(),
            branch: head.branch(),
            head: head.commit.map(|id| id.to_string()),
            primary: !candidate.is_worktree(),
            current: path == current,
            ahead,
            behind,
        })
    };
    let mut entries = item(repo).into_iter().collect::<Vec<_>>();
    let other = |root: &Path| -> Option<ReviewWorktree> {
        let root = root.canonicalize().ok()?;
        if root == current {
            return None;
        }
        let (directory, _) = Repository::open_directory(&root, None).ok()?;
        item(&open_git(&directory, &root).ok()?)
    };
    if repo.is_worktree()
        && let Ok(primary) = git2::Repository::open(&common)
        && let Some(entry) = primary.workdir().and_then(other)
    {
        entries.push(entry);
    }
    if let Ok(names) = repo.worktrees() {
        for name in names.iter().filter_map(|name| name.ok().flatten()) {
            if let Ok(worktree) = repo.find_worktree(name)
                && worktree.validate().is_ok()
                && let Some(entry) = other(worktree.path())
            {
                entries.push(entry);
            }
        }
    }
    entries.sort_by(|left, right| {
        right
            .primary
            .cmp(&left.primary)
            .then_with(|| left.name.cmp(&right.name))
            .then_with(|| left.path.cmp(&right.path))
    });
    entries.dedup_by(|left, right| left.path == right.path);
    entries
}

fn branch_base(repo: &git2::Repository, head: Oid) -> Option<(String, Oid)> {
    let (target, target_commit) = resolve_default_main_target(repo)?;
    Some((target, repo.merge_base(head, target_commit).ok()?))
}

fn collect_branch_changes(
    repo: &git2::Repository,
    head: Oid,
) -> Result<Option<(BranchChanges, CommittedReview)>, git2::Error> {
    let Some((target, base)) = branch_base(repo, head) else {
        return Ok(None);
    };
    let before = repo.find_commit(base)?.tree()?;
    let after = repo.find_commit(head)?.tree()?;
    let mut diff = repo.diff_tree_to_tree(
        Some(&before),
        Some(&after),
        Some(
            DiffOptions::new()
                .ignore_submodules(true)
                .skip_binary_check(true),
        ),
    )?;
    if diff.deltas().len() <= MAX_CHANGES {
        diff.find_similar(Some(DiffFindOptions::new().renames(true).rename_limit(100)))?;
    }
    let (mut files, limited) = change_list(&diff, true);
    for change in files.values_mut() {
        change.staged = false;
        change.index_only = false;
        let stamp = |blob: Option<BlobVersion>| {
            blob.map(|blob| (blob.id.to_string(), u32::from(blob.mode)))
        };
        let mut hash = Sha256::new();
        hash.update(format!(
            "{:?}",
            (
                &change.path,
                &change.previous_path,
                stamp(change.before),
                stamp(change.index)
            )
        ));
        change.evidence = Some(format!("{:x}", hash.finalize()));
    }
    let mut sorted_files: Vec<Change> = files.values().cloned().collect();
    sorted_files.sort_unstable_by(|a, b| compare_relative_paths(&a.path, &b.path));
    Ok(Some((
        BranchChanges {
            target: target.clone(),
            base: base.to_string(),
            head: head.to_string(),
            files: sorted_files,
            limited,
        },
        CommittedReview {
            head,
            base,
            target,
            files,
        },
    )))
}

fn collect_staged(
    repo: &git2::Repository,
    index: &git2::Index,
    baseline: Option<Oid>,
) -> Result<(ChangeMap, bool, usize), git2::Error> {
    let tree = baseline
        .map(|id| repo.find_commit(id).and_then(|commit| commit.tree()))
        .transpose()?;
    let mut options = DiffOptions::new();
    // Git commits the entire index, including entries the review list cannot display.
    options.ignore_submodules(false).skip_binary_check(true);
    let mut staged = repo.diff_tree_to_index(tree.as_ref(), Some(index), Some(&mut options))?;
    if staged.deltas().len() <= MAX_CHANGES {
        staged.find_similar(Some(DiffFindOptions::new().renames(true).rename_limit(100)))?;
    }
    let total = staged.deltas().len();
    let (mut staged, limited) = change_list(&staged, true);
    staged.retain(|_, change| {
        ![change.before, change.index]
            .into_iter()
            .flatten()
            .any(|entry| entry.mode == FileMode::Commit)
    });
    for change in staged.values_mut() {
        change.comparison = Some(Comparison::Staged);
    }
    let incomplete = limited || staged.len() != total;
    Ok((staged, incomplete, total))
}

pub(super) fn verify_commit_scope(
    repo: &git2::Repository,
    index: &git2::Index,
    expected: &str,
) -> Result<(Option<String>, Option<Oid>), String> {
    let head = GitHead::load(repo).map_err(|_| STALE)?;
    if review_index_revision(&review_index::revision(index), &head) != expected {
        return Err(STALE.into());
    }
    let (_, limited, _) = collect_staged(repo, index, head.commit).map_err(|_| UNAVAILABLE)?;
    if limited {
        return Err("git_commit_incomplete::Some staged entries are hidden. Review the full index in Terminal.".into());
    }
    Ok((head.branch(), head.commit))
}

fn collect_unstaged(
    repo: &git2::Repository,
    index: &git2::Index,
) -> Result<(ChangeMap, bool), git2::Error> {
    let mut options = DiffOptions::new();
    options.ignore_submodules(true).skip_binary_check(true);
    let unstaged = repo.diff_index_to_workdir(
        Some(index),
        Some(options.include_untracked(true).recurse_untracked_dirs(true)),
    )?;
    let (mut unstaged, unstaged_limited) = change_list(&unstaged, false);
    for change in unstaged.values_mut() {
        change.comparison = Some(Comparison::Unstaged);
    }
    Ok((unstaged, unstaged_limited))
}

fn prepare_restore_checkout(
    directory: &Repository,
    repo: &git2::Repository,
    index: &mut git2::Index,
    files: &[(PathBuf, Change)],
) -> Result<tempfile::TempDir, String> {
    let scratch = tempfile::tempdir().map_err(|_| UNAVAILABLE)?;
    let mut checkout = git2::build::CheckoutBuilder::new();
    checkout
        .force()
        .update_index(false)
        .refresh(false)
        .skip_unmerged(true)
        .disable_pathspec_match(true)
        .target_dir(scratch.path());
    let mut has_checkout_paths = false;
    for (path, change) in files {
        if !index_matches(index, path, change)
            || compare_scoped(directory, repo, change).evidence != change.evidence
        {
            return Err(STALE.into());
        }
        if matches!(change.kind, ChangeKind::Added) {
            if repo.status_should_ignore(path).unwrap_or(true) {
                return Err(STALE.into());
            }
        } else {
            review_index::require_supported_filters(repo, path)?;
            checkout.path(&change.path);
            has_checkout_paths = true;
        }
    }
    // Let Git apply its line-ending and file mode rules in scratch space.
    if has_checkout_paths {
        repo.checkout_index(Some(index), Some(&mut checkout))
            .map_err(|_| "codeReviewRestoreFailed")?;
    }
    Ok(scratch)
}

fn index_matches(index: &git2::Index, path: &Path, change: &Change) -> bool {
    let is_conflict = |path: &Path| (1..=3).any(|stage| index.get_path(path, stage).is_some());
    if matches!(change.kind, ChangeKind::Conflict) {
        return is_conflict(path);
    }
    let expected = if change.index_only {
        change.index
    } else {
        change.before
    };
    !is_conflict(path)
        && index.get_path(path, 0).map(|entry| (entry.id, entry.mode))
            == expected.map(|version| (version.id, u32::from(version.mode)))
        && change.previous_path.as_ref().is_none_or(|old| {
            let old = Path::new(old);
            !is_conflict(old) && index.get_path(old, 0).is_none()
        })
}

fn compare_scoped(directory: &Repository, repo: &git2::Repository, change: &Change) -> Document {
    let before = read_blob(repo, change.before);
    let (after, mode) = if change.index_only {
        (
            read_blob(repo, change.index),
            change.index.map(|blob| u32::from(blob.mode)),
        )
    } else {
        let path = Path::new(&change.path);
        let after = read_worktree(directory, path);
        let mode = if matches!(after, FileVersion::Text(_)) {
            review_index::worktree_mode(
                repo,
                directory,
                path,
                change.before.map(|blob| u32::from(blob.mode)),
            )
            .ok()
        } else {
            None
        };
        (after, mode)
    };
    let before_mode = change.before.map(|blob| u32::from(blob.mode));
    let executable_changed_to = match (before_mode, mode) {
        (Some(0o100_644 | 0o100_664), Some(0o100_755)) => Some(true),
        (Some(0o100_755), Some(0o100_644 | 0o100_664)) => Some(false),
        _ => None,
    };
    let evidence = if matches!(change.kind, ChangeKind::Conflict)
        || (matches!(after, FileVersion::Text(_)) && mode.is_none())
    {
        None
    } else {
        file_evidence(change, &before, &after, false).map(|evidence| {
            let mut hash = Sha256::new();
            hash.update(evidence);
            hash.update(before_mode.unwrap_or(0).to_le_bytes());
            hash.update(mode.unwrap_or(0).to_le_bytes());
            format!("{:x}", hash.finalize())
        })
    };
    Document {
        stage_hunks: None,
        edit_version: None,
        before: Some(before),
        after,
        evidence,
        index_only: change.index_only,
        executable_changed_to,
        worktree_mode: mode,
    }
}

fn collect_changes(
    repo: &git2::Repository,
    baseline: Option<Oid>,
) -> Result<(BTreeMap<String, Change>, bool), git2::Error> {
    let tree = baseline
        .map(|id| repo.find_commit(id).and_then(|commit| commit.tree()))
        .transpose()?;
    let mut options = DiffOptions::new();
    options.ignore_submodules(true).skip_binary_check(true);
    let mut index = repo.diff_tree_to_index(tree.as_ref(), None, Some(&mut options))?;
    if index.deltas().len() <= MAX_CHANGES {
        index.find_similar(Some(DiffFindOptions::new().renames(true).rename_limit(100)))?;
    }
    let worktree = repo.diff_tree_to_workdir_with_index(
        tree.as_ref(),
        Some(options.include_untracked(true).recurse_untracked_dirs(true)),
    )?;
    let (mut files, mut limited) = change_list(&worktree, false);
    let (staged, limited_index) = change_list(&index, true);
    limited |= limited_index;
    for (path, change) in staged {
        if files.contains_key(&path) {
            let old = change.previous_path.as_ref().filter(|previous| {
                files
                    .get(*previous)
                    .is_some_and(|entry| matches!(entry.kind, ChangeKind::Deleted))
            });
            let renamed = old.is_some_and(|previous| files.remove(previous).is_some());
            if let Some(current) = files.get_mut(&path) {
                current.staged = true;
                current.index = change.index;
                if renamed {
                    current.previous_path = change.previous_path;
                    current.before = change.before;
                    current.kind = ChangeKind::Renamed;
                }
            }
        } else if files.len() < MAX_CHANGES {
            files.insert(path, change);
        } else {
            limited = true;
        }
    }
    Ok((files, limited))
}

fn collect_combined(
    directory: &Repository,
    repo: &git2::Repository,
    base: Option<Oid>,
) -> Result<(ChangeMap, bool), git2::Error> {
    let (mut files, limited) = collect_changes(repo, base)?;
    for change in files.values_mut() {
        change.evidence = compare(directory, repo, change).evidence;
    }
    Ok((files, limited))
}

fn collect_previous_review(
    directory: &Repository,
    repo: &git2::Repository,
    index: &git2::Index,
    base: Option<Oid>,
) -> Result<PreviousReview, git2::Error> {
    let (files, limited) = collect_combined(directory, repo, base)?;
    let (mut staged, staged_limited, _) = collect_staged(repo, index, base)?;
    for change in staged.values_mut() {
        change.evidence = compare_scoped(directory, repo, change).evidence;
    }
    Ok(PreviousReview {
        files,
        staged,
        limited: limited || staged_limited,
    })
}

fn change_list(diff: &Diff<'_>, index_only: bool) -> (BTreeMap<String, Change>, bool) {
    let mut files = BTreeMap::new();
    let mut limited = false;
    for delta in diff.deltas() {
        let kind = match delta.status() {
            Delta::Added | Delta::Untracked => ChangeKind::Added,
            Delta::Deleted => ChangeKind::Deleted,
            Delta::Renamed => ChangeKind::Renamed,
            Delta::Conflicted => ChangeKind::Conflict,
            _ => ChangeKind::Modified,
        };
        let before = delta.old_file();
        let after = delta.new_file();
        let Some(path) = after
            .path_bytes()
            .or_else(|| before.path_bytes())
            .and_then(|path| std::str::from_utf8(path).ok())
            .filter(|path| review_relative_path(path, false).is_ok())
        else {
            limited = true;
            continue;
        };
        let previous_path = before
            .path_bytes()
            .and_then(|path| std::str::from_utf8(path).ok())
            .filter(|old| *old != path && review_relative_path(old, false).is_ok())
            .map(str::to_owned);
        let blob = |file: git2::DiffFile<'_>| {
            (!file.id().is_zero()).then(|| BlobVersion {
                id: file.id(),
                mode: file.mode(),
            })
        };
        if files.len() == MAX_CHANGES {
            limited = true;
            break;
        }
        files.insert(
            path.to_owned(),
            Change {
                path: path.to_owned(),
                previous_path,
                kind,
                staged: index_only,
                index_only,
                evidence: None,
                comparison: None,
                before: blob(before),
                index: if index_only { blob(after) } else { None },
            },
        );
    }
    (files, limited)
}

fn compare(directory: &Repository, repo: &git2::Repository, change: &Change) -> Document {
    let before = read_blob(repo, change.before);
    let worktree = read_worktree(directory, Path::new(&change.path));
    let index = change.staged.then(|| read_blob(repo, change.index));
    let index_only = change.index_only
        || (same_version(&before, &worktree)
            && index
                .as_ref()
                .is_some_and(|index| !same_version(&before, index)));
    let after = if index_only {
        index.unwrap_or(FileVersion::Unreadable)
    } else {
        worktree
    };
    let evidence = file_evidence(change, &before, &after, index_only);
    Document {
        stage_hunks: None,
        edit_version: None,
        before: Some(before),
        after,
        evidence,
        index_only,
        executable_changed_to: None,
        worktree_mode: None,
    }
}

fn same_version(before: &FileVersion, after: &FileVersion) -> bool {
    match (before, after) {
        (FileVersion::Text(before), FileVersion::Text(after)) => before == after,
        (FileVersion::Missing, FileVersion::Missing) => true,
        _ => false,
    }
}

fn file_evidence(
    change: &Change,
    before: &FileVersion,
    after: &FileVersion,
    index_only: bool,
) -> Option<String> {
    let mut digest = Sha256::new();
    digest.update(serde_json::to_vec(&(change.kind, &change.previous_path, index_only)).ok()?);
    for version in [before, after] {
        match version {
            FileVersion::Text(text) => {
                digest.update([1]);
                digest.update(Sha256::digest(text.as_bytes()));
            }
            FileVersion::Missing => digest.update([0]),
            _ => return None,
        }
    }
    Some(format!("{:x}", digest.finalize()))
}

fn read_blob(repo: &git2::Repository, version: Option<BlobVersion>) -> FileVersion {
    let Some(version) = version else {
        return FileVersion::Missing;
    };
    if !matches!(
        version.mode,
        FileMode::Blob | FileMode::BlobExecutable | FileMode::BlobGroupWritable
    ) {
        return FileVersion::Unreadable;
    }
    match repo.odb().and_then(|odb| odb.read_header(version.id)) {
        Ok((size, _)) if size as u64 > MAX_FILE_BYTES => return FileVersion::TooLarge,
        Err(_) => return FileVersion::Unreadable,
        _ => {}
    }
    let Ok(blob) = repo.find_blob(version.id) else {
        return FileVersion::Unreadable;
    };
    match std::str::from_utf8(blob.content()) {
        _ if blob.content().contains(&0) => FileVersion::Binary,
        Ok(text) => FileVersion::Text(text.into()),
        Err(_) => FileVersion::Encoding,
    }
}

fn read_source(directory: &Repository, path: &Path) -> (FileVersion, Option<String>) {
    let read = || -> std::io::Result<_> {
        let parent = open_nested_directory(
            &directory.dir,
            path.parent().ok_or(ErrorKind::InvalidInput)?,
        )?;
        let name = Path::new(path.file_name().ok_or(ErrorKind::InvalidInput)?);
        let (file, meta) =
            super::files::open_regular_file_nofollow(&parent, name, crate::text_file::MAX_TEXT)?;
        let mut text = String::with_capacity(usize::try_from(meta.len()).unwrap_or_default());
        file.take(crate::text_file::MAX_TEXT + 1)
            .read_to_string(&mut text)?;
        if text.len() as u64 > crate::text_file::MAX_TEXT {
            return Err(ErrorKind::FileTooLarge.into());
        }
        Ok((text, meta))
    };
    match read() {
        Ok((text, _)) if text.contains('\0') => (FileVersion::Binary, None),
        Ok((text, meta)) => {
            let version = if meta.len() <= MAX_FILE_BYTES && text.len() as u64 <= MAX_FILE_BYTES {
                super::edit::version(&meta, &text)
            } else {
                None
            };
            (FileVersion::Text(text), version)
        }
        Err(err) => (worktree_read_error(err.kind()), None),
    }
}

pub(super) fn read_worktree(directory: &Repository, path: &Path) -> FileVersion {
    match read_nested(&directory.dir, path, MAX_FILE_BYTES) {
        Ok(text) if text.contains('\0') => FileVersion::Binary,
        Ok(text) => FileVersion::Text(text),
        Err(err) => worktree_read_error(err.kind()),
    }
}

fn worktree_read_error(kind: ErrorKind) -> FileVersion {
    match kind {
        ErrorKind::NotFound => FileVersion::Missing,
        ErrorKind::FileTooLarge => FileVersion::TooLarge,
        ErrorKind::InvalidData => FileVersion::Encoding,
        _ => FileVersion::Unreadable,
    }
}

#[tauri::command]
pub(crate) async fn choose_code_review_project(
    app: AppHandle,
    relocate_id: Option<Uuid>,
) -> Result<Option<ProjectInfo>, String> {
    let current = app
        .state::<ReviewState>()
        .current()?
        .map(|project| project.root.clone());
    let Some(root) =
        pick_workspace_path_from(app.clone(), SelectionKind::CodeReviewFolder, current).await?
    else {
        return Ok(None);
    };
    register_chosen_project(app, root, relocate_id)
        .await
        .map(Some)
}

pub(crate) async fn register_chosen_project(
    app: AppHandle,
    root: String,
    relocate_id: Option<Uuid>,
) -> Result<ProjectInfo, String> {
    let project = with_project_catalog(app.clone(), move |state, file, mut catalog| {
        let project = Project::open(PathBuf::from(root))?;
        let saved = catalog.register(
            &project.root,
            &project.folder,
            &project.info.key,
            relocate_id,
        )?;
        catalog.save(file)?;
        let mut session = state.0.lock().map_err(|_| UNAVAILABLE)?;
        Ok(session.activate(project.registered(saved)))
    })
    .await?;
    project.resume_language_services(&app);
    project.start_watcher(&app);
    Ok(project.info.clone())
}

/// Register only the managed checkout returned by the user's create-and-authorize action.
#[cfg(not(feature = "mac-app-store"))]
pub(super) async fn register_created_task_checkout(
    app: AppHandle,
    current: Arc<Project>,
    path: PathBuf,
) -> Result<(), String> {
    with_project_catalog(app, move |_, file, mut catalog| {
        register_task_checkout(&current, path, &mut catalog)?;
        catalog.save(file)
    })
    .await
}

#[cfg(not(feature = "mac-app-store"))]
pub(crate) async fn register_registered_project_task_checkout(
    app: AppHandle,
    project_root: PathBuf,
    repo_key: String,
    worktree_path: PathBuf,
) -> Result<(), String> {
    with_project_catalog(app, move |_, file, mut catalog| {
        let project = Project::open(project_root)?;
        if catalog
            .review_key(&project.root, &project.folder)
            .is_none_or(|key| key != repo_key)
        {
            return Err(UNAVAILABLE.into());
        }
        let repo = open_git(&project.directory()?, &project.root)?;
        let candidate = Project::open(worktree_path)?;
        let linked = open_git(&candidate.directory()?, &candidate.root)?;
        if !linked.is_worktree()
            || linked.commondir().canonicalize().map_err(|_| UNAVAILABLE)?
                != repo.commondir().canonicalize().map_err(|_| UNAVAILABLE)?
            || !review_worktrees(&repo)
                .iter()
                .any(|tree| Path::new(&tree.path) == candidate.root)
        {
            return Err(UNAVAILABLE.into());
        }
        catalog.register_task_checkout(&candidate.root, &candidate.folder, &repo_key)?;
        catalog.save(file)
    })
    .await
}

#[cfg(not(feature = "mac-app-store"))]
fn register_task_checkout(
    current: &Project,
    path: PathBuf,
    catalog: &mut ProjectCatalog,
) -> Result<(), String> {
    let repo = open_git(&current.directory()?, &current.root)?;
    let candidate = Project::open(path)?;
    let linked = open_git(&candidate.directory()?, &candidate.root)?;
    if !linked.is_worktree()
        || linked.commondir().canonicalize().map_err(|_| UNAVAILABLE)?
            != repo.commondir().canonicalize().map_err(|_| UNAVAILABLE)?
        || !review_worktrees(&repo)
            .iter()
            .any(|tree| Path::new(&tree.path) == candidate.root)
    {
        return Err(UNAVAILABLE.into());
    }
    catalog.register_task_checkout(&candidate.root, &candidate.folder, &current.info.repo_key)
}

async fn with_project_catalog<T: Send + 'static>(
    app: AppHandle,
    operation: impl FnOnce(&ReviewState, &Path, ProjectCatalog) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let file = app
        .path()
        .app_data_dir()
        .map_err(|_| UNAVAILABLE)?
        .join("code-review-projects.json");
    tokio::task::spawn_blocking(move || {
        let _catalog_lock = CATALOG_LOCK.lock().map_err(|_| UNAVAILABLE)?;
        let state = app.state::<ReviewState>();
        let catalog = ProjectCatalog::load(&file)?;
        operation(&state, &file, catalog)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn list_code_review_projects(
    app: AppHandle,
) -> Result<ProjectCatalogInfo, String> {
    with_project_catalog(app, |_, _, catalog| Ok(catalog.info())).await
}

#[tauri::command]
pub(crate) async fn edit_code_review_project_groups(
    app: AppHandle,
    input: ProjectGroupAction,
) -> Result<(), String> {
    with_project_catalog(app, move |_, file, mut catalog| {
        catalog.edit_groups(input)?;
        catalog.save(file)
    })
    .await
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn code_review_finder_action(
    window: tauri::WebviewWindow,
    app: AppHandle,
    target: FinderTarget,
    action: FinderAction,
    clipboard_change_count: Option<isize>,
) -> Result<PasteResult, String> {
    if window.label() != "main" {
        return Err(UNAVAILABLE.into());
    }
    #[cfg(not(feature = "mac-app-store"))]
    if matches!(action, FinderAction::Drop { .. }) && !matches!(target, FinderTarget::Entry { .. })
    {
        return Err(UNAVAILABLE.into());
    }
    let item = match target {
        FinderTarget::Project { id } => {
            with_project_catalog(app.clone(), move |_, _, catalog| {
                let saved = catalog.get(id)?;
                let (directory, _) = saved.open_directory()?;
                LocatedItem::locate(saved.root.clone(), directory, "", action)
            })
            .await?
        }
        FinderTarget::Entry { project_id, path } => {
            let project = app.state::<ReviewState>().project(project_id)?;
            tokio::task::spawn_blocking(move || {
                LocatedItem::locate(project.root.clone(), project.directory()?, &path, action)
            })
            .await
            .map_err(|_| UNAVAILABLE)??
        }
        #[cfg(not(feature = "mac-app-store"))]
        FinderTarget::Entries { project_id, paths } if matches!(action, FinderAction::Copy) => {
            let project = app.state::<ReviewState>().project(project_id)?;
            // Validate the whole selection against one project root before writing anything.
            let entries = tokio::task::spawn_blocking(move || {
                super::finder::resolve_copy_entries(&project.root, &project.directory()?, &paths)
            })
            .await
            .map_err(|_| UNAVAILABLE)??;
            return super::finder::copy_paths(&app, entries).await;
        }
        FinderTarget::Worktree { project_id, path } if matches!(action, FinderAction::Reveal) => {
            let project = app.state::<ReviewState>().project(project_id)?;
            tokio::task::spawn_blocking(move || {
                let directory = project.directory()?;
                let repo = open_git(&directory, &project.root)?;
                let authorized = review_worktrees(&repo)
                    .into_iter()
                    .find(|worktree| worktree.path == path)
                    .ok_or(UNAVAILABLE)?;
                let root = PathBuf::from(authorized.path);
                let (directory, _) = Repository::open_directory(&root, None)?;
                let candidate = open_git(&directory, &root)?;
                if candidate
                    .commondir()
                    .canonicalize()
                    .map_err(|_| UNAVAILABLE)?
                    != repo.commondir().canonicalize().map_err(|_| UNAVAILABLE)?
                {
                    return Err(UNAVAILABLE.into());
                }
                LocatedItem::locate(root, directory, "", action)
            })
            .await
            .map_err(|_| UNAVAILABLE)??
        }
        FinderTarget::Dependency {
            project_id,
            source_id,
        } if matches!(action, FinderAction::Reveal) => {
            let project = app.state::<ReviewState>().project(project_id)?;
            let state = app.state::<AppState>();
            let services = project
                .language_access(&state.store, Some(state.subscribe_offline()), false)
                .await?
                .ok_or(LANGUAGE_OFFLINE)?;
            let path = services
                .while_running(services.local_dependency_file(source_id))
                .await
                .flatten()
                .ok_or(UNAVAILABLE)?;
            return super::finder::reveal(&app, &path, false).await;
        }
        _ => return Err(UNAVAILABLE.into()),
    };
    item.act(&app, action, clipboard_change_count).await
}

#[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
#[tauri::command]
pub(crate) async fn preview_code_review_finder_paste(
    app: AppHandle,
) -> Result<super::finder::PastePreview, String> {
    super::finder::preview_paste(&app).await
}

#[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
#[tauri::command]
pub(crate) async fn paste_code_review_projects(app: AppHandle) -> Result<PasteResult, String> {
    let paths = clipboard_paths(&app).await?;
    with_project_catalog(app, move |_, file, mut catalog| {
        let mut result = PasteResult::default();
        for path in paths {
            if let Ok(project) = Project::open(path) {
                catalog.register(&project.root, &project.folder, &project.info.key, None)?;
                result.added += 1;
            } else {
                result.skipped += 1;
            }
        }
        if result.added > 0 {
            catalog.save(file)?;
        }
        Ok(result)
    })
    .await
}

#[tauri::command]
pub(crate) async fn open_saved_code_review_project(
    app: AppHandle,
    id: Uuid,
) -> Result<ProjectInfo, String> {
    let project = with_project_catalog(app.clone(), move |state, file, mut catalog| {
        let saved = catalog.get(id)?.clone();
        if let Some(current) = state.current()?.filter(|project| {
            project.info.saved_project_id == Some(id) && project.root == saved.root
        }) {
            return Ok(current);
        }
        let (directory, folder) = saved.open_directory()?;
        let project = Project::from_directory(saved.root, &directory, folder)
            .map_err(|_| PROJECT_UNAVAILABLE)?;
        let saved = catalog.select(id, &project.folder)?;
        catalog.save(file)?;
        let mut session = state.0.lock().map_err(|_| UNAVAILABLE)?;
        Ok(session.activate(project.registered(saved)))
    })
    .await?;
    project.resume_language_services(&app);
    project.start_watcher(&app);
    Ok(project.info.clone())
}

#[tauri::command]
pub(crate) async fn pin_code_review_project(
    app: AppHandle,
    id: Uuid,
    pinned: bool,
) -> Result<(), String> {
    with_project_catalog(app, move |_, file, mut catalog| {
        catalog.pin(id, pinned)?;
        catalog.save(file)
    })
    .await
}

fn code_graph_repo_key_for_root(root: &Path) -> Option<String> {
    let _access = crate::file_access::access(root).ok()?;
    let target = crate::local_code_graph::CodeGraphProjectTarget::open(Uuid::nil(), root).ok()?;
    crate::local_code_graph::overlay::resolve_repo_identity(&target)
        .ok()
        .map(|(_, _, info)| info.repo_key)
}

fn code_graph_repo_key_for_saved(saved: &SavedProject) -> Option<String> {
    let (saved_dir, verified_folder) = saved.open_directory().ok()?;
    let verified_key = verified_folder.stable_key();
    let canonical_root = saved.root.canonicalize().ok()?;
    let (dir, root_identity) = Repository::open_directory(&canonical_root, None).ok()?;
    drop(saved_dir);
    let opened_folder = ProjectFolderIdentity::from_directory(&dir, root_identity.clone());
    if opened_folder.stable_key() != verified_key {
        return None;
    }
    let target = crate::local_code_graph::CodeGraphProjectTarget {
        project_id: saved.id,
        canonical_root,
        root_identity,
    };
    crate::local_code_graph::overlay::resolve_repo_identity(&target)
        .ok()
        .map(|(_, _, info)| info.repo_key)
}

fn code_graph_repo_key_for_active(project: &Project) -> Option<String> {
    let active_dir = project.directory().ok()?;
    let canonical_root = project.root.canonicalize().ok()?;
    let (dir, root_identity) = Repository::open_directory(&canonical_root, None).ok()?;
    drop(active_dir);
    let opened_folder = ProjectFolderIdentity::from_directory(&dir, root_identity.clone());
    if opened_folder.stable_key() != project.folder.stable_key() {
        return None;
    }
    let target = crate::local_code_graph::CodeGraphProjectTarget {
        project_id: project.info.saved_project_id.unwrap_or(project.info.id),
        canonical_root,
        root_identity,
    };
    crate::local_code_graph::overlay::resolve_repo_identity(&target)
        .ok()
        .map(|(_, _, info)| info.repo_key)
}

#[tauri::command]
pub(crate) async fn remove_code_review_project(
    app: AppHandle,
    id: Uuid,
) -> Result<Option<ProjectInfo>, String> {
    let (next_project, removed_root, removed_repo_key, referenced_repo_keys) =
        with_project_catalog(app.clone(), move |state, file, mut catalog| {
            let removed = catalog.remove(id)?;
            catalog.save(file)?;
            // The catalog entry is gone: drop its file-access grant before anything fallible.
            let _ = crate::file_access::forget(&removed.root);
            let removed_repo_key = code_graph_repo_key_for_saved(&removed);
            let mut session = state.0.lock().map_err(|_| UNAVAILABLE)?;
            if session
                .project
                .as_ref()
                .is_some_and(|project| project.info.saved_project_id == Some(id))
            {
                session.close_project();
            }
            let surviving_active = session.project.clone();
            let next_info = session.project.as_ref().map(|project| project.info.clone());
            drop(session);

            // Repo keys still used by surviving catalog projects or the active project.
            let mut referenced: std::collections::HashSet<String> = catalog
                .roots()
                .into_iter()
                .filter_map(|other_root| code_graph_repo_key_for_root(&other_root))
                .collect();
            if let Some(key) = surviving_active
                .as_deref()
                .and_then(code_graph_repo_key_for_active)
            {
                referenced.insert(key);
            }
            Ok((
                next_info,
                removed.root.clone(),
                removed_repo_key,
                referenced,
            ))
        })
        .await?;

    if let Some(code_graph) = app.try_state::<crate::local_code_graph::LocalCodeGraph>() {
        // A moved/deleted folder cannot be resolved to its repo key; fall back to the hashed
        // root recorded when its snapshots were built, so its cache is still purged.
        let candidate_keys = match removed_repo_key {
            Some(key) => vec![key],
            None => code_graph.repo_keys_for_root(&removed_root).await,
        };
        for repo_key in candidate_keys {
            if !referenced_repo_keys.contains(&repo_key) {
                let _ = code_graph.clear_repo_key(&repo_key).await;
            }
        }
    }

    Ok(next_project)
}

#[tauri::command]
pub(crate) async fn get_code_review_project(
    app: AppHandle,
    state: State<'_, ReviewState>,
) -> Result<Option<ProjectInfo>, String> {
    let current = state.current()?;
    if let Some(project) = &current {
        project.start_watcher(&app);
    }
    tokio::task::spawn_blocking(move || current.map(|project| project.current_info()))
        .await
        .map_err(|_| UNAVAILABLE.into())
}

#[tauri::command]
pub(crate) async fn refresh_code_review(
    project_id: Uuid,
    state: State<'_, ReviewState>,
) -> Result<Changes, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || project.refresh())
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn code_review_git_revision(
    project_id: Uuid,
    state: State<'_, ReviewState>,
) -> Result<String, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || project.git_revision())
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn switch_code_review_worktree(
    app: AppHandle,
    project_id: Uuid,
    path: String,
) -> Result<ProjectInfo, String> {
    let project = with_project_catalog(app.clone(), move |state, _, catalog| {
        let current = state.project(project_id)?;
        let current_directory = current.directory()?;
        let repo = open_git(&current_directory, &current.root)?;
        let worktree = review_worktrees(&repo)
            .into_iter()
            .find(|worktree| worktree.path == path)
            .ok_or(UNAVAILABLE)?;
        if worktree.current {
            return Ok(current);
        }
        let mut next = Project::open(PathBuf::from(worktree.path))?;
        let directory = next.directory()?;
        let candidate = open_git(&directory, &next.root)?;
        if candidate
            .commondir()
            .canonicalize()
            .map_err(|_| UNAVAILABLE)?
            != repo.commondir().canonicalize().map_err(|_| UNAVAILABLE)?
        {
            return Err(UNAVAILABLE.into());
        }
        if let Some(key) = catalog.review_key(&next.root, &next.folder) {
            key.clone_into(&mut next.info.key);
        }
        state
            .0
            .lock()
            .map_err(|_| UNAVAILABLE)?
            .switch_worktree(&current, next)
    })
    .await?;
    project.resume_language_services(&app);
    project.start_watcher(&app);
    Ok(project.info.clone())
}

#[tauri::command]
pub(crate) async fn read_code_review_branch_file(
    project_id: Uuid,
    path: String,
    state: State<'_, ReviewState>,
) -> Result<Document, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || project.read_branch_file(&path))
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn update_code_review_baseline(
    project_id: Uuid,
    state: State<'_, ReviewState>,
) -> Result<Changes, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || project.refresh_changes(true))
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn change_code_review_index(
    project_id: Uuid,
    input: IndexChange,
    state: State<'_, ReviewState>,
) -> Result<(), String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || project.change_index(&input))
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn stage_code_review_hunks(
    project_id: Uuid,
    input: IndexChange,
    hunk_ids: Vec<String>,
    state: State<'_, ReviewState>,
) -> Result<(), String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || project.change_index_selection(&input, Some(&hunk_ids)))
        .await
        .map_err(|_| UNAVAILABLE)?
}

fn entry_parent_dir(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(parent, _)| parent)
}

#[tauri::command]
pub(crate) async fn change_all_code_review_index(
    project_id: Uuid,
    comparison: Comparison,
    index_revision: String,
    state: State<'_, ReviewState>,
) -> Result<(), String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || project.change_all_index(comparison, &index_revision))
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn restore_code_review_files(
    project_id: Uuid,
    input: RestoreChanges,
    state: State<'_, ReviewState>,
) -> Result<RestoreResult, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || {
        let result = project.restore_worktree(&input)?;
        let dirs: Vec<&str> = input
            .files
            .iter()
            .map(|entry| entry_parent_dir(&entry.path))
            .collect();
        project.file_index.reconcile_dirs(&dirs);
        Ok(result)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn list_code_review_directory(
    project_id: Uuid,
    path: String,
    compact: Option<CompactFolders>,
    state: State<'_, ReviewState>,
) -> Result<Directory, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || read_review_directory(&project, &path, compact))
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn create_code_review_entry(
    project_id: Uuid,
    directory: String,
    name: String,
    kind: NewEntryKind,
    state: State<'_, ReviewState>,
) -> Result<String, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || {
        let root = project.directory()?;
        let created = create_review_entry(&root.dir, &directory, &name, kind)?;
        project.file_index.reconcile_dirs(&[directory.as_str()]);
        Ok(created)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn rename_code_review_entry(
    project_id: Uuid,
    path: String,
    new_name: String,
    state: State<'_, ReviewState>,
) -> Result<String, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || {
        let root = project.directory()?;
        let next = rename_review_entry(&root.dir, &path, &new_name)?;
        project.file_index.reconcile_dirs(&[
            entry_parent_dir(&path),
            entry_parent_dir(&next),
            &path,
        ]);
        Ok(next)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn delete_code_review_entry(
    project_id: Uuid,
    path: String,
    state: State<'_, ReviewState>,
) -> Result<(), String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || {
        let root = project.directory()?;
        crate::docs::trash_entry(&root.dir, &project.root, &path)
            .map_err(|_| "codeReviewEntryDeleteFailed")?;
        project
            .file_index
            .reconcile_dirs(&[entry_parent_dir(&path), &path]);
        Ok(())
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn move_code_review_entry(
    project_id: Uuid,
    source_path: String,
    target_directory: String,
    state: State<'_, ReviewState>,
) -> Result<String, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || {
        let root = project.directory()?;
        let next = move_review_entry(&root.dir, &source_path, &target_directory)?;
        project.file_index.reconcile_dirs(&[
            entry_parent_dir(&source_path),
            target_directory.as_str(),
            &source_path,
        ]);
        Ok(next)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn code_review_entry_absolute_path(
    project_id: Uuid,
    path: String,
    state: State<'_, ReviewState>,
) -> Result<String, String> {
    let project = state.project(project_id)?;
    let relative = review_relative_path(&path, true).map_err(|_| UNAVAILABLE)?;
    let full = if relative.as_os_str().is_empty() {
        project.root.clone()
    } else {
        project.root.join(relative)
    };
    Ok(normalize_local_path(full).to_string_lossy().into_owned())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodeReviewMedia {
    kind: String,
    mime: String,
    size: u64,
    data_base64: String,
}

#[tauri::command]
pub(crate) async fn read_code_review_media(
    project_id: Uuid,
    path: String,
    state: State<'_, ReviewState>,
) -> Result<CodeReviewMedia, String> {
    use base64::Engine as _;
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || {
        let root = project.directory()?;
        let media = read_review_media(&root.dir, &path)?;
        Ok(CodeReviewMedia {
            kind: media.kind.to_owned(),
            mime: media.mime.to_owned(),
            size: media.size,
            data_base64: base64::engine::general_purpose::STANDARD.encode(&media.bytes),
        })
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

// Match only the listed entries and compact-folder probes. Never walk a subtree
// to decide whether its folder should be dimmed.
#[derive(Clone, Default)]
struct TreeIgnore<'a> {
    git: Option<&'a (git2::Repository, git2::Index)>,
    rules: Vec<Arc<Gitignore>>,
    parent_ignored: bool,
    ignore_case: bool,
}

impl TreeIgnore<'_> {
    fn matches(&self, path: &Path, directory: bool) -> bool {
        if self.parent_ignored {
            return true;
        }
        // libgit2 can discard a negation when the positive rule lives in a
        // parent file. Resolve local rules first, then consult Git for excludes.
        self.rules
            .iter()
            .rev()
            .map(|rules| rules.matched(path, directory))
            .find(|matched| !matched.is_none())
            .map_or_else(
                || {
                    self.git
                        .is_some_and(|(repo, _)| repo.status_should_ignore(path).unwrap_or(false))
                },
                |matched| matched.is_ignore(),
            )
    }

    fn ignored(&self, path: &str, directory: bool) -> bool {
        if !self.matches(Path::new(path), directory) {
            return false;
        }
        // Ignore patterns don't remove files already in the index.
        self.git.is_none_or(|(_, index)| {
            index.get_path(Path::new(path), 0).is_none()
                && (!directory || index.find_prefix(format!("{path}/")).is_err())
        })
    }

    fn enter(&mut self, dir: &Dir, path: &Path) {
        if !path.as_os_str().is_empty() {
            self.parent_ignored = self.matches(path, true);
        }
        if self.parent_ignored {
            return;
        }
        let Ok(text) = super::files::read_file(dir, Path::new(".gitignore"), MAX_FILE_BYTES) else {
            return;
        };
        let mut builder = GitignoreBuilder::new(path);
        let _ = builder.case_insensitive(self.ignore_case);
        for line in text.trim_start_matches('\u{feff}').lines() {
            let _ = builder.add_line(None, line);
        }
        if let Ok(rules) = builder.build() {
            self.rules.push(Arc::new(rules));
        }
    }
}

fn read_review_directory(
    project: &Project,
    path: &str,
    compact: Option<CompactFolders>,
) -> Result<Directory, String> {
    let relative = review_relative_path(path, true).map_err(|_| UNAVAILABLE)?;
    let root = project.directory()?;
    let git = open_git(&root, &project.root)
        .ok()
        .and_then(|repo| repo.index().ok().map(|index| (repo, index)));
    let mut ignore = TreeIgnore {
        git: git.as_ref(),
        ignore_case: git
            .as_ref()
            .and_then(|(repo, _)| repo.config().ok()?.get_bool("core.ignorecase").ok())
            .unwrap_or(false),
        ..TreeIgnore::default()
    };
    let mut directory = root.dir.try_clone().map_err(|_| UNAVAILABLE)?;
    let mut prefix = PathBuf::new();
    ignore.enter(&directory, &prefix);
    for component in &relative {
        directory = directory
            .open_dir_nofollow(component)
            .map_err(|_| UNAVAILABLE)?;
        prefix.push(component);
        ignore.enter(&directory, &prefix);
    }
    let mut entries = Vec::new();
    let mut limited = false;
    for entry in directory.entries().map_err(|_| UNAVAILABLE)? {
        let Ok(entry) = entry else {
            limited = true;
            continue;
        };
        let Ok(name) = entry.file_name().into_string() else {
            limited = true;
            continue;
        };
        if name.eq_ignore_ascii_case(".git") {
            continue;
        }
        let relative = if path.is_empty() {
            name.clone()
        } else {
            format!("{path}/{name}")
        };
        let Ok(kind) = entry.file_type() else {
            limited = true;
            continue;
        };
        if (!kind.is_file() && !kind.is_dir()) || review_relative_path(&relative, false).is_err() {
            limited = true;
            continue;
        }
        if entries.len() == MAX_ENTRIES {
            limited = true;
            break;
        }
        entries.push(Entry {
            name,
            ignored: ignore.ignored(&relative, kind.is_dir()),
            path: relative,
            directory: kind.is_dir(),
            compact_segments: Vec::new(),
        });
    }
    entries.sort_unstable_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then_with(|| compare_file_names(&a.name, &b.name))
    });
    if let Some(visibility) = compact {
        let mut remaining = MAX_COMPACT_LOOKAHEAD;
        for entry in entries.iter_mut().take_while(|entry| entry.directory) {
            if remaining == 0 {
                break;
            }
            if visibility.includes(&entry.name) {
                entry.compact_segments =
                    compact_folder_segments(&directory, entry, visibility, &mut remaining, &ignore);
            }
        }
    }
    Ok(Directory { entries, limited })
}

fn compact_folder_segments(
    parent: &Dir,
    entry: &Entry,
    visibility: CompactFolders,
    remaining: &mut usize,
    ignore: &TreeIgnore<'_>,
) -> Vec<String> {
    let mut segments = Vec::new();
    let mut ignore = ignore.clone();
    let mut path = entry.path.clone();
    *remaining -= 1;
    let Ok(mut folder) = parent.open_dir_nofollow(&entry.name) else {
        return segments;
    };
    while segments.len() < MAX_COMPACT_SEGMENTS {
        let Some(name) = only_child_directory(&folder, &path, visibility, remaining) else {
            break;
        };
        let Ok(child) = folder.open_dir_nofollow(&name) else {
            break;
        };
        ignore.enter(&folder, Path::new(&path));
        path.push('/');
        path.push_str(&name);
        if ignore.ignored(&path, true) != entry.ignored {
            break;
        }
        segments.push(name);
        folder = child;
    }
    segments
}

fn only_child_directory(
    folder: &Dir,
    path: &str,
    visibility: CompactFolders,
    remaining: &mut usize,
) -> Option<String> {
    *remaining = remaining.checked_sub(1)?;
    let mut child = None;
    for entry in folder.entries().ok()? {
        *remaining = remaining.checked_sub(1)?;
        let entry = entry.ok()?;
        let name = entry.file_name().into_string().ok()?;
        if !visibility.includes(&name) {
            continue;
        }
        if child.is_some()
            || !entry.file_type().ok()?.is_dir()
            || review_relative_path(&format!("{path}/{name}"), false).is_err()
        {
            return None;
        }
        child = Some(name);
    }
    child
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectPaths {
    pub(super) paths: Vec<String>,
    pub(super) limited: bool,
}

fn project_paths(project: &Project) -> Result<ProjectPaths, String> {
    let _directory = project.directory()?;
    Ok(project.file_index.snapshot())
}

#[tauri::command]
pub(crate) async fn list_code_review_paths(
    project_id: Uuid,
    state: State<'_, ReviewState>,
) -> Result<ProjectPaths, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || project_paths(&project))
        .await
        .map_err(|_| UNAVAILABLE)?
}

// Keep at most one secondary worktree hot per active project. Every lookup
// reauthorizes the root. Selected paths always go through fresh no-follow opens.
struct ReferenceIndex {
    root: PathBuf,
    key: StableFolderKey,
    index: Arc<super::file_index::FileIndex>,
    _watcher: super::watcher::WorkspaceWatcher,
}

fn reference_index(
    project: &Project,
    root: &Path,
    directory: &Repository,
    key: StableFolderKey,
) -> Option<Arc<super::file_index::FileIndex>> {
    let mut slot = project.references.lock().ok()?;
    let repo = open_git(directory, root).ok()?;
    if let Some(entry) = slot.as_ref()
        && entry.root == root
        && entry.key == key
    {
        return Some(entry.index.clone());
    }
    let index = Arc::new(super::file_index::FileIndex::new(root.into()));
    let watcher = super::watcher::WorkspaceWatcher::index_only(root, &repo, index.clone())?;
    *slot = Some(ReferenceIndex {
        root: root.into(),
        key,
        index: index.clone(),
        _watcher: watcher,
    });
    Some(index)
}

/// Lists reference candidates, or confirms chosen paths, in the conversation's authorized checkout.
#[tauri::command]
pub(crate) async fn agent_reference_paths(
    app: AppHandle,
    state: State<'_, ReviewState>,
    worktree_path: String,
    selected_paths: Option<Vec<String>>,
) -> Result<ProjectPaths, String> {
    if !Path::new(&worktree_path).is_absolute()
        || Path::new(&worktree_path).components().any(|component| {
            component
                .as_os_str()
                .to_str()
                .is_some_and(|name| name.eq_ignore_ascii_case(".git"))
        })
    {
        return Err(UNAVAILABLE.into());
    }
    let root = state
        .authorized_project_root(&app, Some(&worktree_path))
        .filter(|root| root.is_absolute())
        .ok_or(UNAVAILABLE)?;
    if let Some(selected) = selected_paths.as_ref()
        && selected.len() > 512
    {
        return Err(UNAVAILABLE.into());
    }
    let active = state.current()?;
    tokio::task::spawn_blocking(move || {
        if selected_paths.is_none()
            && let Some(project) = &active
            && crate::file_access::normalize_path(&project.root) == root
        {
            return project_paths(project);
        }
        let (directory, identity) = Repository::open_directory(&root, None)?;
        if let Some(selected) = selected_paths {
            let paths = selected
                .into_iter()
                .filter(|relative| {
                    let Ok(path) = review_relative_path(relative, false) else {
                        return false;
                    };
                    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
                        return false;
                    };
                    open_nested_directory(&directory.dir, parent)
                        .and_then(|parent| parent.symlink_metadata(name))
                        .is_ok_and(|metadata| metadata.is_file())
                })
                .collect();
            return Ok(ProjectPaths {
                paths,
                limited: false,
            });
        }
        if let Some(project) = active
            && let Some(index) = reference_index(
                &project,
                &root,
                &directory,
                ProjectFolderIdentity::from_directory(&directory, identity).stable_key(),
            )
        {
            return Ok(index.snapshot());
        }
        Ok(super::file_index::FileIndex::new(root).snapshot())
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn resolve_code_review_file_path(
    project_id: Uuid,
    path: String,
    cwd: Option<String>,
    state: State<'_, ReviewState>,
) -> Result<Option<String>, String> {
    let project = state.project(project_id)?;
    let relative = tokio::task::spawn_blocking(move || {
        resolve_review_file_path(&project, Path::new(&path), cwd.as_deref().map(Path::new))
    })
    .await
    .map_err(|_| UNAVAILABLE)?;
    state.project(project_id)?;
    relative
}

pub(super) fn normalize_local_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(raw) = path.to_str() {
            if let Some(stripped) = raw.strip_prefix(r"\\?\UNC\") {
                return PathBuf::from(format!(r"\\{stripped}"));
            }
            if let Some(stripped) = raw.strip_prefix(r"\\?\") {
                return PathBuf::from(stripped);
            }
        }
    }
    path
}

fn resolve_review_file_path(
    project: &Project,
    path: &Path,
    cwd: Option<&Path>,
) -> Result<Option<String>, String> {
    let directory = project.directory()?;
    let canonical_root = project.root.canonicalize().map_err(|_| UNAVAILABLE)?;
    let normalized_root = normalize_local_path(canonical_root.clone());
    let within_project = |absolute: &Path| {
        let normalized = normalize_local_path(absolute.to_path_buf());
        normalized
            .strip_prefix(&project.root)
            .or_else(|_| normalized.strip_prefix(&normalized_root))
            .or_else(|_| absolute.strip_prefix(&canonical_root))
            .ok()
            .map(Path::to_path_buf)
    };
    let relative = if path.is_absolute() {
        within_project(path)
            .and_then(|rel| resolve_historical_relative_path(&directory.dir, Path::new(""), &rel))
    } else {
        cwd.and_then(within_project)
            .and_then(|base| resolve_historical_relative_path(&directory.dir, &base, path))
    };
    let Some(relative) = relative.as_deref().and_then(Path::to_str) else {
        return Ok(None);
    };
    let relative = relative.replace(std::path::MAIN_SEPARATOR, "/");
    let Ok(path) = review_relative_path(&relative, false) else {
        return Ok(None);
    };
    let parent = path.parent().ok_or(UNAVAILABLE)?;
    let name = path.file_name().ok_or(UNAVAILABLE)?;
    let file = open_nested_directory(&directory.dir, parent)
        .and_then(|parent| parent.symlink_metadata(name));
    Ok(file
        .is_ok_and(|metadata| metadata.is_file())
        .then_some(relative))
}

fn resolve_historical_relative_path(root: &Dir, base: &Path, path: &Path) -> Option<PathBuf> {
    use std::path::Component;
    let normalize = |value: &Path| {
        value
            .to_str()
            .map(|raw| raw.replace(std::path::MAIN_SEPARATOR, "/"))
    };
    let mut relative = review_relative_path(&normalize(base)?, true).ok()?;
    open_nested_directory(root, &relative).ok()?;
    let raw = normalize(path)?;
    if raw.is_empty() || raw.starts_with('~') || raw.ends_with('/') || raw.len() > 2048 {
        return None;
    }
    for component in path.components() {
        match component {
            Component::Normal(name) => {
                relative.push(review_relative_path(name.to_str()?, false).ok()?);
            }
            Component::CurDir => {}
            Component::ParentDir => {
                // Do not lexically jump back over a symlink or a missing parent.
                open_nested_directory(root, &relative).ok()?;
                if !relative.pop() {
                    return None;
                }
            }
            _ => return None,
        }
    }
    Some(relative)
}

#[tauri::command]
pub(crate) async fn read_code_review_file(
    project_id: Uuid,
    path: String,
    compare_file: bool,
    comparison: Option<Comparison>,
    previous: Option<bool>,
    state: State<'_, ReviewState>,
) -> Result<Document, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || {
        project.read_review_file(
            &path,
            compare_file,
            comparison,
            previous.unwrap_or_default(),
        )
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

async fn open_language_context(project: &Arc<Project>) -> Result<(Repository, PathBuf), String> {
    let project = Arc::clone(project);
    tokio::task::spawn_blocking(move || {
        let directory = project.directory()?;
        let root = project.root.canonicalize().map_err(|_| UNAVAILABLE)?;
        Ok((directory, root))
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn find_code_definition(
    project_id: Uuid,
    input: DefinitionRequest,
    state: State<'_, ReviewState>,
    app: State<'_, AppState>,
) -> Result<DefinitionResult, String> {
    let project = state.project(project_id)?;
    let services = project
        .language_access(&app.store, Some(app.subscribe_offline()), input.enable)
        .await?;
    let dependency = matches!(
        input.source.origin,
        super::definition::DefinitionOrigin::Dependency { .. }
    );
    if services.is_none() && dependency {
        return Ok(DefinitionResult::Offline);
    }
    if let Some(services) = services
        && (services.is_enabled() || input.enable)
    {
        let (directory, root) = open_language_context(&project).await?;
        let result = services
            .while_running(services.lookup(root, directory, &input))
            .await
            .unwrap_or(DefinitionResult::Unavailable);
        project.start_language_services(&services);
        if matches!(
            result,
            DefinitionResult::Resolved { .. } | DefinitionResult::Stale
        ) || dependency
        {
            return Ok(result);
        }
    }
    tokio::task::spawn_blocking(move || super::local_definition::lookup(&project, &input.source))
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn find_code_document_highlights(
    project_id: Uuid,
    input: SourcePosition,
    state: State<'_, ReviewState>,
    app: State<'_, AppState>,
) -> Result<Vec<DocumentHighlightRange>, String> {
    let project = state.project(project_id)?;
    let (directory, root) = open_language_context(&project).await?;
    let Some(services) = project
        .language_access(&app.store, Some(app.subscribe_offline()), false)
        .await?
    else {
        return Ok(Vec::new());
    };
    Ok(services
        .while_running(services.highlights(&root, &directory, input))
        .await
        .unwrap_or_default())
}

#[tauri::command]
pub(crate) async fn get_code_document_outline(
    project_id: Uuid,
    input: DocumentOutlineRequest,
    state: State<'_, ReviewState>,
    app: State<'_, AppState>,
) -> Result<DocumentOutlineResult, String> {
    let project = state.project(project_id)?;
    let (directory, root) = open_language_context(&project).await?;
    let Some(services) = project
        .language_access(&app.store, Some(app.subscribe_offline()), input.enable)
        .await?
    else {
        return Ok(DocumentOutlineResult::Offline);
    };
    let result = services
        .while_running(services.outline(&root, &directory, input))
        .await
        .unwrap_or(DocumentOutlineResult::Unavailable);
    project.start_language_services(&services);
    Ok(result)
}

#[tauri::command]
pub(crate) async fn get_code_language_status(
    project_id: Uuid,
    state: State<'_, ReviewState>,
    app: State<'_, AppState>,
) -> Result<LanguageServiceStatus, String> {
    let project = state.project(project_id)?;
    let Some(services) = project
        .language_access(&app.store, Some(app.subscribe_offline()), false)
        .await?
    else {
        return Ok(LanguageServiceStatus::Offline);
    };
    Ok(services
        .while_running(services.status())
        .await
        .unwrap_or(LanguageServiceStatus::Offline))
}

#[tauri::command]
pub(crate) async fn enable_code_language_services(
    project_id: Uuid,
    state: State<'_, ReviewState>,
    app: State<'_, AppState>,
) -> Result<(), String> {
    if cfg!(feature = "mac-app-store") {
        return Err(UNAVAILABLE.into());
    }
    let project = state.project(project_id)?;
    let check = Arc::clone(&project);
    tokio::task::spawn_blocking(move || check.directory())
        .await
        .map_err(|_| UNAVAILABLE)??;
    let services = project
        .language_access(&app.store, Some(app.subscribe_offline()), true)
        .await?
        .ok_or(LANGUAGE_OFFLINE)?;
    services.enabled.store(true, Ordering::Relaxed);
    project.start_language_services(&services);
    Ok(())
}

#[tauri::command]
pub(crate) async fn read_code_definition_source(
    project_id: Uuid,
    source_id: Uuid,
    state: State<'_, ReviewState>,
    app: State<'_, AppState>,
) -> Result<String, String> {
    let project = state.project(project_id)?;
    let (directory, root) = open_language_context(&project).await?;
    let services = project
        .language_access(&app.store, Some(app.subscribe_offline()), false)
        .await?
        .ok_or(LANGUAGE_OFFLINE)?;
    services
        .while_running(services.source(&root, &directory, source_id))
        .await
        .ok_or(UNAVAILABLE)?
        .map_err(str::to_owned)
}

#[cfg(all(test, not(feature = "mac-app-store")))]
mod tests {
    use super::*;
    use std::fs;

    #[tokio::test]
    async fn code_graph_review_session_tracks_worktree_while_saved_mcp_binding_stays_put() {
        use crate::local_code_graph::{
            LocalCodeGraph,
            query::{BlastRadiusQuery, BlastRadiusTarget},
        };
        use schema_model::{
            DatabaseInfo, DatabaseSnapshot, DatabaseType, SchemaDefinition, TableDefinition,
        };

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let main = root.join("main");
        let linked = root.join("task");
        let repo = git2::Repository::init(&main).unwrap();
        fs::write(main.join("base.sql"), "SELECT 1;\n").unwrap();
        commit(&repo, &["base.sql"]);
        repo.worktree("task", &linked, None).unwrap();
        fs::write(linked.join("pending.sql"), "SELECT * FROM orders;\n").unwrap();

        let catalog_file = root.join("code-review-projects.json");
        let mut catalog = ProjectCatalog::default();
        let project = Project::open(main.clone()).unwrap();
        let saved = catalog
            .register(&main, &project.folder, &project.info.key, None)
            .unwrap();
        catalog.save(&catalog_file).unwrap();
        let saved_id = saved.id;
        let review = ReviewState::default();
        let mut current = review.0.lock().unwrap().activate(project.registered(saved));

        let graph = LocalCodeGraph::new(&root);
        let source_id = Uuid::new_v4();
        let mut schema = SchemaDefinition::empty("public");
        schema
            .tables
            .push(TableDefinition::empty("public", "orders"));
        let mut snapshot = DatabaseSnapshot::new(
            source_id,
            DatabaseInfo {
                name: "shop".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![schema],
        );
        snapshot.canonicalize().unwrap();
        for path in [&main, &linked, &main] {
            if &current.root != path {
                let previous_id = current.info.id;
                current = review
                    .0
                    .lock()
                    .unwrap()
                    .switch_worktree(&current, Project::open(path.clone()).unwrap())
                    .unwrap();
                assert!(
                    review
                        .resolve_code_graph_target_by_id_with_catalog(
                            Some(&catalog_file),
                            previous_id
                        )
                        .is_none()
                );
            }
            assert_eq!(current.info.saved_project_id, Some(saved_id));
            let target = review
                .resolve_code_graph_target_by_id_with_catalog(Some(&catalog_file), current.info.id)
                .unwrap();
            assert_eq!(&target.canonical_root, path);
            let bound = review
                .bind_authorized_project_by_id_with_catalog(Some(&catalog_file), saved_id)
                .unwrap();
            assert_eq!(bound.canonical_root, main);

            let blast = graph
                .query_blast_radius(
                    &target,
                    Some(&snapshot),
                    &[],
                    true,
                    None,
                    Some(source_id),
                    BlastRadiusQuery {
                        target: BlastRadiusTarget::GitDiff,
                        max_depth: 2,
                    },
                )
                .await
                .unwrap();
            let census = graph
                .query_census(&target, Some(&snapshot), None, Some(source_id))
                .await
                .unwrap();
            let dirty = usize::from(path == &linked);
            assert_eq!(blast.freshness.dirty_file_count, dirty);
            assert_eq!(census.dirty_file_count, dirty);
            assert_eq!(census.linked_table_count, dirty);
            if path == &linked {
                assert_eq!(blast.impacted_tables, ["public.orders"]);
            } else {
                assert!(blast.impacted_tables.is_empty());
            }
        }
    }

    #[test]
    fn missing_saved_project_never_rebinds_to_the_active_worktree() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let main = root.join("main");
        let linked = root.join("task");
        let repo = git2::Repository::init(&main).unwrap();
        fs::write(main.join("base.txt"), "base").unwrap();
        commit(&repo, &["base.txt"]);
        repo.worktree("task", &linked, None).unwrap();

        let catalog_file = root.join("code-review-projects.json");
        let mut catalog = ProjectCatalog::default();
        let project = Project::open(main.clone()).unwrap();
        let saved = catalog
            .register(&main, &project.folder, &project.info.key, None)
            .unwrap();
        let saved_id = saved.id;
        let review = ReviewState::default();
        let current = review.0.lock().unwrap().activate(project.registered(saved));
        let active = review
            .0
            .lock()
            .unwrap()
            .switch_worktree(&current, Project::open(linked.clone()).unwrap())
            .unwrap();
        assert_eq!(active.info.saved_project_id, Some(saved_id));

        let check_binding = |file: Option<&Path>| {
            assert!(
                review
                    .bind_authorized_project_by_id_with_catalog(file, saved_id)
                    .is_none()
            );
            let target = review
                .resolve_code_graph_target_by_id_with_catalog(file, active.info.id)
                .unwrap();
            assert_eq!(target.canonical_root, linked);
        };
        check_binding(None);
        check_binding(Some(&catalog_file));
        catalog.remove(saved_id).unwrap();
        catalog.save(&catalog_file).unwrap();
        check_binding(Some(&catalog_file));
        fs::write(&catalog_file, "{").unwrap();
        check_binding(Some(&catalog_file));
    }

    #[test]
    fn lead_uses_the_saved_project_when_code_displays_a_task_checkout() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let main = root.join("main");
        let linked = root.join("task");
        let other = root.join("clone");
        let repo = git2::Repository::init(&main).unwrap();
        fs::write(main.join("base.txt"), "base").unwrap();
        commit(&repo, &["base.txt"]);
        repo.worktree("task", &linked, None).unwrap();
        git2::Repository::clone(main.to_str().unwrap(), &other).unwrap();
        let mut catalog = ProjectCatalog::default();
        let project = Project::open(main.clone()).unwrap();
        let saved = catalog
            .register(&main, &project.folder, &project.info.key, None)
            .unwrap();
        let mut session = ReviewSession::default();
        let current = session.activate(project.registered(saved.clone()));
        let selected = session
            .switch_worktree(&current, Project::open(linked.clone()).unwrap())
            .unwrap();
        assert!(selected.matches_saved_lead_root(&catalog, &main).unwrap());
        assert!(!selected.matches_saved_lead_root(&catalog, &linked).unwrap());
        assert!(!selected.matches_saved_lead_root(&catalog, &other).unwrap());
        // Even a stale session with the same saved ID cannot authorize a different Git repository.
        let stale = Project::open(other).unwrap().registered(saved);
        assert!(!stale.matches_saved_lead_root(&catalog, &main).unwrap());
        let second = root.join("second");
        repo.worktree("second", &second, None).unwrap();
        register_task_checkout(&selected, second.clone(), &mut catalog).unwrap();
        let task = Project::open(second).unwrap();
        assert_eq!(
            catalog.review_key(&task.root, &task.folder),
            Some(current.info.repo_key.as_str())
        );
    }

    #[test]
    fn creating_a_task_authorizes_only_the_new_linked_checkout() {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("main");
        let linked = dir.path().join("B");
        let other = dir.path().join("other");
        let repo = git2::Repository::init(&main).unwrap();
        fs::write(main.join("base.txt"), "base").unwrap();
        commit(&repo, &["base.txt"]);
        repo.worktree("B", &linked, None).unwrap();
        git2::Repository::clone(main.to_str().unwrap(), &other).unwrap();
        let current = Project::open(main.canonicalize().unwrap()).unwrap();
        let mut catalog = ProjectCatalog::default();
        register_task_checkout(&current, linked.canonicalize().unwrap(), &mut catalog).unwrap();
        assert!(
            register_task_checkout(&current, other.canonicalize().unwrap(), &mut catalog).is_err()
        );
        assert_eq!(catalog.roots(), vec![linked.canonicalize().unwrap()]);
        assert!(catalog.authorizes_path(&linked.canonicalize().unwrap()));
        assert!(catalog.list().is_empty());
        assert_eq!(current.root, main.canonicalize().unwrap());
    }

    #[test]
    fn discoverable_external_worktrees_require_separate_registered_execution_roots() {
        let root = tempfile::tempdir().unwrap();
        let main = root.path().join("main");
        let authorized = root.path().join("one");
        let pending = root.path().join("two");
        let repo = git2::Repository::init(&main).unwrap();
        fs::write(main.join("base.txt"), "base").unwrap();
        commit(&repo, &["base.txt"]);
        for (branch, path) in [("one", &authorized), ("two", &pending)] {
            repo.worktree(branch, path, None).unwrap();
            fs::create_dir_all(path.join("apps/frontend")).unwrap();
        }
        let scope = crate::commands::local_agent_sessions::project_scope(&main).unwrap();
        let child = |root: &Path| root.join("apps/frontend");
        assert!(scope.match_cwd(&child(&authorized)).is_some());
        assert!(scope.match_cwd(&child(&pending)).is_some());
        let mut catalog = ProjectCatalog::default();
        let register = |catalog: &mut ProjectCatalog, path: &Path| {
            let project = Project::open(path.canonicalize().unwrap()).unwrap();
            catalog
                .register(&project.root, &project.folder, &project.info.repo_key, None)
                .unwrap();
        };
        register(&mut catalog, &main);
        register(&mut catalog, &authorized);
        assert!(catalog.authorizes_path(&child(&authorized).canonicalize().unwrap()));
        assert!(!catalog.authorizes_path(&child(&pending).canonicalize().unwrap()));
        register(&mut catalog, &pending);
        assert!(catalog.authorizes_path(&child(&pending).canonicalize().unwrap()));
    }

    #[test]
    fn canonical_local_drive_prefix_is_distinct_from_network_and_device_namespaces() {
        assert_eq!(local_workspace_path(r"\\?\C:\repo"), cfg!(windows));
        for path in [
            r"\\server\share",
            r"\\?\UNC\server\repo",
            r"\\.\pipe\example",
            "//server/share",
        ] {
            assert!(!local_workspace_path(path));
        }
    }

    #[test]
    fn resolves_only_files_within_the_active_review_root() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().join("project");
        let sibling = temporary.path().join("project-other");
        fs::create_dir_all(root.join("source files")).unwrap();
        fs::create_dir(&sibling).unwrap();
        fs::write(root.join("source files/main.ts"), "const example = 1;\n").unwrap();
        fs::write(sibling.join("outside.ts"), "\n").unwrap();
        let project = Project::open(root.clone()).unwrap();

        assert_eq!(
            resolve_review_file_path(&project, &root.join("source files/main.ts"), None).unwrap(),
            Some("source files/main.ts".into())
        );
        assert_eq!(
            resolve_review_file_path(
                &project,
                &root.join("source files/../source files/./main.ts"),
                None
            )
            .unwrap(),
            Some("source files/main.ts".into())
        );
        for path in [
            PathBuf::from("source files/main.ts"),
            root.join("source files"),
            root.join("missing.ts"),
            root.join("../project-other/outside.ts"),
            sibling.join("outside.ts"),
        ] {
            assert_eq!(
                resolve_review_file_path(&project, &path, None).unwrap(),
                None
            );
        }
        assert_eq!(
            resolve_review_file_path(&project, Path::new("./source files/main.ts"), Some(&root))
                .unwrap(),
            Some("source files/main.ts".into())
        );
        assert_eq!(
            resolve_review_file_path(
                &project,
                Path::new("../source files/main.ts"),
                Some(&root.join("source files"))
            )
            .unwrap(),
            Some("source files/main.ts".into())
        );
        for (path, cwd) in [
            ("../project-other/outside.ts", root.as_path()),
            ("../project/source files/main.ts", sibling.as_path()),
            ("missing/../source files/main.ts", root.as_path()),
            ("~/source files/main.ts", root.as_path()),
        ] {
            assert_eq!(
                resolve_review_file_path(&project, Path::new(path), Some(cwd)).unwrap(),
                None
            );
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&sibling, root.join("linked")).unwrap();
            std::os::unix::fs::symlink(sibling.join("outside.ts"), root.join("link.ts")).unwrap();
            for path in [root.join("linked/outside.ts"), root.join("link.ts")] {
                assert_eq!(
                    resolve_review_file_path(&project, &path, None).unwrap(),
                    None
                );
            }
            assert_eq!(
                resolve_review_file_path(
                    &project,
                    Path::new("linked/../source files/main.ts"),
                    Some(&root)
                )
                .unwrap(),
                None
            );
        }
    }

    #[tokio::test]
    async fn switching_projects_cancels_languages_and_preserves_grants() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let state = ReviewState::default();
        let select = |path: &Path| {
            state
                .0
                .lock()
                .unwrap()
                .activate(Project::open(path.to_path_buf()).unwrap())
        };
        let definitions =
            |project: &Arc<Project>| Arc::clone(&project.languages.lock().unwrap().definitions);

        let project = select(first.path());
        let first_services = definitions(&project);
        assert!(matches!(
            first_services.status().await,
            LanguageServiceStatus::Disabled
        ));
        project.start_language_services(&first_services);
        assert!(project.languages.lock().unwrap().warmup.is_none());
        first_services.enabled.store(true, Ordering::Relaxed);
        project.start_language_services(&first_services);
        assert!(project.languages.lock().unwrap().warmup.is_some());

        let other = select(second.path());
        project.start_language_services(&first_services);
        assert!(project.languages.lock().unwrap().warmup.is_none());
        assert!(other.languages.lock().unwrap().warmup.is_none());
        assert_eq!(first_services.while_running(async { true }).await, None);

        let reopened = select(&first.path().join("."));
        assert_ne!(reopened.info.id, project.info.id);
        let reopened_services = definitions(&reopened);
        assert!(reopened_services.is_enabled());
        reopened.start_language_services(&reopened_services);
        assert!(reopened.languages.lock().unwrap().warmup.is_some());
    }

    #[tokio::test]
    async fn offline_mode_prevents_startup_and_cancels_active_language_work() {
        let directory = tempfile::tempdir().unwrap();
        let project =
            ReviewSession::default().activate(Project::open(directory.path().into()).unwrap());
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let mut settings = crate::AppSettings::default();
        settings.privacy.offline_mode = true;
        store.save_app_settings(&settings).await.unwrap();
        assert!(
            project
                .language_access(&store, None, true)
                .await
                .unwrap()
                .is_none()
        );

        settings.privacy.offline_mode = false;
        store.save_app_settings(&settings).await.unwrap();
        let online = project
            .language_access(&store, None, true)
            .await
            .unwrap()
            .unwrap();
        online.enabled.store(true, Ordering::Relaxed);
        project.start_language_services(&online);
        assert!(project.languages.lock().unwrap().warmup.is_some());

        settings.privacy.offline_mode = true;
        store.save_app_settings(&settings).await.unwrap();
        let cancelled = tokio::time::timeout(
            Duration::from_secs(4),
            online.while_running(std::future::pending::<()>()),
        )
        .await
        .unwrap();
        assert_eq!(cancelled, None);
        assert!(
            project
                .language_access(&store, None, false)
                .await
                .unwrap()
                .is_none()
        );
        assert!(project.languages.lock().unwrap().warmup.is_none());

        settings.privacy.offline_mode = false;
        store.save_app_settings(&settings).await.unwrap();
        let resumed = project
            .language_access(&store, None, false)
            .await
            .unwrap()
            .unwrap();
        assert!(resumed.is_enabled());
        assert!(project.languages.lock().unwrap().warmup.is_some());
    }

    #[test]
    fn source_and_edit_limits_use_raw_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let project = Project::open(temp.path().to_owned()).unwrap();
        for size in [
            MAX_FILE_BYTES,
            MAX_FILE_BYTES + 1,
            crate::text_file::MAX_TEXT,
            crate::text_file::MAX_TEXT + 1,
        ] {
            let text = "a".repeat(usize::try_from(size).unwrap());
            fs::write(temp.path().join("main.ts"), text).unwrap();
            let doc = project
                .read_review_file("main.ts", false, None, false)
                .unwrap();
            assert_eq!(doc.edit_version.is_some(), size <= MAX_FILE_BYTES);
            assert_eq!(
                matches!(doc.after, FileVersion::Text(_)),
                size <= crate::text_file::MAX_TEXT
            );
        }
    }

    #[test]
    fn only_editable_sources_provide_the_version_for_saving() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let project = Project::open(root.to_owned()).unwrap();
        let read = || {
            project
                .read_review_file("main.ts", false, None, false)
                .unwrap()
        };
        for unsafe_content in [&b"\0"[..], &[0xff], b"one\r\ntwo\n", b"%PDF-1.4"] {
            fs::write(root.join("main.ts"), unsafe_content).unwrap();
            assert!(read().edit_version.is_none());
        }
        fs::write(root.join("main.ts"), "\u{feff}one\r\n").unwrap();
        let doc = read();
        let token = doc.edit_version.as_deref().unwrap();
        assert_eq!(serde_json::to_value(&doc).unwrap()["editVersion"], token);
        let saved = crate::text_file::save(
            &project.directory().unwrap().dir,
            "main.ts",
            "two\n",
            Some(token),
            MAX_FILE_BYTES,
        )
        .unwrap();
        assert_eq!(read().edit_version, Some(saved.version));
        assert_eq!(
            fs::read_to_string(root.join("main.ts")).unwrap(),
            "\u{feff}two\r\n"
        );
    }

    #[test]
    fn directory_marks_ignored_entries_and_stops_compaction_at_rule_boundaries() {
        for with_git in [true, false] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            let repo = with_git.then(|| git2::Repository::init(root).unwrap());
            fs::create_dir_all(root.join("web/dist/assets")).unwrap();
            fs::write(root.join("web/dist/assets/app.js"), "").unwrap();
            fs::write(root.join("web/.gitignore"), "/dist/\n!keep.log\n").unwrap();
            fs::write(root.join(".gitignore"), "*.log\n").unwrap();
            fs::write(root.join("web/keep.log"), "").unwrap();
            fs::write(root.join("web/debug.log"), "").unwrap();
            let project = Project::open(root.to_owned()).unwrap();
            let read = |path, name| {
                read_review_directory(&project, path, Some(CompactFolders::Visible))
                    .unwrap()
                    .entries
                    .into_iter()
                    .find(|entry| entry.name == name)
                    .unwrap()
            };
            let web = read("", "web");
            assert!(!web.ignored);
            assert!(web.compact_segments.is_empty());
            let dist = read("web", "dist");
            assert!(dist.ignored);
            assert_eq!(dist.compact_segments, ["assets"]);
            assert!(read("web/dist/assets", "app.js").ignored);
            assert!(read("web", "debug.log").ignored);
            assert!(!read("web", "keep.log").ignored);
            fs::remove_file(root.join("web/debug.log")).unwrap();
            fs::remove_file(root.join("web/keep.log")).unwrap();
            assert!(read("", "web").compact_segments.is_empty());
            fs::write(root.join("web/.gitignore"), "").unwrap();
            assert_eq!(read("", "web").compact_segments, ["dist", "assets"]);
            if let Some(repo) = repo {
                commit(&repo, &["web/dist/assets/app.js"]);
                fs::write(root.join(".gitignore"), "dist/\n").unwrap();
                fs::write(root.join("web/dist/assets/local.js"), "").unwrap();
                assert!(!read("web", "dist").ignored);
                assert!(!read("web/dist/assets", "app.js").ignored);
                assert!(read("web/dist/assets", "local.js").ignored);
            }
        }
    }

    #[test]
    fn compact_directory_listing_respects_visible_siblings_and_probe_limits() {
        let temp = tempfile::tempdir().unwrap();
        for path in [
            "src/test/java/com/wahool/erp/web/feign",
            "src/test/java/com/wahool/erp/web/gateway",
            "src/test/resources",
        ] {
            fs::create_dir_all(temp.path().join(path)).unwrap();
        }
        fs::write(temp.path().join("src/test/java/.keep"), "").unwrap();
        let project = Project::open(temp.path().to_owned()).unwrap();
        let read = |compact| read_review_directory(&project, "src/test", compact).unwrap();
        let folder = read(Some(CompactFolders::Visible));
        assert_eq!(folder.entries[0].path, "src/test/java");
        assert_eq!(
            folder.entries[0].compact_segments,
            ["com", "wahool", "erp", "web"]
        );
        assert_eq!(folder.entries[1].name, "resources");
        assert!(folder.entries[1].compact_segments.is_empty());
        assert!(
            read(Some(CompactFolders::All)).entries[0]
                .compact_segments
                .is_empty()
        );
        assert!(read(None).entries[0].compact_segments.is_empty());

        fs::write(temp.path().join("src/test/java/com/readme.md"), "").unwrap();
        assert_eq!(
            read(Some(CompactFolders::Visible)).entries[0].compact_segments,
            ["com"]
        );
        let root = project.directory().unwrap();
        let parent = open_nested_directory(&root.dir, Path::new("src/test")).unwrap();
        let mut remaining = 1;
        assert!(
            compact_folder_segments(
                &parent,
                &folder.entries[0],
                CompactFolders::Visible,
                &mut remaining,
                &TreeIgnore::default(),
            )
            .is_empty()
        );
        assert_eq!(remaining, 0);
    }

    pub(super) fn commit(repo: &git2::Repository, paths: &[&str]) -> Oid {
        let mut index = repo.index().unwrap();
        for path in paths {
            index.add_path(Path::new(path)).unwrap();
        }
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let signature = git2::Signature::now("Review Fixture", "fixture@example.invalid").unwrap();
        let parent = repo.head().ok().map(|head| head.peel_to_commit().unwrap());
        repo.commit(
            Some("HEAD"),
            &signature,
            &signature,
            "Fixture baseline",
            &tree,
            &parent.iter().collect::<Vec<_>>(),
        )
        .unwrap()
    }

    #[test]
    fn review_pinned_baseline_staged_untracked_modified_removed_and_stale_files() {
        let temp = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(temp.path()).unwrap();
        for (path, content) in [
            ("service.go", "package old\n"),
            ("drop.php", "<?php\n"),
            ("stage.py", "original = True\n"),
            ("old.java", "public class CodeReviewFixture {}\n"),
        ] {
            fs::write(temp.path().join(path), content).unwrap();
        }
        let base = commit(&repo, &["service.go", "drop.php", "stage.py", "old.java"]);
        let project = Project::open(temp.path().to_owned()).unwrap();
        assert_eq!(project.changes.lock().unwrap().baseline.commit, Some(base));
        let index_paths = project_paths(&project).unwrap();
        assert_eq!(
            index_paths.paths,
            ["drop.php", "old.java", "service.go", "stage.py"]
        );
        assert!(!index_paths.limited);
        fs::write(temp.path().join("service.go"), "package newer\n").unwrap();
        fs::write(temp.path().join("stage.py"), "original = False\n").unwrap();
        fs::rename(temp.path().join("old.java"), temp.path().join("new.java")).unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("stage.py")).unwrap();
        index.remove_path(Path::new("old.java")).unwrap();
        index.add_path(Path::new("new.java")).unwrap();
        index.write().unwrap();
        fs::write(temp.path().join("stage.py"), "original = True\n").unwrap();
        fs::remove_file(temp.path().join("drop.php")).unwrap();
        fs::create_dir(temp.path().join("models")).unwrap();
        fs::write(
            temp.path().join("models/orders.sql"),
            "select paid_at from orders;\n",
        )
        .unwrap();

        let index_at_start = fs::read(repo.path().join("index")).unwrap();
        let changes = project.refresh().unwrap();
        assert!(!changes.limited);
        let find = |path| {
            changes
                .files
                .iter()
                .find(|entry| entry.path == path)
                .unwrap()
        };
        assert!(matches!(find("service.go").kind, ChangeKind::Modified));
        assert!(matches!(find("drop.php").kind, ChangeKind::Deleted));
        assert!(matches!(find("models/orders.sql").kind, ChangeKind::Added));
        assert!(matches!(find("new.java").kind, ChangeKind::Renamed));
        assert_eq!(find("new.java").previous_path.as_deref(), Some("old.java"));
        assert!(!changes.files.iter().any(|entry| entry.path == "old.java"));
        let deleted = project.read("drop.php", true).unwrap();
        assert!(matches!(deleted.before, Some(FileVersion::Text(_))));
        assert!(matches!(deleted.after, FileVersion::Missing));
        let staged = project.read("stage.py", true).unwrap();
        assert!(staged.index_only);
        assert!(matches!(staged.after, FileVersion::Text(text) if text.contains("False")));
        let added = project.read("models/orders.sql", true).unwrap();
        assert!(matches!(added.before, Some(FileVersion::Missing)));
        assert_eq!(fs::read(repo.path().join("index")).unwrap(), index_at_start);
        assert_eq!(repo.head().unwrap().target(), Some(base));
        fs::write(temp.path().join("service.go"), "package newest\n").unwrap();
        assert_eq!(
            project.read("service.go", true).err().as_deref(),
            Some(STALE)
        );
        project.refresh().unwrap();
        assert_ne!(
            project.read("service.go", true).unwrap().evidence,
            find("service.go").evidence
        );
        let newer = commit(&repo, &["service.go", "models/orders.sql"]);
        assert_ne!(newer, base);
        project.refresh().unwrap();
        assert_eq!(
            project.read("service.go", true).err().as_deref(),
            Some(STALE)
        );
        let previous = project
            .read_review_file("service.go", true, None, true)
            .unwrap();
        assert!(
            matches!(previous.before, Some(FileVersion::Text(text)) if text == "package old\n")
        );
    }

    fn index_request(changes: &Changes, comparison: Comparison, path: &str) -> IndexChange {
        let files = match comparison {
            Comparison::Staged => &changes.staged,
            Comparison::Unstaged => &changes.unstaged,
        };
        let change = files.iter().find(|change| change.path == path).unwrap();
        IndexChange {
            path: path.into(),
            comparison,
            evidence: change.evidence.clone().unwrap(),
            index_revision: changes.git.as_ref().unwrap().index_revision.clone(),
        }
    }

    fn index_text(repo: &git2::Repository, path: &str) -> Option<String> {
        let mut index = repo.index().unwrap();
        index.read(true).unwrap();
        let entry = index.get_path(Path::new(path), 0)?;
        Some(String::from_utf8(repo.find_blob(entry.id).unwrap().content().to_vec()).unwrap())
    }

    fn restore_request(changes: &Changes, paths: &[&str]) -> RestoreChanges {
        RestoreChanges {
            index_revision: changes.git.as_ref().unwrap().index_revision.clone(),
            files: paths
                .iter()
                .map(|path| {
                    let request = index_request(changes, Comparison::Unstaged, path);
                    RestoreChange {
                        path: request.path,
                        evidence: request.evidence,
                    }
                })
                .collect(),
        }
    }

    #[test]
    fn stage_hunks_only_writes_verified_ranges_from_the_displayed_index() {
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        repo.config()
            .unwrap()
            .set_bool("core.autocrlf", false)
            .unwrap();
        let path = root.path().join("a.txt");
        fs::write(&path, "base\nkeep\nlast\n").unwrap();
        commit(&repo, &["a.txt"]);
        fs::write(&path, "first\nkeep\nlast\n").unwrap();
        fs::write(root.path().join("other"), "earlier").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("a.txt")).unwrap();
        index.add_path(Path::new("other")).unwrap();
        index.write().unwrap();
        let worktree = "new\nkeep\nchanged";
        fs::write(&path, worktree).unwrap();
        let project = Project::open(root.path().to_path_buf()).unwrap();
        let changes = project.refresh().unwrap();
        let request = index_request(&changes, Comparison::Unstaged, "a.txt");
        let pieces = project
            .read_review_file("a.txt", true, Some(Comparison::Unstaged), false)
            .unwrap()
            .stage_hunks
            .unwrap();
        assert_eq!(pieces.len(), 2);
        let ids = [pieces[1].id.clone()];
        let stage = |ids: &[String]| project.change_index_selection(&request, Some(ids));
        assert_eq!(stage(&[]).unwrap_err(), STALE);
        assert_eq!(stage(&[ids[0].clone(), ids[0].clone()]).unwrap_err(), STALE);
        assert_eq!(stage(&["forged".into()]).unwrap_err(), STALE);
        fs::write(&path, "newer\n").unwrap();
        assert_eq!(stage(&ids).unwrap_err(), STALE);
        fs::write(&path, worktree).unwrap();
        assert_eq!(
            index_text(&repo, "a.txt").as_deref(),
            Some("first\nkeep\nlast\n")
        );
        stage(&ids).unwrap();
        assert_eq!(stage(&ids).unwrap_err(), STALE);
        assert_eq!(
            index_text(&repo, "a.txt").as_deref(),
            Some("first\nkeep\nchanged")
        );
        assert_eq!(index_text(&repo, "other").as_deref(), Some("earlier"));
        assert_eq!(fs::read_to_string(path).unwrap(), worktree);
        assert!(!repo.path().join("index.lock").exists());
    }

    #[test]
    fn commit_scope_refuses_truncated_staged_entries() {
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        let mut index = repo.index().unwrap();
        let blob = repo.blob(b"new\n").unwrap();
        for n in 0..=MAX_CHANGES {
            review_index::set_entry(
                &mut index,
                Path::new(&format!("{n:04}.txt")),
                Some((blob, 0o100_644)),
            )
            .unwrap();
        }
        index.write().unwrap();
        let project = Project::open(root.path().to_path_buf()).unwrap();
        let changes = project.refresh().unwrap();
        let git = changes.git.unwrap();
        assert_eq!(git.staged_count, MAX_CHANGES + 1);
        assert_eq!(changes.staged.len(), MAX_CHANGES);
        assert!(git.staged_limited);
        assert!(
            verify_commit_scope(&repo, &index, &git.index_revision)
                .unwrap_err()
                .starts_with("git_commit_incomplete::")
        );
    }

    #[test]
    fn restores_multiple_literal_paths_from_index_and_preserves_other_work() {
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        repo.config()
            .unwrap()
            .set_bool("core.autocrlf", false)
            .unwrap();
        fs::write(
            root.path().join(".gitattributes"),
            "src/removed.txt text eol=crlf\n",
        )
        .unwrap();
        fs::create_dir(root.path().join("src")).unwrap();
        for path in ["report[1].txt", "report1.txt", "src/removed.txt"] {
            fs::write(root.path().join(path), "committed\n").unwrap();
        }
        commit(&repo, &["report[1].txt", "report1.txt", "src/removed.txt"]);
        fs::write(root.path().join("report[1].txt"), "staged\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("report[1].txt")).unwrap();
        index.write().unwrap();
        let index_before = fs::read(repo.path().join("index")).unwrap();
        for path in ["report[1].txt", "report1.txt", "untracked.txt"] {
            fs::write(root.path().join(path), "working\n").unwrap();
        }
        fs::remove_file(root.path().join("src/removed.txt")).unwrap();
        fs::remove_dir(root.path().join("src")).unwrap();

        let project = Project::open(root.path().to_path_buf()).unwrap();
        let snapshot = project.refresh_changes(false).unwrap();
        let request = restore_request(&snapshot, &["report[1].txt", "src/removed.txt"]);
        assert_eq!(project.restore_worktree(&request).unwrap().restored, 2);
        assert_eq!(
            fs::read_to_string(root.path().join("report[1].txt")).unwrap(),
            "staged\n"
        );
        assert_eq!(
            fs::read_to_string(root.path().join("src/removed.txt")).unwrap(),
            "committed\r\n"
        );
        for path in ["report1.txt", "untracked.txt"] {
            assert_eq!(
                fs::read_to_string(root.path().join(path)).unwrap(),
                "working\n"
            );
        }
        assert_eq!(fs::read(repo.path().join("index")).unwrap(), index_before);
        assert!(!repo.path().join("index.lock").exists());
    }

    #[test]
    fn discards_a_mixed_batch_and_preserves_the_index_and_other_files() {
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        repo.config()
            .unwrap()
            .set_bool("core.autocrlf", false)
            .unwrap();
        let tracked = root.path().join("tracked.txt");
        let added = root.path().join("new[1].txt");
        let other = root.path().join("new1.txt");
        let staged = root.path().join("staged.txt");
        fs::write(&tracked, "committed\n").unwrap();
        commit(&repo, &["tracked.txt"]);
        for path in [&tracked, &added, &other, &staged] {
            fs::write(path, "working\n").unwrap();
        }
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("staged.txt")).unwrap();
        index.write().unwrap();
        let index_before = fs::read(repo.path().join("index")).unwrap();

        let project = Project::open(root.path().to_path_buf()).unwrap();
        let snapshot = project.refresh_changes(false).unwrap();
        let staged_change = index_request(&snapshot, Comparison::Staged, "staged.txt");
        let forged = RestoreChanges {
            index_revision: staged_change.index_revision,
            files: vec![RestoreChange {
                path: staged_change.path,
                evidence: staged_change.evidence,
            }],
        };
        assert!(matches!(project.restore_worktree(&forged), Err(error) if error == STALE));

        let request = restore_request(&snapshot, &["tracked.txt", "new[1].txt"]);
        assert_eq!(project.restore_worktree(&request).unwrap().restored, 2);
        assert!(!added.exists());
        assert_eq!(fs::read_to_string(tracked).unwrap(), "committed\n");
        assert_eq!(fs::read_to_string(staged).unwrap(), "working\n");
        assert_eq!(fs::read_to_string(other).unwrap(), "working\n");
        assert_eq!(fs::read(repo.path().join("index")).unwrap(), index_before);
    }

    #[test]
    fn deletes_an_untracked_file_before_the_first_commit() {
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        let path = root.path().join("first.txt");
        fs::write(&path, "draft\n").unwrap();
        assert!(!repo.path().join("index").exists());

        let project = Project::open(root.path().to_path_buf()).unwrap();
        let snapshot = project.refresh_changes(false).unwrap();
        let request = restore_request(&snapshot, &["first.txt"]);
        assert_eq!(project.restore_worktree(&request).unwrap().restored, 1);
        assert!(!path.exists());
        assert!(!repo.path().join("index").exists());
    }

    #[test]
    fn rejects_stale_batches_before_changing_any_file() {
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        let first = root.path().join("first.txt");
        let second = root.path().join("second.txt");
        fs::write(&first, "committed\n").unwrap();
        fs::write(&second, "committed\n").unwrap();
        commit(&repo, &["first.txt", "second.txt"]);
        fs::write(&first, "working\n").unwrap();
        fs::write(&second, "working\n").unwrap();
        fs::write(root.path().join("new.txt"), "untracked\n").unwrap();
        let project = Project::open(root.path().to_path_buf()).unwrap();
        let snapshot = project.refresh_changes(false).unwrap();
        fs::write(&second, "newer edit\n").unwrap();
        let request = restore_request(&snapshot, &["first.txt", "second.txt"]);
        assert!(matches!(project.restore_worktree(&request), Err(error) if error == STALE));
        assert_eq!(fs::read_to_string(&first).unwrap(), "working\n");
        assert_eq!(fs::read_to_string(&second).unwrap(), "newer edit\n");

        let request = restore_request(&snapshot, &["first.txt", "new.txt"]);
        fs::write(root.path().join(".gitignore"), "new.txt\n").unwrap();
        assert!(matches!(project.restore_worktree(&request), Err(error) if error == STALE));
        assert_eq!(fs::read_to_string(first).unwrap(), "working\n");
        assert_eq!(
            fs::read_to_string(root.path().join("new.txt")).unwrap(),
            "untracked\n"
        );
        assert!(!repo.path().join("index.lock").exists());
    }

    #[cfg(target_os = "macos")]
    fn git_diff(root: &Path, staged: bool) -> String {
        let mut command = std::process::Command::new("/usr/bin/git");
        command
            .current_dir(root)
            .args(["diff", "--no-color", "--no-ext-diff", "--no-textconv"]);
        if staged {
            command.arg("--cached");
        }
        let output = command.output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    #[test]
    fn bulk_index_preserves_worktree_changes_and_honors_ignores() {
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        repo.config()
            .unwrap()
            .set_bool("core.ignorecase", true)
            .unwrap();
        let dir = root.path();
        fs::write(dir.join(".gitignore"), "*.tmp\n").unwrap();
        fs::write(dir.join("tracked"), "base").unwrap();
        fs::write(dir.join("Z-deleted"), "base").unwrap();
        commit(&repo, &[".gitignore", "tracked", "Z-deleted"]);
        fs::write(dir.join("tracked"), "work").unwrap();
        fs::remove_file(dir.join("Z-deleted")).unwrap();
        fs::write(dir.join("ignored.tmp"), "ignored").unwrap();
        fs::write(dir.join(".new"), [0, 255]).unwrap();
        let project = Project::open(dir.into()).unwrap();
        let original = project.refresh().unwrap().git.unwrap().index_revision;
        assert_eq!(original, project.git_revision().unwrap());
        project
            .change_all_index(Comparison::Unstaged, &original)
            .unwrap();
        assert_eq!(index_text(&repo, "tracked").as_deref(), Some("work"));
        let index = repo.index().unwrap();
        assert!(index.get_path(Path::new("Z-deleted"), 0).is_none());
        assert!(index.get_path(Path::new("ignored.tmp"), 0).is_none());
        let blob = index.get_path(Path::new(".new"), 0).unwrap().id;
        assert_eq!(repo.find_blob(blob).unwrap().content(), &[0, 255]);
        assert_eq!(
            project
                .change_all_index(Comparison::Staged, &original)
                .unwrap_err(),
            STALE
        );
        fs::write(dir.join("tracked"), "newer working edit").unwrap();
        project
            .change_all_index(Comparison::Staged, &project.git_revision().unwrap())
            .unwrap();
        assert_eq!(index_text(&repo, "tracked").as_deref(), Some("base"));
        assert_eq!(index_text(&repo, "Z-deleted").as_deref(), Some("base"));
        assert!(
            repo.index()
                .unwrap()
                .get_path(Path::new(".new"), 0)
                .is_none()
        );
        assert_eq!(fs::read(dir.join(".new")).unwrap(), [0, 255]);
        assert_eq!(
            fs::read_to_string(dir.join("tracked")).unwrap(),
            "newer working edit"
        );
        assert!(!dir.join("Z-deleted").exists());
    }

    #[test]
    fn bulk_index_preserves_sparse_checkout_entries() {
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        let sparse = Path::new("outside.txt");
        let dir = root.path();
        fs::write(dir.join(sparse), "outside cone").unwrap();
        fs::write(dir.join("tracked.txt"), "base").unwrap();
        commit(&repo, &["outside.txt", "tracked.txt"]);
        let mut index = repo.index().unwrap();
        let mut original = index.get_path(sparse, 0).unwrap();
        original.flags_extended |= 1 << 14; // CE_SKIP_WORKTREE
        index.add(&original).unwrap();
        index.write().unwrap();
        fs::remove_file(dir.join(sparse)).unwrap();
        fs::write(dir.join("tracked.txt"), "changed").unwrap();

        let project = Project::open(dir.into()).unwrap();
        for (comparison, content) in [
            (Comparison::Unstaged, "changed"),
            (Comparison::Staged, "base"),
        ] {
            project
                .change_all_index(comparison, &project.git_revision().unwrap())
                .unwrap();
            index.read(true).unwrap();
            let entry = index.get_path(sparse, 0).unwrap();
            assert_eq!(entry.id, original.id);
            assert_ne!(entry.flags_extended & (1 << 14), 0);
            assert!(!dir.join(sparse).exists());
            assert_eq!(index_text(&repo, "tracked.txt").as_deref(), Some(content));
        }
    }

    #[test]
    fn bulk_index_leaves_submodule_pointers_outside_code_review() {
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        let dir = root.path();
        let pointer = Path::new("vendor");
        let mut submodule = repo
            .submodule("https://example.invalid/vendor.git", pointer, true)
            .unwrap();
        let nested = submodule.open().unwrap();
        fs::write(dir.join(pointer).join("source.txt"), "first").unwrap();
        let original = commit(&nested, &["source.txt"]);
        submodule.add_finalize().unwrap();
        fs::write(dir.join("tracked.txt"), "base").unwrap();
        commit(&repo, &["tracked.txt"]);

        fs::write(dir.join(pointer).join("source.txt"), "second").unwrap();
        let next = commit(&nested, &["source.txt"]);
        fs::write(dir.join("tracked.txt"), "changed").unwrap();
        let project = Project::open(dir.into()).unwrap();
        let before = project.refresh().unwrap();
        assert_eq!(before.unstaged.len(), 1);
        assert_eq!(before.unstaged[0].path, "tracked.txt");
        project
            .change_all_index(Comparison::Unstaged, &before.git.unwrap().index_revision)
            .unwrap();
        let mut index = repo.index().unwrap();
        index.read(true).unwrap();
        assert_eq!(index.get_path(pointer, 0).unwrap().id, original);
        assert_eq!(index_text(&repo, "tracked.txt").as_deref(), Some("changed"));

        repo.find_submodule("vendor")
            .unwrap()
            .add_to_index(true)
            .unwrap();
        index.read(true).unwrap();
        assert_eq!(index.get_path(pointer, 0).unwrap().id, next);
        let before = project.refresh().unwrap();
        assert_eq!(before.staged.len(), 1);
        assert_eq!(before.staged[0].path, "tracked.txt");
        project
            .change_all_index(Comparison::Staged, &before.git.unwrap().index_revision)
            .unwrap();
        index.read(true).unwrap();
        assert_eq!(index.get_path(pointer, 0).unwrap().id, next);
        assert_eq!(index_text(&repo, "tracked.txt").as_deref(), Some("base"));
    }

    #[cfg(unix)]
    #[test]
    fn stage_all_honors_core_filemode() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        repo.config()
            .unwrap()
            .set_bool("core.filemode", false)
            .unwrap();
        let path = Path::new("script.sh");
        let file = root.path().join(path);
        fs::write(&file, "base").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        commit(&repo, &["script.sh"]);
        fs::write(&file, "changed").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();

        let project = Project::open(root.path().into()).unwrap();
        project
            .change_all_index(Comparison::Unstaged, &project.git_revision().unwrap())
            .unwrap();
        let mut index = repo.index().unwrap();
        index.read(true).unwrap();
        assert_eq!(
            index.get_path(path, 0).unwrap().mode,
            u32::from(FileMode::Blob)
        );
        assert_eq!(index_text(&repo, "script.sh").as_deref(), Some("changed"));
    }

    #[test]
    fn bulk_index_handles_replacing_a_file_with_a_directory() {
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        let path = root.path().join("entry");
        fs::write(&path, "base").unwrap();
        commit(&repo, &["entry"]);
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        fs::write(path.join("nested"), "new").unwrap();

        let project = Project::open(root.path().into()).unwrap();
        project
            .change_all_index(Comparison::Unstaged, &project.git_revision().unwrap())
            .unwrap();
        let mut index = repo.index().unwrap();
        index.read(true).unwrap();
        assert!(index.get_path(Path::new("entry"), 0).is_none());
        assert_eq!(index_text(&repo, "entry/nested").as_deref(), Some("new"));

        project
            .change_all_index(Comparison::Staged, &project.git_revision().unwrap())
            .unwrap();
        index.read(true).unwrap();
        assert!(index.get_path(Path::new("entry/nested"), 0).is_none());
        assert_eq!(index_text(&repo, "entry").as_deref(), Some("base"));
        assert_eq!(fs::read_to_string(path.join("nested")).unwrap(), "new");
    }

    #[test]
    fn bulk_index_works_before_first_commit_and_aborts_unsupported_filters_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(dir.path()).unwrap();
        fs::write(dir.path().join("first"), "one").unwrap();
        let project = Project::open(dir.path().into()).unwrap();
        project
            .change_all_index(Comparison::Unstaged, &project.git_revision().unwrap())
            .unwrap();
        assert_eq!(index_text(&repo, "first").as_deref(), Some("one"));
        project
            .change_all_index(Comparison::Staged, &project.git_revision().unwrap())
            .unwrap();
        assert!(
            git2::Repository::open(dir.path())
                .unwrap()
                .index()
                .unwrap()
                .is_empty()
        );
        assert_eq!(fs::read_to_string(dir.path().join("first")).unwrap(), "one");
        fs::write(dir.path().join(".gitattributes"), "z filter=custom\n").unwrap();
        fs::write(dir.path().join("z"), "filtered").unwrap();
        let revision = project.git_revision().unwrap();
        assert_eq!(
            project
                .change_all_index(Comparison::Unstaged, &revision)
                .unwrap_err(),
            review_index::UNSUPPORTED
        );
        assert!(
            git2::Repository::open(dir.path())
                .unwrap()
                .index()
                .unwrap()
                .is_empty()
        );
        assert_eq!(project.git_revision().unwrap(), revision);
    }

    #[test]
    fn compares_partial_staging_and_writes_only_the_reviewed_git_index() {
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        let file = root.path().join("orders.sql");
        fs::write(&file, "base\n").unwrap();
        let base = commit(&repo, &["orders.sql"]);
        fs::write(&file, "staged\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("orders.sql")).unwrap();
        index.write().unwrap();
        fs::write(&file, "working\n").unwrap();
        let project = Project::open(root.path().into()).unwrap();
        let changes = project.refresh().unwrap();
        let staged = project
            .read_comparison("orders.sql", true, Some(Comparison::Staged))
            .unwrap();
        let unstaged = project
            .read_comparison("orders.sql", true, Some(Comparison::Unstaged))
            .unwrap();
        assert!(matches!(staged.before, Some(FileVersion::Text(text)) if text == "base\n"));
        assert!(matches!(staged.after, FileVersion::Text(text) if text == "staged\n"));
        assert!(matches!(unstaged.before, Some(FileVersion::Text(text)) if text == "staged\n"));
        assert!(matches!(unstaged.after, FileVersion::Text(text) if text == "working\n"));

        project
            .change_index(&index_request(&changes, Comparison::Unstaged, "orders.sql"))
            .unwrap();
        assert_eq!(
            index_text(&repo, "orders.sql").as_deref(),
            Some("working\n")
        );
        #[cfg(target_os = "macos")]
        {
            assert!(git_diff(root.path(), true).contains("+working"));
            assert!(git_diff(root.path(), false).is_empty());
        }
        let changes = project.refresh().unwrap();
        project
            .change_index(&index_request(&changes, Comparison::Staged, "orders.sql"))
            .unwrap();
        assert_eq!(index_text(&repo, "orders.sql").as_deref(), Some("base\n"));
        assert_eq!(fs::read_to_string(&file).unwrap(), "working\n");
        assert_eq!(repo.head().unwrap().target(), Some(base));
        #[cfg(target_os = "macos")]
        {
            assert!(git_diff(root.path(), true).is_empty());
            assert!(git_diff(root.path(), false).contains("+working"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn executable_bit_is_visible_before_and_after_staging() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        let script = root.path().join("run.sh");
        fs::write(&script, "echo demo\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o644)).unwrap();
        commit(&repo, &["run.sh"]);
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let project = Project::open(root.path().into()).unwrap();

        let current = project.refresh().unwrap();
        let working = project
            .read_comparison("run.sh", true, Some(Comparison::Unstaged))
            .unwrap();
        assert_eq!(working.executable_changed_to, Some(true));
        assert!(matches!(working.after, FileVersion::Text(text) if text == "echo demo\n"));
        project
            .change_index(&index_request(&current, Comparison::Unstaged, "run.sh"))
            .unwrap();
        let current = project.refresh().unwrap();
        let staged = project
            .read_comparison("run.sh", true, Some(Comparison::Staged))
            .unwrap();
        assert_eq!(staged.executable_changed_to, Some(true));
        assert_eq!(working.evidence, staged.evidence);
        project
            .change_index(&index_request(&current, Comparison::Staged, "run.sh"))
            .unwrap();
        assert_eq!(
            fs::metadata(script).unwrap().permissions().mode() & 0o777,
            0o755
        );
    }

    #[test]
    fn unstaging_preserves_other_git_index_flags_for_the_file() {
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        let path = Path::new("orders.sql");
        let worktree = root.path().join(path);
        fs::write(&worktree, "original\n").unwrap();
        commit(&repo, &["orders.sql"]);
        fs::write(&worktree, "staged\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(path).unwrap();
        let mut entry = index.get_path(path, 0).unwrap();
        // CE_VALID (assume-unchanged) and CE_SKIP_WORKTREE are user-managed.
        entry.flags |= 0x8000;
        entry.flags_extended |= 1 << 14;
        index.add(&entry).unwrap();
        index.write().unwrap();
        index.read(true).unwrap();
        let original = index.get_path(path, 0).unwrap();
        assert_eq!(original.flags & 0x8000, 0x8000);
        assert_eq!(original.flags_extended & (1 << 14), 1 << 14);

        let project = Project::open(root.path().into()).unwrap();
        let changes = project.refresh().unwrap();
        project
            .change_index(&index_request(&changes, Comparison::Staged, "orders.sql"))
            .unwrap();
        index.read(true).unwrap();
        let unstaged = index.get_path(path, 0).unwrap();
        assert_eq!(unstaged.flags & 0x8000, 0x8000);
        assert_eq!(unstaged.flags_extended & (1 << 14), 1 << 14);
        assert_eq!(
            index_text(&repo, "orders.sql").as_deref(),
            Some("original\n")
        );
        assert_eq!(fs::read_to_string(worktree).unwrap(), "staged\n");
    }

    #[test]
    fn rejects_stale_worktree_index_and_head_and_keeps_external_changes() {
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        let file = root.path().join("main.rs");
        let other = root.path().join("other");
        fs::write(&file, "base").unwrap();
        fs::write(&other, "base").unwrap();
        commit(&repo, &["main.rs", "other"]);
        let project = Project::open(root.path().into()).unwrap();
        fs::write(&file, "reviewed").unwrap();
        let changes = project.refresh().unwrap();
        let request = index_request(&changes, Comparison::Unstaged, "main.rs");
        let index_path = repo.path().join("index");
        let bytes = fs::read(&index_path).unwrap();
        fs::write(&file, "newer").unwrap();
        assert_eq!(project.change_index(&request).unwrap_err(), STALE);
        assert_eq!(fs::read(&index_path).unwrap(), bytes);
        fs::write(&file, "reviewed").unwrap();

        fs::write(repo.path().join("index.lock"), "another Git process").unwrap();
        assert_eq!(
            project.change_index(&request).unwrap_err(),
            "codeReviewIndexLocked"
        );
        assert_eq!(
            fs::read_to_string(repo.path().join("index.lock")).unwrap(),
            "another Git process"
        );
        fs::remove_file(repo.path().join("index.lock")).unwrap();

        fs::write(&other, "external").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("other")).unwrap();
        index.write().unwrap();
        let bytes = fs::read(&index_path).unwrap();
        assert_eq!(project.change_index(&request).unwrap_err(), STALE);
        assert_eq!(fs::read(&index_path).unwrap(), bytes);

        let changes = project.refresh().unwrap();
        let request = index_request(&changes, Comparison::Unstaged, "main.rs");
        let new_head = commit(&repo, &["other"]);
        assert!(project.refresh().unwrap().git.unwrap().baseline_changed);
        assert_eq!(project.change_index(&request).unwrap_err(), STALE);
        let current = project.refresh_changes(true).unwrap().git.unwrap();
        assert!(!current.baseline_changed);
        assert_eq!(current.baseline.unwrap(), new_head.to_string());
        assert_eq!(index_text(&repo, "other").as_deref(), Some("external"));
    }

    #[test]
    fn switches_registered_worktrees_and_keeps_commit_diffs_separate_from_the_index() {
        let root = tempfile::tempdir().unwrap();
        let primary = root.path().join("main");
        let linked = root.path().join("task");
        let repo = git2::Repository::init(&primary).unwrap();
        fs::write(primary.join("base.txt"), "base").unwrap();
        let base = commit(&repo, &["base.txt"]);
        repo.worktree("task", &linked, None).unwrap();
        let linked_repo = git2::Repository::open(&linked).unwrap();
        fs::write(primary.join("upstream.txt"), "upstream").unwrap();
        let upstream = commit(&repo, &["upstream.txt"]);
        repo.reference("refs/remotes/origin/main", upstream, false, "fixture")
            .unwrap();
        repo.reference_symbolic(
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
            false,
            "fixture",
        )
        .unwrap();

        let mut session = ReviewSession::default();
        let main = session.activate(Project::open(primary.clone()).unwrap());
        let task = session
            .switch_worktree(
                &main,
                Project::open(linked.canonicalize().unwrap()).unwrap(),
            )
            .unwrap();
        fs::write(linked.join("base.txt"), "committed").unwrap();
        let head = commit(&linked_repo, &["base.txt"]);
        fs::write(linked.join("base.txt"), "working").unwrap();
        let main_index = fs::read(repo.path().join("index")).unwrap();
        let snapshot = task.refresh().unwrap();
        let worktrees = &snapshot.git.as_ref().unwrap().worktrees;
        assert_eq!(worktrees.len(), 2);
        assert!(worktrees[0].primary && !worktrees[0].current);
        assert!(worktrees[1].current && !worktrees[1].primary);
        assert_eq!(worktrees[1].branch.as_deref(), Some("task"));
        let branch = snapshot.branch.as_ref().unwrap();
        assert_eq!(branch.target, "origin/main");
        assert_eq!(branch.base, base.to_string());
        assert_eq!(branch.head, head.to_string());
        assert_eq!(branch.files.len(), 1);
        let document = task.read_branch_file("base.txt").unwrap();
        assert!(matches!(document.before, Some(FileVersion::Text(text)) if text == "base"));
        assert!(matches!(document.after, FileVersion::Text(text) if text == "committed"));
        assert!(snapshot.staged.is_empty());
        assert_eq!(snapshot.previous_staged.as_ref().unwrap().len(), 1);
        let local = task.read("base.txt", true).unwrap();
        assert!(matches!(local.before, Some(FileVersion::Text(text)) if text == "committed"));
        assert!(matches!(local.after, FileVersion::Text(text) if text == "working"));

        task.change_index(&index_request(&snapshot, Comparison::Unstaged, "base.txt"))
            .unwrap();
        let linked_index = fs::read(linked_repo.path().join("index")).unwrap();
        let main_again = session
            .switch_worktree(
                &task,
                Project::open(primary.canonicalize().unwrap()).unwrap(),
            )
            .unwrap();
        let task_again = session
            .switch_worktree(
                &main_again,
                Project::open(linked.canonicalize().unwrap()).unwrap(),
            )
            .unwrap();
        let returned = task_again.refresh().unwrap();
        assert_eq!(
            returned.git.unwrap().baseline.as_deref(),
            Some(base.to_string().as_str())
        );
        assert_eq!(returned.staged.len(), 1);
        assert!(returned.unstaged.is_empty());
        assert_eq!(main_index, fs::read(repo.path().join("index")).unwrap());
        assert_eq!(
            linked_index,
            fs::read(linked_repo.path().join("index")).unwrap()
        );
        assert_eq!(repo.head().unwrap().target(), Some(upstream));
        assert_eq!(linked_repo.head().unwrap().target(), Some(head));

        task_again.changes.lock().unwrap().baseline.commit = Some(Oid::ZERO_SHA1);
        let without_previous_base = task_again.refresh().unwrap();
        assert!(without_previous_base.previous_files.is_none());
        assert!(without_previous_base.previous_staged.is_none());
        assert_eq!(without_previous_base.staged.len(), 1);
        assert!(without_previous_base.branch.is_some());

        repo.reference("refs/heads/trunk", upstream, false, "fixture")
            .unwrap();
        repo.reference_symbolic(
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/trunk",
            true,
            "fixture",
        )
        .unwrap();
        let branch = task_again.refresh().unwrap().branch.unwrap();
        assert_eq!(branch.target, "trunk");
        assert_eq!(branch.base, base.to_string());
    }

    #[test]
    fn stages_additions_and_deletions_in_a_linked_worktree() {
        let root = tempfile::tempdir().unwrap();
        let primary = root.path().join("main");
        let linked = root.path().join("task");
        let repo = git2::Repository::init(&primary).unwrap();
        fs::write(primary.join("old.sql"), "old").unwrap();
        commit(&repo, &["old.sql"]);
        repo.worktree("task", &linked, None).unwrap();
        let linked_repo = git2::Repository::open(&linked).unwrap();
        let project = Project::open(linked.clone()).unwrap();
        fs::remove_file(linked.join("old.sql")).unwrap();
        fs::write(linked.join("new.sql"), "new").unwrap();

        for path in ["old.sql", "new.sql"] {
            let changes = project.refresh().unwrap();
            project
                .change_index(&index_request(&changes, Comparison::Unstaged, path))
                .unwrap();
        }
        assert_eq!(index_text(&linked_repo, "new.sql").as_deref(), Some("new"));
        assert!(index_text(&linked_repo, "old.sql").is_none());
        assert!(index_text(&repo, "new.sql").is_none());
        assert_eq!(index_text(&repo, "old.sql").as_deref(), Some("old"));
    }

    #[test]
    fn git_revision_tracks_external_staging_and_commits_in_the_active_worktree() {
        let root = tempfile::tempdir().unwrap();
        let primary = root.path().join("main");
        let linked = root.path().join("task");
        let repo = git2::Repository::init(&primary).unwrap();
        fs::write(primary.join("file.txt"), "base").unwrap();
        commit(&repo, &["file.txt"]);
        repo.worktree("task", &linked, None).unwrap();
        let linked_repo = git2::Repository::open(&linked).unwrap();
        let project = Project::open(linked.clone()).unwrap();
        let primary_project = Project::open(primary).unwrap();
        let primary_revision = primary_project.git_revision().unwrap();
        let original = project.refresh().unwrap().git.unwrap().index_revision;
        assert_eq!(project.git_revision().unwrap(), original);

        fs::write(linked.join("file.txt"), "new").unwrap();
        let mut index = linked_repo.index().unwrap();
        index.add_path(Path::new("file.txt")).unwrap();
        index.write().unwrap();
        let staged = project.git_revision().unwrap();
        assert_ne!(staged, original);
        let snapshot = project.refresh().unwrap();
        assert_eq!(snapshot.git.unwrap().index_revision, staged);
        assert_eq!(snapshot.staged.len(), 1);

        commit(&linked_repo, &[]);
        let committed = project.git_revision().unwrap();
        assert_ne!(committed, staged);
        let snapshot = project.refresh().unwrap();
        assert_eq!(snapshot.git.unwrap().index_revision, committed);
        assert!(snapshot.staged.is_empty());
        assert_eq!(primary_project.git_revision().unwrap(), primary_revision);
    }

    #[tokio::test]
    async fn agent_reference_index_reuses_only_the_same_checkout() {
        let primary = tempfile::tempdir().unwrap();
        let project = Project::open(primary.path().to_owned()).unwrap();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let open = |dir: &Path| {
            let root = dir.canonicalize().unwrap();
            let (directory, id) = Repository::open_directory(&root, None).unwrap();
            let key = ProjectFolderIdentity::from_directory(&directory, id).stable_key();
            reference_index(&project, &root, &directory, key).unwrap()
        };
        for dir in [&first, &second] {
            git2::Repository::init(dir.path()).unwrap();
        }
        fs::write(first.path().join("first.txt"), "one").unwrap();
        let index = open(first.path());
        assert!(Arc::ptr_eq(&index, &open(first.path())));
        assert!(
            index
                .snapshot()
                .paths
                .iter()
                .any(|path| path == "first.txt")
        );
        let other = open(second.path());
        assert!(!Arc::ptr_eq(&index, &other));
        assert!(
            !other
                .snapshot()
                .paths
                .iter()
                .any(|path| path == "first.txt")
        );
    }

    #[test]
    fn detects_git_initialized_in_an_open_folder_without_switching_projects() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let project = Project::open(root.to_owned()).unwrap();
        assert!(matches!(project.current_info().git, GitState::Folder));
        assert!(project.refresh().unwrap().git.is_none());

        let repo = git2::Repository::init(root).unwrap();
        assert!(matches!(project.current_info().git, GitState::NoBaseline));
        let first = commit(&repo, &[]);
        let info = project.current_info();
        assert!(matches!(info.git, GitState::Ready));
        assert_eq!(info.id, project.info.id);
        assert_eq!(info.repo_key, project.info.repo_key);
        assert_eq!(
            project.refresh().unwrap().git.unwrap().head,
            Some(first.to_string())
        );
    }

    #[test]
    fn opens_regular_projects_and_handles_unborn_repositories() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        fs::write(root.join("binary"), [0, 1, 2]).unwrap();
        let project = Project::open(root.to_owned()).unwrap();
        assert!(matches!(project.info.git, GitState::Folder));
        assert!(matches!(
            project.read("main.rs", false).unwrap().after,
            FileVersion::Text(_)
        ));
        assert!(matches!(
            project.read("binary", false).unwrap().after,
            FileVersion::Binary
        ));
        assert!(project.read("../main.rs", false).is_err());
        assert!(project.read(".git/config", false).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("main.rs"), root.join("link")).unwrap();
            assert!(matches!(
                project.read("link", false).unwrap().after,
                FileVersion::Unreadable
            ));
        }
        let _repo = git2::Repository::init(root).unwrap();
        let unborn = Project::open(root.to_owned()).unwrap();
        assert!(matches!(unborn.info.git, GitState::NoBaseline));
        assert!(
            unborn
                .refresh()
                .unwrap()
                .files
                .iter()
                .any(|entry| entry.path == "main.rs")
        );
    }

    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    #[test]
    fn macos_keeps_project_key_stable_when_only_device_number_changes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (directory, identity) = Repository::open_directory(&root, None).unwrap();
        let folder = ProjectFolderIdentity::from_directory(&directory, identity);
        let mut mutated_json = serde_json::to_value(&folder).unwrap();
        let original_device = mutated_json["identity"][0].as_u64().unwrap();
        mutated_json["identity"][0] = serde_json::json!(original_device ^ 1);
        let mutated_folder: ProjectFolderIdentity = serde_json::from_value(mutated_json).unwrap();

        let original = Project::from_directory(root.clone(), &directory, folder).unwrap();
        let after_reboot = Project::from_directory(root, &directory, mutated_folder).unwrap();
        assert_eq!(original.info.key, after_reboot.info.key);
    }

    #[cfg(not(feature = "mac-app-store"))]
    #[test]
    fn bind_authorized_project_validates_active_worktrees_and_catalog_fail_closed() {
        let workspace = tempfile::tempdir().unwrap();
        let active_dir = workspace.path().join("active-repo");
        let saved_dir = workspace.path().join("saved-proj");
        let rogue_dir = workspace.path().join("rogue-outside");
        let worktree_dir = workspace.path().join("active-wt");
        let catalog_file = workspace.path().join("code-review-projects.json");

        fs::create_dir_all(active_dir.join("src")).unwrap();
        fs::create_dir_all(saved_dir.join("models")).unwrap();
        fs::create_dir_all(&rogue_dir).unwrap();

        // Initialize git repo + initial commit + linked worktree for active_dir.
        let repo = git2::Repository::init(&active_dir).unwrap();
        fs::write(active_dir.join("src/app.ts"), "export const x = 1;\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("src/app.ts")).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        let commit_id = repo
            .commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
            .unwrap();
        let commit = repo.find_commit(commit_id).unwrap();
        let branch = repo.branch("feature-wt", &commit, false).unwrap();
        let mut wt_opts = git2::WorktreeAddOptions::new();
        wt_opts.reference(Some(branch.get()));
        repo.worktree("feature-wt", &worktree_dir, Some(&wt_opts))
            .unwrap();

        // Register saved_dir in ProjectCatalog.
        let (saved_repo_dir, saved_ident) = Repository::open_directory(&saved_dir, None).unwrap();
        let saved_folder = ProjectFolderIdentity::from_directory(&saved_repo_dir, saved_ident);
        let mut catalog = ProjectCatalog::default();
        let saved_entry = catalog
            .register(&saved_dir, &saved_folder, "saved-key", None)
            .unwrap();
        catalog.save(&catalog_file).unwrap();

        let review = ReviewState::default();
        let active_id = review.activate_for_test(active_dir.clone()).unwrap();

        // Active root and nested subdirectory bind to active project.
        let bound_active = review
            .bind_authorized_project_for_path_with_catalog(
                Some(&catalog_file),
                &active_dir.join("src"),
            )
            .expect("active subdir should bind");
        assert_eq!(bound_active.project_id, active_id);
        assert_eq!(
            bound_active.canonical_root,
            active_dir.canonicalize().unwrap()
        );

        // Active git worktree binds to worktree canonical root (not parent).
        let bound_wt = review
            .bind_authorized_project_for_path_with_catalog(Some(&catalog_file), &worktree_dir)
            .expect("active worktree should bind");
        assert_eq!(bound_wt.project_id, active_id);
        assert_eq!(
            bound_wt.canonical_root,
            worktree_dir.canonicalize().unwrap()
        );
        assert_ne!(bound_wt.root_identity, bound_active.root_identity);

        // Saved catalog project binds even when not active.
        let bound_saved = review
            .bind_authorized_project_for_path_with_catalog(
                Some(&catalog_file),
                &saved_dir.join("models"),
            )
            .expect("saved catalog project should bind");
        assert_eq!(bound_saved.project_id, saved_entry.id);
        assert_eq!(
            bound_saved.canonical_root,
            saved_dir.canonicalize().unwrap()
        );

        // Unauthorized directory fails closed.
        assert!(
            review
                .bind_authorized_project_for_path_with_catalog(Some(&catalog_file), &rogue_dir)
                .is_none()
        );
        // Parent directory traversal fails closed.
        assert!(
            review
                .bind_authorized_project_for_path_with_catalog(
                    Some(&catalog_file),
                    &active_dir.join("..").join("rogue-outside"),
                )
                .is_none()
        );
        // Symlink inside active project pointing outside fails closed.
        #[cfg(unix)]
        {
            let escape_link = active_dir.join("escape");
            std::os::unix::fs::symlink(&rogue_dir, &escape_link).unwrap();
            assert!(
                review
                    .bind_authorized_project_for_path_with_catalog(
                        Some(&catalog_file),
                        &escape_link,
                    )
                    .is_none()
            );
        }
    }

    #[cfg(not(feature = "mac-app-store"))]
    #[test]
    fn open_bound_project_stays_pinned_across_active_project_switch_and_rejects_root_swap() {
        let workspace = tempfile::tempdir().unwrap();
        let proj_a = workspace.path().join("project-a");
        let proj_b = workspace.path().join("project-b");
        fs::create_dir_all(&proj_a).unwrap();
        fs::create_dir_all(&proj_b).unwrap();
        fs::write(proj_a.join("a.sql"), "SELECT 1;\n").unwrap();
        fs::write(proj_b.join("b.sql"), "SELECT 2;\n").unwrap();

        let review = ReviewState::default();
        let id_a = review.activate_for_test(proj_a.clone()).unwrap();
        let bound_a = review
            .bind_authorized_project_for_path_with_catalog(None, &proj_a)
            .expect("bind project A");
        assert_eq!(bound_a.project_id, id_a);

        // Switch active UI project to Project B.
        let _id_b = review.activate_for_test(proj_b.clone()).unwrap();

        // open_bound_project MUST still open Project A, never Project B!
        let scannable = open_bound_project(&bound_a).expect("open pinned project A");
        assert!(scannable.paths.contains(&"a.sql".to_owned()));
        assert!(!scannable.paths.contains(&"b.sql".to_owned()));

        // Replacing Project A's directory on disk changes its RootIdentity -> fail closed.
        let moved_a = workspace.path().join("project-a-moved");
        fs::rename(&proj_a, &moved_a).unwrap();
        fs::create_dir_all(&proj_a).unwrap();
        fs::write(proj_a.join("spoof.sql"), "SELECT 3;\n").unwrap();
        assert!(open_bound_project(&bound_a).is_err());
    }

    #[cfg(not(feature = "mac-app-store"))]
    #[test]
    fn bind_authorized_project_supports_linked_worktree_of_non_active_catalog_project() {
        let workspace = tempfile::tempdir().unwrap();
        let proj_a = workspace.path().join("proj-a");
        let proj_a_wt = workspace.path().join("proj-a-wt");
        let proj_b = workspace.path().join("proj-b");
        let catalog_file = workspace.path().join("code-review-projects.json");

        fs::create_dir_all(proj_a.join("src")).unwrap();
        fs::create_dir_all(&proj_b).unwrap();

        // Initialize Project A as a Git repo with a linked worktree outside proj_a.
        let repo = git2::Repository::init(&proj_a).unwrap();
        fs::write(proj_a.join("src/orders.sql"), "SELECT * FROM orders;\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("src/orders.sql")).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        let commit_id = repo
            .commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
            .unwrap();
        let commit = repo.find_commit(commit_id).unwrap();
        let branch = repo.branch("wt-branch", &commit, false).unwrap();
        let mut wt_opts = git2::WorktreeAddOptions::new();
        wt_opts.reference(Some(branch.get()));
        repo.worktree("wt-branch", &proj_a_wt, Some(&wt_opts))
            .unwrap();

        // Register Project A in ProjectCatalog, then activate Project B in ReviewState.
        let (proj_a_dir, proj_a_ident) = Repository::open_directory(&proj_a, None).unwrap();
        let proj_a_folder = ProjectFolderIdentity::from_directory(&proj_a_dir, proj_a_ident);
        let mut catalog = ProjectCatalog::default();
        let saved_a = catalog
            .register(&proj_a, &proj_a_folder, "proj-a-key", None)
            .unwrap();
        catalog.save(&catalog_file).unwrap();

        let review = ReviewState::default();
        let _active_b = review.activate_for_test(proj_b).unwrap();

        // Linked worktree (and its subdirectory) of non-active catalog Project A must bind directly.
        let bound_wt = review
            .bind_authorized_project_for_path_with_catalog(Some(&catalog_file), &proj_a_wt)
            .expect("linked worktree of non-active catalog project should bind");
        assert_eq!(bound_wt.project_id, saved_a.id);
        assert_eq!(bound_wt.canonical_root, proj_a_wt.canonicalize().unwrap());

        let bound_wt_sub = review
            .bind_authorized_project_for_path_with_catalog(
                Some(&catalog_file),
                &proj_a_wt.join("src"),
            )
            .expect("subdir inside linked worktree of non-active catalog project should bind");
        assert_eq!(bound_wt_sub.project_id, saved_a.id);
        assert_eq!(bound_wt_sub.canonical_root, bound_wt.canonical_root);
        assert_eq!(bound_wt_sub.root_identity, bound_wt.root_identity);
    }

    #[test]
    fn bind_authorized_project_by_id_binds_catalog_project_and_enforces_revocation_and_identity() {
        let workspace = tempfile::tempdir().unwrap();
        let saved_dir = workspace.path().join("saved-proj");
        let active_dir = workspace.path().join("active-proj");
        let catalog_file = workspace.path().join("code-review-projects.json");

        fs::create_dir_all(&saved_dir).unwrap();
        fs::create_dir_all(&active_dir).unwrap();
        fs::write(saved_dir.join("saved.sql"), "SELECT 1;\n").unwrap();
        fs::write(active_dir.join("active.sql"), "SELECT 2;\n").unwrap();

        let (saved_repo_dir, saved_ident) = Repository::open_directory(&saved_dir, None).unwrap();
        let saved_folder = ProjectFolderIdentity::from_directory(&saved_repo_dir, saved_ident);
        let mut catalog = ProjectCatalog::default();
        let saved_entry = catalog
            .register(&saved_dir, &saved_folder, "saved-key", None)
            .unwrap();
        catalog.save(&catalog_file).unwrap();

        // Activate a different project in ReviewState.
        let review = ReviewState::default();
        let active_id = review.activate_for_test(active_dir.clone()).unwrap();
        assert_ne!(active_id, saved_entry.id);

        // 1. Saved catalog project binds by project_id even while another project is active.
        let bound_saved = review
            .bind_authorized_project_by_id_with_catalog(Some(&catalog_file), saved_entry.id)
            .expect("saved catalog project should bind by project_id");
        assert_eq!(bound_saved.project_id, saved_entry.id);
        assert_eq!(
            bound_saved.canonical_root,
            saved_dir.canonicalize().unwrap()
        );

        // Active project also binds by its project_id when not in catalog.
        let bound_active = review
            .bind_authorized_project_by_id_with_catalog(Some(&catalog_file), active_id)
            .expect("active project should bind by project_id");
        assert_eq!(bound_active.project_id, active_id);
        assert_eq!(
            bound_active.canonical_root,
            active_dir.canonicalize().unwrap()
        );

        // Unknown project_id fails closed.
        assert!(
            review
                .bind_authorized_project_by_id_with_catalog(Some(&catalog_file), Uuid::new_v4())
                .is_none()
        );

        // 2. Replacing the saved project directory on disk (changing inode / RootIdentity) fails closed.
        let moved_saved = workspace.path().join("saved-proj-moved");
        fs::rename(&saved_dir, &moved_saved).unwrap();
        fs::create_dir_all(&saved_dir).unwrap();
        fs::write(saved_dir.join("spoof.sql"), "SELECT 3;\n").unwrap();
        assert!(
            review
                .bind_authorized_project_by_id_with_catalog(Some(&catalog_file), saved_entry.id)
                .is_none()
        );

        // Restore original directory so identity matches again.
        fs::remove_dir_all(&saved_dir).unwrap();
        fs::rename(&moved_saved, &saved_dir).unwrap();
        assert!(
            review
                .bind_authorized_project_by_id_with_catalog(Some(&catalog_file), saved_entry.id)
                .is_some()
        );

        // 3. Removing the project from ProjectCatalog immediately revokes binding.
        catalog.remove(saved_entry.id).unwrap();
        catalog.save(&catalog_file).unwrap();
        assert!(
            review
                .bind_authorized_project_by_id_with_catalog(Some(&catalog_file), saved_entry.id)
                .is_none()
        );
    }
}
