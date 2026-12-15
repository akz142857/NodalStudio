use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use ignore::gitignore::Gitignore;
use notify::event::{CreateKind, ModifyKind, RemoveKind};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc;
use tokio::time::{Instant, sleep_until};
use uuid::Uuid;

use super::file_index::{
    FileIndex, IGNORED_DIR_NAMES, IGNORED_FILE_NAMES, build_gitignore_matcher,
    is_ignored_by_matcher,
};

pub(crate) const WORKSPACE_CHANGE_EVENT: &str = "code-review:workspace-changed";

const DEBOUNCE_WINDOW: Duration = Duration::from_millis(150);
const MAX_COALESCE_WAIT: Duration = Duration::from_millis(600);
const MAX_BATCH_PATHS: usize = 200;
const CHANNEL_CAPACITY: usize = 2048;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceChangeEvent {
    pub(crate) project_id: Uuid,
    pub(crate) overflow: bool,
    pub(crate) dirty_dirs: Vec<String>,
    pub(crate) dirty_files: Vec<String>,
    pub(crate) git_changed: bool,
    pub(crate) worktrees_changed: bool,
}

#[derive(Clone, Debug)]
struct WatchRoots {
    worktree: PathBuf,
    git_dir: Option<PathBuf>,
    common_dir: Option<PathBuf>,
}

#[derive(Default)]
struct EventBatch {
    overflow: bool,
    dirty_dirs: BTreeSet<String>,
    dirty_files: BTreeSet<String>,
    git_changed: bool,
    worktrees_changed: bool,
}

impl EventBatch {
    fn is_empty(&self) -> bool {
        !self.overflow
            && self.dirty_dirs.is_empty()
            && self.dirty_files.is_empty()
            && !self.git_changed
            && !self.worktrees_changed
    }

    fn mark_overflow(&mut self) {
        self.overflow = true;
        self.dirty_dirs.clear();
        self.dirty_files.clear();
    }

    fn record_dir(&mut self, dir: String) {
        if self.overflow {
            return;
        }
        self.dirty_dirs.insert(dir);
        if self.dirty_dirs.len() + self.dirty_files.len() > MAX_BATCH_PATHS {
            self.mark_overflow();
        }
    }

    fn record_file(&mut self, file: String) {
        if self.overflow {
            return;
        }
        self.dirty_files.insert(file);
        if self.dirty_dirs.len() + self.dirty_files.len() > MAX_BATCH_PATHS {
            self.mark_overflow();
        }
    }

    fn record_event(
        &mut self,
        roots: &WatchRoots,
        gitignore: &mut Option<Gitignore>,
        event: &Event,
    ) {
        if event.need_rescan() {
            self.mark_overflow();
            self.git_changed = true;
            self.worktrees_changed = true;
            return;
        }
        if matches!(
            event.kind,
            EventKind::Access(_) | EventKind::Modify(ModifyKind::Metadata(_))
        ) {
            return;
        }

        let is_structure = matches!(
            event.kind,
            EventKind::Create(_)
                | EventKind::Remove(_)
                | EventKind::Modify(ModifyKind::Name(_))
                | EventKind::Any
                | EventKind::Other
        );
        let is_content = matches!(
            event.kind,
            EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Any) | EventKind::Any
        );
        let is_explicit_folder = matches!(
            event.kind,
            EventKind::Create(CreateKind::Folder) | EventKind::Remove(RemoveKind::Folder)
        );
        let is_delete_or_rename = matches!(
            event.kind,
            EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))
        );

        for raw_path in &event.paths {
            let path = normalize_event_path(raw_path);
            if self.classify_git_path(roots, gitignore, &path) {
                continue;
            }
            let Ok(relative) = path.strip_prefix(&roots.worktree) else {
                continue;
            };
            let meta = std::fs::symlink_metadata(&path).ok();
            let exists_as_dir = meta.as_ref().is_some_and(|m| m.is_dir() && !m.is_symlink());
            let exists_as_file = meta
                .as_ref()
                .is_some_and(|m| m.is_file() && !m.is_symlink());
            let is_dir_candidate = is_explicit_folder || exists_as_dir;

            let Some(rel_str) = clean_worktree_relative(relative, is_dir_candidate) else {
                continue;
            };
            if rel_str == ".gitignore" || rel_str == ".ignore" {
                *gitignore = build_gitignore_matcher(&roots.worktree, roots.common_dir.as_deref());
            } else if !rel_str.is_empty() {
                let ignored = is_ignored_by_matcher(gitignore.as_ref(), &path, is_dir_candidate)
                    || (meta.is_none()
                        && is_delete_or_rename
                        && is_ignored_by_matcher(gitignore.as_ref(), &path, true));
                if ignored {
                    continue;
                }
            }
            if rel_str.is_empty() {
                if is_structure {
                    self.record_dir(String::new());
                }
                continue;
            }
            if is_structure {
                self.record_dir(parent_relative(&rel_str));
                if is_dir_candidate || (is_delete_or_rename && !exists_as_file) {
                    self.record_dir(rel_str.clone());
                }
                self.record_file(rel_str);
            } else if is_content {
                if exists_as_dir {
                    self.record_dir(rel_str);
                } else {
                    self.record_file(rel_str);
                }
            }
        }
    }

    fn classify_git_path(
        &mut self,
        roots: &WatchRoots,
        gitignore: &mut Option<Gitignore>,
        path: &Path,
    ) -> bool {
        if let Some(git_dir) = &roots.git_dir
            && let Ok(rel) = path.strip_prefix(git_dir)
        {
            if is_exclude_path(rel) {
                *gitignore = build_gitignore_matcher(&roots.worktree, roots.common_dir.as_deref());
                self.mark_overflow();
            } else if is_relevant_git_path(rel, false) {
                self.git_changed = true;
            }
            return true;
        }
        if let Some(common_dir) = &roots.common_dir
            && let Ok(rel) = path.strip_prefix(common_dir)
        {
            if is_exclude_path(rel) {
                *gitignore = build_gitignore_matcher(&roots.worktree, roots.common_dir.as_deref());
                self.mark_overflow();
            } else if is_worktree_metadata_path(rel) {
                self.worktrees_changed = true;
                self.git_changed = true;
            } else if is_relevant_git_path(rel, true) {
                self.git_changed = true;
            }
            return true;
        }
        false
    }

    fn take_event(&mut self, project_id: Uuid) -> Option<WorkspaceChangeEvent> {
        if self.is_empty() {
            return None;
        }
        let batch = std::mem::take(self);
        Some(WorkspaceChangeEvent {
            project_id,
            overflow: batch.overflow,
            dirty_dirs: batch.dirty_dirs.into_iter().collect(),
            dirty_files: batch.dirty_files.into_iter().collect(),
            git_changed: batch.git_changed,
            worktrees_changed: batch.worktrees_changed,
        })
    }
}

pub(super) struct WorkspaceWatcher {
    _watcher: RecommendedWatcher,
    _access: Option<crate::file_access::Access>,
    closed: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for WorkspaceWatcher {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release);
        self.task.abort();
    }
}

impl WorkspaceWatcher {
    // A secondary checkout is only used by the reference picker. Keep its
    // updates private so they cannot invalidate the active editor's state.
    pub(super) fn index_only(
        root: &Path,
        repo: &git2::Repository,
        index: Arc<FileIndex>,
    ) -> Option<Self> {
        index.set_common_dir(Some(repo.commondir().to_path_buf()));
        Self::start_with_sink(
            Uuid::new_v4(),
            root,
            Some(repo.path().to_path_buf()),
            Some(repo.commondir().to_path_buf()),
            DEBOUNCE_WINDOW,
            MAX_COALESCE_WAIT,
            Arc::new(AtomicBool::new(false)),
            Arc::new(move |payload| index.apply_watcher_event(&payload)),
        )
    }

    pub(super) fn start(
        project_id: Uuid,
        worktree_root: &Path,
        git_dir: Option<PathBuf>,
        common_dir: Option<PathBuf>,
        file_index: Arc<FileIndex>,
        app: AppHandle,
    ) -> Option<Self> {
        let closed = Arc::new(AtomicBool::new(false));
        let closed_for_sink = Arc::clone(&closed);
        Self::start_with_sink(
            project_id,
            worktree_root,
            git_dir,
            common_dir,
            DEBOUNCE_WINDOW,
            MAX_COALESCE_WAIT,
            closed,
            Arc::new(move |payload| {
                if closed_for_sink.load(Ordering::Acquire) {
                    return;
                }
                file_index.apply_watcher_event(&payload);
                if !closed_for_sink.load(Ordering::Acquire) {
                    let _ = app.emit(WORKSPACE_CHANGE_EVENT, payload);
                }
            }),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn start_with_sink(
        project_id: Uuid,
        worktree_root: &Path,
        git_dir: Option<PathBuf>,
        common_dir: Option<PathBuf>,
        debounce: Duration,
        max_wait: Duration,
        closed: Arc<AtomicBool>,
        emit: Arc<dyn Fn(WorkspaceChangeEvent) + Send + Sync>,
    ) -> Option<Self> {
        // Hold security-scoped access for the watcher's entire lifetime (required under mac-app-store).
        let access = crate::file_access::access(worktree_root).ok();
        let canonical_root = canonicalize_best_effort(worktree_root);
        let canonical_git = git_dir.map(|path| canonicalize_best_effort(&path));
        let canonical_common = common_dir.map(|path| canonicalize_best_effort(&path));
        let roots = WatchRoots {
            worktree: canonical_root.clone(),
            git_dir: canonical_git.clone(),
            common_dir: canonical_common.clone(),
        };

        let (tx, rx) = mpsc::channel::<notify::Result<Event>>(CHANNEL_CAPACITY);
        let dropped_overflow = Arc::new(AtomicBool::new(false));
        let overflow_sender = Arc::clone(&dropped_overflow);
        let mut watcher = notify::recommended_watcher(move |result| {
            if tx.try_send(result).is_err() {
                overflow_sender.store(true, Ordering::Release);
            }
        })
        .ok()?;

        if watcher
            .watch(&canonical_root, RecursiveMode::Recursive)
            .is_err()
        {
            return None;
        }

        // Linked worktrees store HEAD/index in git_dir and refs/worktrees in common_dir outside worktree_root.
        if let Some(git) = &canonical_git
            && !git.starts_with(&canonical_root)
        {
            let _ = watcher.watch(git, RecursiveMode::NonRecursive);
        }
        if let Some(common) = &canonical_common
            && !common.starts_with(&canonical_root)
        {
            let _ = watcher.watch(common, RecursiveMode::NonRecursive);
            let refs = common.join("refs");
            if refs.is_dir() {
                let _ = watcher.watch(&refs, RecursiveMode::Recursive);
            }
            let worktrees = common.join("worktrees");
            if worktrees.is_dir() {
                let _ = watcher.watch(&worktrees, RecursiveMode::Recursive);
            }
        }

        let closed_for_loop = Arc::clone(&closed);
        let task = tokio::spawn(run_debounce_loop(
            project_id,
            roots,
            rx,
            dropped_overflow,
            closed_for_loop,
            debounce,
            max_wait,
            emit,
        ));

        Some(Self {
            _watcher: watcher,
            _access: access,
            closed,
            task,
        })
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_debounce_loop(
    project_id: Uuid,
    roots: WatchRoots,
    mut rx: mpsc::Receiver<notify::Result<Event>>,
    dropped_overflow: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
    debounce: Duration,
    max_wait: Duration,
    emit: Arc<dyn Fn(WorkspaceChangeEvent) + Send + Sync>,
) {
    let mut gitignore = build_gitignore_matcher(&roots.worktree, roots.common_dir.as_deref());
    let mut batch = EventBatch::default();
    let mut first_event_at: Option<Instant> = None;
    let mut next_flush: Option<Instant> = None;

    loop {
        if closed.load(Ordering::Acquire) {
            break;
        }
        if let Some(deadline) = next_flush {
            tokio::select! {
                maybe_msg = rx.recv() => {
                    let Some(msg) = maybe_msg else {
                        if dropped_overflow.swap(false, Ordering::AcqRel) {
                            batch.mark_overflow();
                            batch.git_changed = true;
                        }
                        if let Some(payload) = batch.take_event(project_id) {
                            flush_payload(&emit, payload).await;
                        }
                        break;
                    };
                    apply_notify_result(&mut batch, &roots, &mut gitignore, msg);
                    if dropped_overflow.swap(false, Ordering::AcqRel) {
                        batch.mark_overflow();
                        batch.git_changed = true;
                    }
                    if !batch.is_empty() {
                        let now = Instant::now();
                        let first = *first_event_at.get_or_insert(now);
                        let debounced = now + debounce;
                        let capped = first + max_wait;
                        next_flush = Some(debounced.min(capped));
                    }
                }
                () = sleep_until(deadline) => {
                    if dropped_overflow.swap(false, Ordering::AcqRel) {
                        batch.mark_overflow();
                        batch.git_changed = true;
                    }
                    if let Some(payload) = batch.take_event(project_id) {
                        flush_payload(&emit, payload).await;
                    }
                    first_event_at = None;
                    next_flush = None;
                }
            }
        } else {
            let Some(msg) = rx.recv().await else {
                break;
            };
            apply_notify_result(&mut batch, &roots, &mut gitignore, msg);
            if dropped_overflow.swap(false, Ordering::AcqRel) {
                batch.mark_overflow();
                batch.git_changed = true;
            }
            if !batch.is_empty() {
                let now = Instant::now();
                first_event_at = Some(now);
                next_flush = Some(now + debounce);
            }
        }
    }
}

async fn flush_payload(
    emit: &Arc<dyn Fn(WorkspaceChangeEvent) + Send + Sync>,
    payload: WorkspaceChangeEvent,
) {
    let sink = Arc::clone(emit);
    let _ = tokio::task::spawn_blocking(move || sink(payload)).await;
}

fn apply_notify_result(
    batch: &mut EventBatch,
    roots: &WatchRoots,
    gitignore: &mut Option<Gitignore>,
    result: notify::Result<Event>,
) {
    if let Ok(event) = result {
        batch.record_event(roots, gitignore, &event);
    } else {
        batch.mark_overflow();
        batch.git_changed = true;
    }
}

fn canonicalize_best_effort(path: &Path) -> PathBuf {
    let resolved = path
        .canonicalize()
        .unwrap_or_else(|_| crate::file_access::normalize_path(path));
    normalize_event_path(&resolved)
}

fn normalize_event_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path.to_path_buf()
}

fn clean_worktree_relative(relative: &Path, leaf_is_dir: bool) -> Option<String> {
    let mut parts = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(segment) => {
                let text = segment.to_str()?;
                parts.push(text);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    for (index, segment) in parts.iter().enumerate() {
        let is_last = index + 1 == parts.len();
        if (!is_last || leaf_is_dir) && IGNORED_DIR_NAMES.contains(segment) {
            return None;
        }
    }
    if let Some(last) = parts.last()
        && !leaf_is_dir
        && IGNORED_FILE_NAMES.contains(last)
    {
        return None;
    }
    Some(parts.join("/"))
}

fn parent_relative(path: &str) -> String {
    match path.rsplit_once('/') {
        Some((parent, _)) => parent.to_owned(),
        None => String::new(),
    }
}

fn is_worktree_metadata_path(relative: &Path) -> bool {
    matches!(
        relative.components().next(),
        Some(Component::Normal(first)) if first == "worktrees"
    )
}

fn is_exclude_path(relative: &Path) -> bool {
    let mut components = relative.components();
    matches!(
        (components.next(), components.next(), components.next()),
        (Some(Component::Normal(first)), Some(Component::Normal(second)), None)
            if first == "info" && second == "exclude"
    )
}

fn is_relevant_git_path(relative: &Path, is_common: bool) -> bool {
    let mut components = relative.components();
    let Some(Component::Normal(first)) = components.next() else {
        return false;
    };
    let Some(first_str) = first.to_str() else {
        return false;
    };
    if first_str == "refs" {
        return !relative
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("lock"));
    }
    if components.next().is_some() {
        return false;
    }
    match first_str {
        "HEAD" | "index" | "MERGE_HEAD" | "REBASE_HEAD" | "CHERRY_PICK_HEAD" | "ORIG_HEAD" => true,
        "packed-refs" => is_common,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{DataChange, EventAttributes, RenameMode};
    use std::sync::Mutex;

    fn sample_roots() -> WatchRoots {
        WatchRoots {
            worktree: PathBuf::from("/repo"),
            git_dir: Some(PathBuf::from("/repo/.git")),
            common_dir: Some(PathBuf::from("/repo/.git")),
        }
    }

    #[test]
    fn classifies_structure_vs_content_and_ignores_build_noise() {
        let roots = sample_roots();
        let mut batch = EventBatch::default();
        let mut gitignore = None;

        batch.record_event(
            &roots,
            &mut gitignore,
            &Event {
                kind: EventKind::Create(CreateKind::File),
                paths: vec![
                    PathBuf::from("/repo/node_modules/pkg/index.js"),
                    PathBuf::from("/repo/target/debug/app"),
                    PathBuf::from("/repo/.git/objects/ab/cdef"),
                    PathBuf::from("/repo/.git/index.lock"),
                    PathBuf::from("/repo/docs/.DS_Store"),
                ],
                attrs: EventAttributes::default(),
            },
        );
        batch.record_event(
            &roots,
            &mut gitignore,
            &Event {
                kind: EventKind::Access(notify::event::AccessKind::Any),
                paths: vec![PathBuf::from("/repo/src/main.rs")],
                attrs: EventAttributes::default(),
            },
        );
        assert!(batch.is_empty());

        batch.record_event(
            &roots,
            &mut gitignore,
            &Event {
                kind: EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                paths: vec![PathBuf::from("/repo/src/main.rs")],
                attrs: EventAttributes::default(),
            },
        );
        assert!(batch.dirty_dirs.is_empty());
        assert_eq!(
            batch.dirty_files.iter().cloned().collect::<Vec<_>>(),
            vec!["src/main.rs"]
        );

        batch.record_event(
            &roots,
            &mut gitignore,
            &Event {
                kind: EventKind::Create(CreateKind::File),
                paths: vec![PathBuf::from("/repo/docs/guide.md")],
                attrs: EventAttributes::default(),
            },
        );
        assert!(batch.dirty_dirs.contains("docs"));
        assert!(!batch.dirty_dirs.contains("docs/guide.md"));
        assert!(batch.dirty_files.contains("docs/guide.md"));

        batch.record_event(
            &roots,
            &mut gitignore,
            &Event {
                kind: EventKind::Remove(RemoveKind::File),
                paths: vec![PathBuf::from("/repo/old.txt")],
                attrs: EventAttributes::default(),
            },
        );
        batch.record_event(
            &roots,
            &mut gitignore,
            &Event {
                kind: EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
                paths: vec![
                    PathBuf::from("/repo/a/from.ts"),
                    PathBuf::from("/repo/b/to.ts"),
                ],
                attrs: EventAttributes::default(),
            },
        );
        assert!(batch.dirty_dirs.contains(""));
        assert!(batch.dirty_dirs.contains("a"));
        assert!(batch.dirty_dirs.contains("b"));
    }

    #[test]
    fn denoises_gitignore_build_artifacts_including_deleted_ignored_dirs() {
        let temp = tempfile::tempdir().unwrap();
        let root = canonicalize_best_effort(temp.path());
        std::fs::write(root.join(".gitignore"), "custom-out/\n*.tmp\n").unwrap();
        std::fs::create_dir_all(root.join("custom-out")).unwrap();
        let roots = WatchRoots {
            worktree: root.clone(),
            git_dir: None,
            common_dir: None,
        };
        let mut gitignore = build_gitignore_matcher(&root, None);
        let mut batch = EventBatch::default();
        batch.record_event(
            &roots,
            &mut gitignore,
            &Event {
                kind: EventKind::Create(CreateKind::File),
                paths: vec![root.join("custom-out/bundle.js"), root.join("scratch.tmp")],
                attrs: EventAttributes::default(),
            },
        );
        // Deleting the ignored directory itself should also be denoised even after it no longer exists.
        std::fs::remove_dir_all(root.join("custom-out")).unwrap();
        batch.record_event(
            &roots,
            &mut gitignore,
            &Event {
                kind: EventKind::Remove(RemoveKind::Any),
                paths: vec![root.join("custom-out")],
                attrs: EventAttributes::default(),
            },
        );
        assert!(batch.is_empty());
    }

    #[test]
    fn classifies_git_and_linked_worktree_metadata() {
        let roots = WatchRoots {
            worktree: PathBuf::from("/worktrees/task"),
            git_dir: Some(PathBuf::from("/main/.git/worktrees/task")),
            common_dir: Some(PathBuf::from("/main/.git")),
        };
        let mut gitignore = None;
        let mut batch = EventBatch::default();

        batch.record_event(
            &roots,
            &mut gitignore,
            &Event {
                kind: EventKind::Modify(ModifyKind::Data(DataChange::Any)),
                paths: vec![PathBuf::from("/main/.git/worktrees/task/index")],
                attrs: EventAttributes::default(),
            },
        );
        assert!(batch.git_changed);
        assert!(!batch.worktrees_changed);

        batch.record_event(
            &roots,
            &mut gitignore,
            &Event {
                kind: EventKind::Create(CreateKind::Folder),
                paths: vec![PathBuf::from("/main/.git/worktrees/feature-2")],
                attrs: EventAttributes::default(),
            },
        );
        assert!(batch.worktrees_changed);
        assert!(batch.git_changed);
    }

    #[test]
    fn marks_overflow_when_batch_exceeds_threshold() {
        let roots = sample_roots();
        let mut gitignore = None;
        let mut batch = EventBatch::default();
        let paths = (0..=MAX_BATCH_PATHS)
            .map(|i| PathBuf::from(format!("/repo/src/f{i}.ts")))
            .collect();
        batch.record_event(
            &roots,
            &mut gitignore,
            &Event {
                kind: EventKind::Create(CreateKind::File),
                paths,
                attrs: EventAttributes::default(),
            },
        );
        assert!(batch.overflow);
        assert!(batch.dirty_dirs.is_empty());
        assert!(batch.dirty_files.is_empty());
    }

    #[tokio::test]
    async fn watcher_emits_coalesced_event_on_real_file_creation() {
        let temp = tempfile::tempdir().unwrap();
        let project_id = Uuid::new_v4();
        let received = Arc::new(Mutex::new(Vec::<WorkspaceChangeEvent>::new()));
        let sink_ref = Arc::clone(&received);

        let watcher = WorkspaceWatcher::start_with_sink(
            project_id,
            temp.path(),
            None,
            None,
            Duration::from_millis(40),
            Duration::from_millis(200),
            Arc::new(AtomicBool::new(false)),
            Arc::new(move |ev| {
                sink_ref.lock().unwrap().push(ev);
            }),
        )
        .expect("watcher should start on temp directory");

        tokio::time::sleep(Duration::from_millis(60)).await;
        std::fs::create_dir(temp.path().join("docs")).unwrap();
        std::fs::write(temp.path().join("docs/hello.md"), "hello").unwrap();

        let deadline = Instant::now() + Duration::from_secs(3);
        let mut matched = false;
        while Instant::now() < deadline {
            {
                let events = received.lock().unwrap();
                if events.iter().any(|ev| {
                    ev.project_id == project_id
                        && (ev.overflow
                            || ev
                                .dirty_dirs
                                .iter()
                                .any(|dir| dir == "docs" || dir.is_empty())
                            || ev.dirty_files.iter().any(|file| file == "docs/hello.md"))
                }) {
                    matched = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
        drop(watcher);
        assert!(matched, "expected workspace change event for created file");
    }

    #[tokio::test]
    async fn watcher_coalesces_high_volume_burst_writes_without_flooding() {
        let temp = tempfile::tempdir().unwrap();
        let project_id = Uuid::new_v4();
        let received = Arc::new(Mutex::new(Vec::<WorkspaceChangeEvent>::new()));
        let sink_ref = Arc::clone(&received);

        let watcher = WorkspaceWatcher::start_with_sink(
            project_id,
            temp.path(),
            None,
            None,
            Duration::from_millis(120),
            Duration::from_millis(400),
            Arc::new(AtomicBool::new(false)),
            Arc::new(move |ev| {
                sink_ref.lock().unwrap().push(ev);
            }),
        )
        .expect("watcher should start on temp directory");

        tokio::time::sleep(Duration::from_millis(60)).await;
        let burst_dir = temp.path().join("burst");
        std::fs::create_dir(&burst_dir).unwrap();
        for idx in 0..240 {
            std::fs::write(burst_dir.join(format!("file-{idx:03}.txt")), "payload").unwrap();
        }

        let deadline = Instant::now() + Duration::from_secs(3);
        let mut saw_event = false;
        while Instant::now() < deadline {
            if !received.lock().unwrap().is_empty() {
                saw_event = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        let count = received.lock().unwrap().len();
        drop(watcher);
        assert!(saw_event, "expected at least one coalesced event");
        assert!(
            count <= 8,
            "expected burst of 240 writes to coalesce into <= 8 batches, got {count}"
        );
    }
}
