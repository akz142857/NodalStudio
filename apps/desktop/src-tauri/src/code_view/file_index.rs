use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use ignore::WalkBuilder;
use ignore::gitignore::{Gitignore, GitignoreBuilder};

use super::files::{MAX_DIRECTORY_DEPTH, review_relative_path};
use super::review::ProjectPaths;
use super::watcher::WorkspaceChangeEvent;

pub(super) const MAX_INDEX_ENTRIES: usize = 50_000;
const MAX_IGNORE_FILE_BYTES: u64 = 1024 * 1024;

pub(super) const IGNORED_DIR_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".pnpm-store",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".venv",
    ".gradle",
    ".next",
    ".nuxt",
    ".turbo",
    ".dart_tool",
    ".cache",
    ".parcel-cache",
    ".svelte-kit",
    ".vite",
    "Pods",
    "DerivedData",
];

pub(super) const IGNORED_FILE_NAMES: &[&str] = &[".DS_Store", "Thumbs.db", "desktop.ini"];

#[derive(Default)]
struct IndexState {
    paths: BTreeSet<String>,
    limited: bool,
    ready: bool,
}

pub(super) struct FileIndex {
    root: PathBuf,
    common_dir: Mutex<Option<PathBuf>>,
    state: Mutex<IndexState>,
    rebuild_lock: Mutex<()>,
    building: AtomicBool,
    rebuild_requested: AtomicBool,
}

impl FileIndex {
    pub(super) fn new(root: PathBuf) -> Self {
        Self {
            root,
            common_dir: Mutex::new(None),
            state: Mutex::new(IndexState::default()),
            rebuild_lock: Mutex::new(()),
            building: AtomicBool::new(false),
            rebuild_requested: AtomicBool::new(false),
        }
    }

    pub(super) fn set_common_dir(&self, common_dir: Option<PathBuf>) {
        if let Ok(mut slot) = self.common_dir.lock() {
            *slot = common_dir;
        }
    }

    pub(super) fn warm_up(self: &Arc<Self>) {
        if self.building.swap(true, Ordering::AcqRel) {
            self.rebuild_requested.store(true, Ordering::Release);
            return;
        }
        let index = Arc::clone(self);
        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::task::spawn_blocking(move || {
                index.rebuild_loop();
            });
        } else {
            index.rebuild_loop();
        }
    }

    fn rebuild_loop(&self) {
        let _guard = self.rebuild_lock.lock();
        loop {
            self.rebuild_requested.store(false, Ordering::Release);
            let _access = crate::file_access::access(&self.root).ok();
            if std::fs::read_dir(&self.root).is_ok() {
                let (paths, limited) = scan_workspace_paths(&self.root);
                if let Ok(mut state) = self.state.lock() {
                    state.paths = paths;
                    state.limited = limited;
                    state.ready = true;
                }
            }
            if !self.rebuild_requested.swap(false, Ordering::AcqRel) {
                self.building.store(false, Ordering::Release);
                if self.rebuild_requested.load(Ordering::Acquire)
                    && !self.building.swap(true, Ordering::AcqRel)
                {
                    continue;
                }
                break;
            }
        }
    }

    pub(super) fn snapshot(&self) -> ProjectPaths {
        if let Ok(state) = self.state.lock()
            && state.ready
        {
            return ProjectPaths {
                paths: state.paths.iter().cloned().collect(),
                limited: state.limited,
            };
        }
        let _guard = self.rebuild_lock.lock();
        if let Ok(state) = self.state.lock()
            && state.ready
        {
            return ProjectPaths {
                paths: state.paths.iter().cloned().collect(),
                limited: state.limited,
            };
        }
        let _access = crate::file_access::access(&self.root).ok();
        if std::fs::read_dir(&self.root).is_err() {
            return ProjectPaths {
                paths: Vec::new(),
                limited: true,
            };
        }
        let (paths, limited) = scan_workspace_paths(&self.root);
        let result = ProjectPaths {
            paths: paths.iter().cloned().collect(),
            limited,
        };
        if let Ok(mut state) = self.state.lock() {
            state.paths = paths;
            state.limited = limited;
            state.ready = true;
        }
        result
    }

    pub(super) fn reconcile_dirs(self: &Arc<Self>, dirs: &[&str]) {
        if dirs.is_empty() {
            return;
        }
        let event = WorkspaceChangeEvent {
            project_id: uuid::Uuid::nil(),
            overflow: false,
            dirty_dirs: dirs.iter().map(|dir| (*dir).to_owned()).collect(),
            dirty_files: Vec::new(),
            git_changed: false,
            worktrees_changed: false,
        };
        self.apply_watcher_event(&event);
    }

    pub(super) fn apply_watcher_event(self: &Arc<Self>, event: &WorkspaceChangeEvent) {
        let ready = self.state.lock().is_ok_and(|state| state.ready);
        if !ready {
            self.warm_up();
            return;
        }
        if self.building.load(Ordering::Acquire) {
            self.rebuild_requested.store(true, Ordering::Release);
            return;
        }
        let gitignore_changed = event.dirty_files.iter().any(|path| {
            path == ".gitignore"
                || path.ends_with("/.gitignore")
                || path == ".ignore"
                || path.ends_with("/.ignore")
        });
        if event.overflow || gitignore_changed {
            self.warm_up();
            return;
        }
        if event.dirty_dirs.is_empty() {
            return;
        }

        let _access = crate::file_access::access(&self.root).ok();
        let common_dir = self.common_dir.lock().ok().and_then(|slot| slot.clone());

        let mut added = Vec::new();
        let mut removed = Vec::new();
        let mut needs_rebuild = false;

        for dirty_dir in &event.dirty_dirs {
            let matcher =
                build_ancestor_gitignore_matcher(&self.root, dirty_dir, common_dir.as_deref());
            if self.reconcile_dirty_dir(dirty_dir, matcher.as_ref(), &mut added, &mut removed) {
                needs_rebuild = true;
            }
        }

        if let Ok(mut state) = self.state.lock() {
            let was_limited = state.limited;
            for item in removed {
                state.paths.remove(&item);
            }
            for item in added {
                if state.paths.len() >= MAX_INDEX_ENTRIES {
                    state.limited = true;
                    break;
                }
                state.paths.insert(item);
            }
            if was_limited && state.paths.len() < MAX_INDEX_ENTRIES {
                needs_rebuild = true;
            }
        }
        if needs_rebuild {
            self.warm_up();
        }
    }

    fn reconcile_dirty_dir(
        &self,
        dirty_dir: &str,
        matcher: Option<&Gitignore>,
        added: &mut Vec<String>,
        removed: &mut Vec<String>,
    ) -> bool {
        let abs_dir = if dirty_dir.is_empty() {
            self.root.clone()
        } else {
            self.root.join(dirty_dir)
        };
        let meta = std::fs::symlink_metadata(&abs_dir);
        let is_real_dir = meta.as_ref().is_ok_and(|m| m.is_dir() && !m.is_symlink())
            && is_real_dir_within_root(&self.root, dirty_dir);

        if !is_real_dir {
            if let Ok(state) = self.state.lock() {
                if dirty_dir.is_empty() {
                    removed.extend(state.paths.iter().cloned());
                } else {
                    let is_existing_file =
                        meta.as_ref().is_ok_and(|m| m.is_file() && !m.is_symlink());
                    if !is_existing_file && state.paths.contains(dirty_dir) {
                        removed.push(dirty_dir.to_owned());
                    }
                    let prefix = format!("{dirty_dir}/");
                    for existing in state
                        .paths
                        .range(prefix.clone()..)
                        .take_while(|entry| entry.starts_with(&prefix))
                    {
                        removed.push(existing.clone());
                    }
                }
            }
            return false;
        }

        let Some((present_direct_files, present_direct_dirs)) =
            read_direct_dir_entries(&self.root, &abs_dir, dirty_dir, matcher)
        else {
            return false;
        };

        let mut new_subdirs = Vec::new();
        if let Ok(state) = self.state.lock() {
            let prefix = if dirty_dir.is_empty() {
                String::new()
            } else {
                format!("{dirty_dir}/")
            };
            let existing_iter: Box<dyn Iterator<Item = &String>> = if prefix.is_empty() {
                Box::new(state.paths.iter())
            } else {
                Box::new(
                    state
                        .paths
                        .range(prefix.clone()..)
                        .take_while(|entry| entry.starts_with(&prefix)),
                )
            };
            for existing in existing_iter {
                let Some(rest) = existing.strip_prefix(&prefix) else {
                    continue;
                };
                if let Some((subdir, _)) = rest.split_once('/') {
                    let sub_rel = if prefix.is_empty() {
                        subdir.to_owned()
                    } else {
                        format!("{prefix}{subdir}")
                    };
                    if !present_direct_dirs.contains(&sub_rel) {
                        removed.push(existing.clone());
                    }
                } else if !present_direct_files.contains(existing) {
                    removed.push(existing.clone());
                }
            }
            for file in present_direct_files {
                if !state.paths.contains(&file) {
                    added.push(file);
                }
            }
            for sub_rel in present_direct_dirs {
                let sub_prefix = format!("{sub_rel}/");
                let has_any = state
                    .paths
                    .range(sub_prefix.clone()..)
                    .next()
                    .is_some_and(|first| first.starts_with(&sub_prefix));
                if !has_any {
                    new_subdirs.push(sub_rel);
                }
            }
        }

        let mut needs_rebuild = false;
        for sub_rel in new_subdirs {
            if !is_real_dir_within_root(&self.root, &sub_rel) {
                continue;
            }
            let (sub_paths, sub_limited) = scan_subtree_paths(&self.root, &sub_rel);
            if sub_limited {
                needs_rebuild = true;
            }
            added.extend(sub_paths);
        }
        needs_rebuild
    }
}

fn is_real_dir_within_root(root: &Path, relative: &str) -> bool {
    if relative.is_empty() {
        return std::fs::symlink_metadata(root)
            .is_ok_and(|meta| meta.is_dir() && !meta.is_symlink());
    }
    if review_relative_path(relative, false).is_err() {
        return false;
    }
    let mut current = root.to_path_buf();
    for segment in relative.split('/') {
        if segment.is_empty() || IGNORED_DIR_NAMES.contains(&segment) {
            return false;
        }
        current.push(segment);
        let Ok(meta) = std::fs::symlink_metadata(&current) else {
            return false;
        };
        if meta.is_symlink() || !meta.is_dir() {
            return false;
        }
    }
    true
}

fn read_direct_dir_entries(
    root: &Path,
    abs_dir: &Path,
    dirty_dir: &str,
    matcher: Option<&Gitignore>,
) -> Option<(BTreeSet<String>, BTreeSet<String>)> {
    let entries = std::fs::read_dir(abs_dir).ok()?;
    let mut files = BTreeSet::new();
    let mut dirs = BTreeSet::new();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let is_dir = file_type.is_dir();
        if (is_dir && IGNORED_DIR_NAMES.contains(&name.as_str()))
            || (!is_dir && IGNORED_FILE_NAMES.contains(&name.as_str()))
        {
            continue;
        }
        let rel = if dirty_dir.is_empty() {
            name
        } else {
            format!("{dirty_dir}/{name}")
        };
        if review_relative_path(&rel, false).is_err()
            || is_ignored_by_matcher(matcher, &root.join(&rel), is_dir)
        {
            continue;
        }
        if is_dir {
            dirs.insert(rel);
        } else if file_type.is_file() {
            files.insert(rel);
        }
    }
    Some((files, dirs))
}

fn add_safe_ignore_file(builder: &mut GitignoreBuilder, path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if meta.is_symlink() || !meta.is_file() || meta.len() > MAX_IGNORE_FILE_BYTES {
        return false;
    }
    builder.add(path).is_none()
}

pub(super) fn build_gitignore_matcher(root: &Path, common_dir: Option<&Path>) -> Option<Gitignore> {
    build_ancestor_gitignore_matcher(root, "", common_dir)
}

fn build_ancestor_gitignore_matcher(
    root: &Path,
    relative_dir: &str,
    common_dir: Option<&Path>,
) -> Option<Gitignore> {
    let mut builder = GitignoreBuilder::new(root);
    let mut has_rules = false;
    if let Some(common) = common_dir
        && add_safe_ignore_file(&mut builder, &common.join("info").join("exclude"))
    {
        has_rules = true;
    }
    if add_safe_ignore_file(&mut builder, &root.join(".gitignore")) {
        has_rules = true;
    }
    if add_safe_ignore_file(&mut builder, &root.join(".ignore")) {
        has_rules = true;
    }
    if !relative_dir.is_empty() && is_real_dir_within_root(root, relative_dir) {
        let mut cursor = root.to_path_buf();
        for segment in relative_dir.split('/') {
            cursor.push(segment);
            if add_safe_ignore_file(&mut builder, &cursor.join(".gitignore")) {
                has_rules = true;
            }
            if add_safe_ignore_file(&mut builder, &cursor.join(".ignore")) {
                has_rules = true;
            }
        }
    }
    if !has_rules {
        return None;
    }
    builder.build().ok()
}

pub(super) fn is_ignored_by_matcher(
    matcher: Option<&Gitignore>,
    abs_path: &Path,
    is_dir: bool,
) -> bool {
    let Some(gitignore) = matcher else {
        return false;
    };
    gitignore
        .matched_path_or_any_parents(abs_path, is_dir)
        .is_ignore()
}

fn scan_workspace_paths(root: &Path) -> (BTreeSet<String>, bool) {
    scan_paths_from(root, root)
}

fn scan_subtree_paths(root: &Path, subdir: &str) -> (BTreeSet<String>, bool) {
    if !is_real_dir_within_root(root, subdir) {
        return (BTreeSet::new(), false);
    }
    scan_paths_from(root, &root.join(subdir))
}

fn scan_paths_from(root: &Path, start: &Path) -> (BTreeSet<String>, bool) {
    let threads = std::thread::available_parallelism().map_or(4, |count| count.get().clamp(2, 8));
    let mut builder = WalkBuilder::new(start);
    builder
        .hidden(false)
        .git_ignore(true)
        .require_git(false)
        .git_global(false)
        .git_exclude(true)
        .parents(false)
        .follow_links(false)
        .max_depth(Some(MAX_DIRECTORY_DEPTH))
        .threads(threads)
        .filter_entry(|entry| {
            let Some(name) = entry.file_name().to_str() else {
                return false;
            };
            if entry.depth() == 0 {
                return true;
            }
            if entry.file_type().is_some_and(|ft| ft.is_dir()) {
                return !IGNORED_DIR_NAMES.contains(&name);
            }
            !IGNORED_FILE_NAMES.contains(&name)
        });

    let collected = Mutex::new(BTreeSet::new());
    let count = AtomicUsize::new(0);
    let limited = AtomicBool::new(false);
    let root_buf = root.to_path_buf();

    builder.build_parallel().run(|| {
        let collected = &collected;
        let count = &count;
        let limited = &limited;
        let root_ref = &root_buf;
        Box::new(move |entry| {
            let Ok(entry) = entry else {
                return ignore::WalkState::Continue;
            };
            if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                return ignore::WalkState::Continue;
            }
            let Ok(rel) = entry.path().strip_prefix(root_ref) else {
                return ignore::WalkState::Continue;
            };
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if review_relative_path(&rel_str, false).is_err() {
                return ignore::WalkState::Continue;
            }
            let prev = count.fetch_add(1, Ordering::Relaxed);
            if prev >= MAX_INDEX_ENTRIES {
                limited.store(true, Ordering::Relaxed);
                return ignore::WalkState::Quit;
            }
            if let Ok(mut guard) = collected.lock() {
                guard.insert(rel_str);
            }
            ignore::WalkState::Continue
        })
    });

    let paths = collected.into_inner().unwrap_or_default();
    (paths, limited.load(Ordering::Relaxed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use uuid::Uuid;

    #[test]
    fn indexes_workspace_respecting_gitignore_and_applies_incremental_updates() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let _repo = git2::Repository::init(root).unwrap();
        fs::write(root.join(".gitignore"), "dist/\n*.log\n").unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("dist")).unwrap();
        fs::write(root.join("src/app.ts"), "export const a = 1;").unwrap();
        fs::write(root.join("dist/bundle.js"), "ignored").unwrap();
        fs::write(root.join("debug.log"), "ignored").unwrap();

        let index = Arc::new(FileIndex::new(root.to_path_buf()));
        let snap = index.snapshot();
        assert!(!snap.limited);
        assert!(snap.paths.contains(&"src/app.ts".to_owned()));
        assert!(!snap.paths.iter().any(|p| p.starts_with("dist/")));
        assert!(!snap.paths.contains(&"debug.log".to_owned()));

        // Atomic save reporting the existing file path in dirty_dirs must NOT delete it from the index.
        index.apply_watcher_event(&WorkspaceChangeEvent {
            project_id: Uuid::new_v4(),
            overflow: false,
            dirty_dirs: vec!["src".to_owned(), "src/app.ts".to_owned()],
            dirty_files: vec!["src/app.ts".to_owned()],
            git_changed: false,
            worktrees_changed: false,
        });
        assert!(index.snapshot().paths.contains(&"src/app.ts".to_owned()));

        // Incremental create of a file and copied subfolder.
        fs::create_dir_all(root.join("docs/sub")).unwrap();
        fs::write(root.join("docs/sub/guide.md"), "# Guide").unwrap();
        fs::write(root.join("src/new.ts"), "export const b = 2;").unwrap();
        index.apply_watcher_event(&WorkspaceChangeEvent {
            project_id: Uuid::new_v4(),
            overflow: false,
            dirty_dirs: vec![String::new(), "src".to_owned()],
            dirty_files: vec!["src/new.ts".to_owned()],
            git_changed: false,
            worktrees_changed: false,
        });
        let updated = index.snapshot();
        assert!(updated.paths.contains(&"src/new.ts".to_owned()));
        assert!(updated.paths.contains(&"docs/sub/guide.md".to_owned()));

        // Incremental delete removes the file immediately.
        fs::remove_file(root.join("src/app.ts")).unwrap();
        index.apply_watcher_event(&WorkspaceChangeEvent {
            project_id: Uuid::new_v4(),
            overflow: false,
            dirty_dirs: vec!["src".to_owned()],
            dirty_files: vec!["src/app.ts".to_owned()],
            git_changed: false,
            worktrees_changed: false,
        });
        let after_delete = index.snapshot();
        assert!(!after_delete.paths.contains(&"src/app.ts".to_owned()));
        assert!(after_delete.paths.contains(&"src/new.ts".to_owned()));
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlink_directory_escape_during_incremental_reconcile() {
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.txt"), "top-secret").unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path();
        fs::write(root.join("ok.txt"), "ok").unwrap();
        let index = Arc::new(FileIndex::new(root.to_path_buf()));
        assert_eq!(index.snapshot().paths, vec!["ok.txt"]);

        std::os::unix::fs::symlink(outside.path(), root.join("escape")).unwrap();
        index.reconcile_dirs(&["", "escape"]);
        let snap = index.snapshot();
        assert_eq!(snap.paths, vec!["ok.txt"]);
        assert!(!snap.paths.iter().any(|p| p.contains("secret")));
    }
}
