//! Read-only file history on the first-parent chain of an authorized checkout.
//! Never resolve a supplied revision expression, read the worktree or touch the index.
use std::{path::Path, sync::Arc};

use git2::{Commit, DiffOptions, FileMode, Oid, Patch, Repository};
use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;

use super::{
    BlobVersion, FileVersion, GitHead, Project, ReviewState, STALE, UNAVAILABLE, open_git,
    read_blob, review_relative_path,
};

const PAGE_COMMITS: usize = 512;
const PAGE_CHANGES: usize = 50;
const MAX_COMMITS: usize = 4096;
const MAX_BLAME_COMMITS: usize = 1024;
const MAX_BLAME_BYTES: usize = 8 * 1024 * 1024;
const MAX_BLAME_LINES: usize = 32_768;
const TOO_LARGE: &str = "codeHistoryTooLarge";

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
pub(crate) struct Scope {
    branch: Option<String>,
    head: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Request {
    List { scope: Option<Scope>, offset: usize },
    Read { scope: Scope, oid: String },
    Blame { scope: Scope, oid: String },
}

#[derive(Serialize)]
struct Entry {
    oid: String,
    summary: String,
    author: String,
    time: i64,
    deleted: bool,
}

impl Entry {
    fn new(commit: &Commit<'_>, deleted: bool) -> Self {
        let author = commit.author();
        Self {
            oid: commit.id().to_string(),
            summary: String::from_utf8_lossy(commit.summary_bytes().unwrap_or_default())
                .chars()
                .take(160)
                .collect(),
            author: String::from_utf8_lossy(author.name_bytes())
                .chars()
                .take(80)
                .collect(),
            time: author.when().seconds(),
            deleted,
        }
    }
}

#[derive(Serialize)]
pub(crate) struct HistoryResult(Response);

#[derive(Serialize)]
#[serde(untagged)]
enum Response {
    Page {
        scope: Scope,
        entries: Vec<Entry>,
        next: Option<usize>,
        limited: bool,
    },
    Source(FileVersion),
    Blame {
        commits: Vec<Entry>,
        lines: Vec<Option<usize>>,
        limited: bool,
    },
}

fn unavailable(_: git2::Error) -> String {
    UNAVAILABLE.into()
}

fn file(
    repo: &Repository,
    commit: &Commit<'_>,
    path: &Path,
) -> Result<Option<BlobVersion>, String> {
    // A missing intermediate tree object in a partial clone must not look like
    // a deletion. Only treat a name absent from an available tree as missing.
    let mut tree = commit.tree().map_err(unavailable)?;
    let mut parts = path.iter();
    let name = parts.next_back().ok_or(UNAVAILABLE)?;
    for component in parts {
        let Some(entry) = tree.get_name(component.to_str().ok_or(UNAVAILABLE)?) else {
            return Ok(None);
        };
        if entry.kind() != Some(git2::ObjectType::Tree) {
            return Ok(None);
        }
        let id = entry.id();
        drop(entry);
        tree = repo.find_tree(id).map_err(unavailable)?;
    }
    let Some(entry) = tree.get_name(name.to_str().ok_or(UNAVAILABLE)?) else {
        return Ok(None);
    };
    let mode = match entry.filemode() {
        0o100_644 => FileMode::Blob,
        0o100_755 => FileMode::BlobExecutable,
        0o100_664 => FileMode::BlobGroupWritable,
        _ => FileMode::Unreadable,
    };
    Ok(Some(BlobVersion {
        id: entry.id(),
        mode,
    }))
}

fn ancestor(mut commit: Commit<'_>, steps: usize) -> Result<Commit<'_>, String> {
    for _ in 0..steps {
        commit = commit.parent(0).map_err(unavailable)?;
    }
    Ok(commit)
}

fn page(
    repo: &Repository,
    head: Commit<'_>,
    path: &Path,
    scope: Scope,
    offset: usize,
) -> Result<Response, String> {
    if offset >= MAX_COMMITS {
        return Err(UNAVAILABLE.into());
    }
    let mut current = ancestor(head, offset)?;
    let mut version = file(repo, &current, path)?;
    let mut entries = Vec::new();
    let mut position = offset;
    let (next, limited) = loop {
        let parent = if current.parent_count() > 0 {
            current.parent(0).ok()
        } else {
            None
        };
        let previous = parent
            .as_ref()
            .map(|p| file(repo, p, path))
            .transpose()?
            .flatten();
        if previous != version {
            entries.push(Entry::new(&current, version.is_none()));
        }
        let Some(parent) = parent else {
            break (None, current.parent_count() > 0 || repo.is_shallow());
        };
        position += 1;
        if position == MAX_COMMITS {
            break (None, true);
        }
        if position - offset == PAGE_COMMITS || entries.len() == PAGE_CHANGES {
            break (Some(position), false);
        }
        current = parent;
        version = previous;
    };
    Ok(Response::Page {
        scope,
        entries,
        next,
        limited,
    })
}

// Build an exact new-line -> old-line mapping for unchanged spans. git2's general
// blame follows renames and can diff the entire tree. We only open this path.
fn previous_lines(old: &str, new: &str) -> Result<Vec<Option<usize>>, String> {
    let mut opts = DiffOptions::new();
    opts.force_text(true).context_lines(0).interhunk_lines(0);
    let patch = Patch::from_buffers(old.as_bytes(), None, new.as_bytes(), None, Some(&mut opts))
        .map_err(unavailable)?;
    let start = |line: u32, size: u32| (line as usize).saturating_sub(usize::from(size != 0));
    let mut map = Vec::new();
    let mut old_at = 0;
    for n in 0..patch.num_hunks() {
        let (hunk, _) = patch.hunk(n).map_err(unavailable)?;
        let old_start = start(hunk.old_start(), hunk.old_lines());
        let new_start = start(hunk.new_start(), hunk.new_lines());
        map.extend((old_at..old_start).map(Some));
        if map.len() != new_start {
            return Err(UNAVAILABLE.into());
        }
        map.resize(new_start + hunk.new_lines() as usize, None);
        old_at = old_start + hunk.old_lines() as usize;
    }
    map.extend((old_at..old.lines().count()).map(Some));
    if map.len() != new.lines().count() {
        return Err(UNAVAILABLE.into());
    }
    Ok(map)
}

fn blame(
    repo: &Repository,
    mut current: Commit<'_>,
    path: &Path,
    mut version: BlobVersion,
) -> Result<Response, String> {
    let FileVersion::Text(mut text) = read_blob(repo, Some(version)) else {
        return Err(UNAVAILABLE.into());
    };
    let count = text.lines().count();
    if count > MAX_BLAME_LINES || text.replace("\r\n", "").contains('\r') {
        return Err(TOO_LARGE.into());
    }
    let mut commits = Vec::new();
    let mut lines = vec![None; count];
    let mut pending: Vec<_> = (0..count).map(|line| (line, line)).collect();
    let mut bytes = text.len();
    for _ in 0..MAX_BLAME_COMMITS {
        if pending.is_empty() {
            break;
        }
        let parent = if current.parent_count() == 0 && !repo.is_shallow() {
            None
        } else if let Ok(parent) = current.parent(0) {
            Some(parent)
        } else {
            break;
        };
        let previous = parent
            .as_ref()
            .map(|p| file(repo, p, path))
            .transpose()?
            .flatten();
        let Some((older, previous)) = parent.zip(previous) else {
            for (line, _) in pending.drain(..) {
                lines[line] = Some(commits.len());
            }
            commits.push(Entry::new(&current, false));
            break;
        };
        if previous.mode == FileMode::Unreadable {
            break;
        }
        if previous.id != version.id {
            let FileVersion::Text(old) = read_blob(repo, Some(previous)) else {
                break;
            };
            bytes += old.len();
            if bytes > MAX_BLAME_BYTES || old.lines().count() > MAX_BLAME_LINES {
                break;
            }
            let map = previous_lines(&old, &text)?;
            let before = pending.len();
            pending.retain_mut(|(line, at)| {
                if let Some(previous) = map[*at] {
                    *at = previous;
                    true
                } else {
                    lines[*line] = Some(commits.len());
                    false
                }
            });
            if pending.len() != before {
                commits.push(Entry::new(&current, false));
            }
            text = old;
        }
        current = older;
        version = previous;
    }
    Ok(Response::Blame {
        commits,
        lines,
        limited: !pending.is_empty(),
    })
}

fn inspect(project: &Project, path: &str, request: Request) -> Result<Response, String> {
    let path = review_relative_path(path, false).map_err(|_| UNAVAILABLE)?;
    let open = || open_git(&project.directory()?, &project.root);
    let repo = open()?;
    let head = GitHead::load(&repo).map_err(unavailable)?;
    let oid = head.commit.ok_or(UNAVAILABLE)?;
    let scope = Scope {
        head: oid.to_string(),
        branch: head.branch(),
    };
    let current = repo.find_commit(oid).map_err(unavailable)?;
    let attribute_lines = matches!(request, Request::Blame { .. });
    let response = match request {
        Request::List {
            scope: expected,
            offset,
        } => {
            if expected.as_ref().is_some_and(|s| s != &scope) || (expected.is_none() && offset != 0)
            {
                return Err(STALE.into());
            }
            page(&repo, current, &path, scope, offset)?
        }
        Request::Read {
            scope: expected,
            oid,
        }
        | Request::Blame {
            scope: expected,
            oid,
        } => {
            if scope != expected || oid.len() != scope.head.len() {
                return Err(STALE.into());
            }
            let id = Oid::from_str(&oid).map_err(unavailable)?;
            let mut selected = current;
            for _ in 1..MAX_COMMITS {
                if selected.id() == id {
                    break;
                }
                selected = selected.parent(0).map_err(unavailable)?;
            }
            if selected.id() != id {
                return Err(UNAVAILABLE.into());
            }
            let blob = file(&repo, &selected, &path)?;
            if attribute_lines {
                blame(&repo, selected, &path, blob.ok_or(UNAVAILABLE)?)?
            } else {
                Response::Source(read_blob(&repo, blob))
            }
        }
    };
    if GitHead::load(&open()?).map_err(unavailable)? != head {
        return Err(STALE.into());
    }
    Ok(response)
}

#[tauri::command]
pub(crate) async fn code_review_file_history(
    project_id: Uuid,
    path: String,
    request: Request,
    state: State<'_, ReviewState>,
) -> Result<HistoryResult, String> {
    static READERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = READERS.try_acquire().map_err(|_| "codeHistoryBusy")?;
    let project = state.project(project_id)?;
    let active = Arc::clone(&project);
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        inspect(&active, &path, request)
    })
    .await
    .map_err(|_| UNAVAILABLE)??;
    if !Arc::ptr_eq(&project, &state.project(project_id)?) {
        return Err(STALE.into());
    }
    Ok(HistoryResult(result))
}

#[cfg(all(test, not(feature = "mac-app-store")))]
mod tests {
    use std::fs;

    use super::super::tests::commit;
    use super::*;

    fn fixture() -> (tempfile::TempDir, Repository, Project, Oid) {
        let dir = tempfile::tempdir().unwrap();
        let repo = Repository::init(dir.path()).unwrap();
        fs::write(dir.path().join("f"), "one\ntwo\nthree\n").unwrap();
        let root = commit(&repo, &["f"]);
        let project = Project::open(dir.path().to_owned()).unwrap();
        (dir, repo, project, root)
    }

    fn list(project: &Project) -> (Scope, Vec<Entry>) {
        let Response::Page { entries, scope, .. } = inspect(
            project,
            "f",
            Request::List {
                scope: None,
                offset: 0,
            },
        )
        .unwrap() else {
            panic!()
        };
        (scope, entries)
    }

    fn read(scope: &Scope, oid: Oid) -> Request {
        Request::Read {
            scope: scope.clone(),
            oid: oid.to_string(),
        }
    }

    #[test]
    fn lists_exact_versions_without_reading_or_updating_the_worktree() {
        let (dir, repo, project, root) = fixture();
        fs::write(dir.path().join("f"), "one\nthree\n").unwrap();
        let middle = commit(&repo, &["f"]);
        fs::write(dir.path().join("f"), "zero\none\nthree\nend").unwrap();
        let last = commit(&repo, &["f"]);
        fs::write(dir.path().join("other"), "other").unwrap();
        commit(&repo, &["other"]);
        fs::write(dir.path().join("f"), "local").unwrap();
        let index = fs::read(repo.path().join("index")).unwrap();
        let (scope, entries) = list(&project);
        assert_eq!(
            entries.iter().map(|e| e.oid.clone()).collect::<Vec<_>>(),
            [last.to_string(), middle.to_string(), root.to_string()]
        );
        assert!(matches!(inspect(&project, "f", read(&scope, root)),
            Ok(Response::Source(FileVersion::Text(t))) if t == "one\ntwo\nthree\n"));
        assert!(matches!(inspect(&project, "f", read(&scope, last)),
            Ok(Response::Source(FileVersion::Text(t))) if t == "zero\none\nthree\nend"));
        let Response::Blame {
            commits,
            lines,
            limited,
        } = inspect(
            &project,
            "f",
            Request::Blame {
                scope,
                oid: last.to_string(),
            },
        )
        .unwrap()
        else {
            panic!()
        };
        assert!(!limited);
        assert_eq!(lines, [Some(0), Some(1), Some(1), Some(0)]);
        assert_eq!(commits[0].oid, last.to_string());
        assert_eq!(commits[1].oid, root.to_string());
        assert_eq!(fs::read_to_string(dir.path().join("f")).unwrap(), "local");
        assert_eq!(index, fs::read(repo.path().join("index")).unwrap());
    }

    #[test]
    fn attribution_handles_empty_crlf_replacements_and_newline_only_changes() {
        assert_eq!(previous_lines("", "new").unwrap(), [None]);
        assert!(previous_lines("gone", "").unwrap().is_empty());
        assert_eq!(
            previous_lines("a\r\nb\r\nc\r\n", "a\r\nnew\r\nc\r\n").unwrap(),
            [Some(0), None, Some(2)]
        );
        assert_eq!(previous_lines("a\nb", "a\nb\n").unwrap(), [Some(0), None]);
        assert_eq!(
            previous_lines("a\nb\nc\nd", "b\nc\n").unwrap(),
            [Some(1), Some(2)]
        );
    }

    #[test]
    fn unchanged_spans_are_monotone_and_byte_identical_across_short_edits() {
        let cases: Vec<_> = (1..32)
            .map(|mut value| {
                let mut text = String::new();
                while value > 1 {
                    text.push_str(if value % 2 == 0 { "a\n" } else { "b\n" });
                    value /= 2;
                }
                text
            })
            .collect();
        for old in &cases {
            for new in &cases {
                let map = previous_lines(old, new).unwrap();
                let mut last = None;
                for (j, i) in map.into_iter().enumerate() {
                    if let Some(i) = i {
                        assert!(last.is_none_or(|last| last < i));
                        assert_eq!(old.lines().nth(i), new.lines().nth(j));
                        last = Some(i);
                    }
                }
            }
        }
    }

    #[test]
    fn nested_rename_starts_a_new_history_and_missing_objects_are_not_deletions() {
        let (dir, repo, project, _) = fixture();
        fs::create_dir(dir.path().join("new")).unwrap();
        fs::rename(dir.path().join("f"), dir.path().join("new/f")).unwrap();
        let mut index = repo.index().unwrap();
        index.remove_path(Path::new("f")).unwrap();
        index.write().unwrap();
        let moved = commit(&repo, &["new/f"]);
        let request = || Request::List {
            scope: None,
            offset: 0,
        };
        let Response::Page { entries, .. } = inspect(&project, "new/f", request()).unwrap() else {
            panic!()
        };
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].oid, moved.to_string());
        let subtree = repo
            .find_commit(moved)
            .unwrap()
            .tree()
            .unwrap()
            .get_name("new")
            .unwrap()
            .id()
            .to_string();
        let file = repo
            .path()
            .join("objects")
            .join(&subtree[..2])
            .join(&subtree[2..]);
        fs::rename(file, dir.path().join("saved_tree")).unwrap();
        assert!(inspect(&project, "new/f", request()).is_err());
    }

    #[test]
    fn shallow_boundary_is_readable_but_does_not_guess_line_origins() {
        let (dir, repo, project, root) = fixture();
        fs::write(dir.path().join("f"), "one\nchanged\n").unwrap();
        let head = commit(&repo, &["f"]);
        fs::write(repo.path().join("shallow"), format!("{head}\n")).unwrap();
        let oid = root.to_string();
        let file = repo.path().join("objects").join(&oid[..2]).join(&oid[2..]);
        fs::rename(file, dir.path().join("saved_commit")).unwrap();
        let Response::Page {
            entries,
            scope,
            limited,
            ..
        } = inspect(
            &project,
            "f",
            Request::List {
                scope: None,
                offset: 0,
            },
        )
        .unwrap()
        else {
            panic!()
        };
        assert!(limited);
        assert_eq!(entries[0].oid, head.to_string());
        let Response::Blame {
            commits,
            lines,
            limited,
        } = inspect(
            &project,
            "f",
            Request::Blame {
                scope,
                oid: head.to_string(),
            },
        )
        .unwrap()
        else {
            panic!()
        };
        assert!(limited && commits.is_empty());
        assert_eq!(lines, [None, None]);
    }

    #[test]
    fn stop_at_deletion_even_if_restored_with_identical_bytes() {
        let (_dir, repo, project, root) = fixture();
        let mut index = repo.index().unwrap();
        index.remove_path(Path::new("f")).unwrap();
        index.write().unwrap();
        let deletion = commit(&repo, &[]);
        let restored = commit(&repo, &["f"]);
        let (scope, entries) = list(&project);
        assert_eq!(entries.len(), 3);
        assert!(entries[1].deleted);
        assert!(matches!(
            inspect(&project, "f", read(&scope, deletion)),
            Ok(Response::Source(FileVersion::Missing))
        ));
        let Response::Blame { commits, lines, .. } = inspect(
            &project,
            "f",
            Request::Blame {
                scope,
                oid: restored.to_string(),
            },
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(commits.len(), 1);
        assert_ne!(commits[0].oid, root.to_string());
        assert_eq!(commits[0].oid, restored.to_string());
        assert_eq!(lines, vec![Some(0); 3]);
    }

    #[test]
    fn restricts_history_to_active_head_first_parent_and_rejects_drift() {
        let (dir, repo, project, root) = fixture();
        let initial = repo.find_commit(root).unwrap();
        let signature = git2::Signature::now("Origin", "user@example.test").unwrap();
        let side = repo
            .commit(
                None,
                &signature,
                &signature,
                "side",
                &initial.tree().unwrap(),
                &[&initial],
            )
            .unwrap();
        let old = list(&project).0;
        assert!(inspect(&project, "f", read(&old, side)).is_err());
        fs::write(dir.path().join("f"), "merge\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("f")).unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let merged = repo
            .commit(
                Some("HEAD"),
                &signature,
                &signature,
                "merge",
                &tree,
                &[&initial, &repo.find_commit(side).unwrap()],
            )
            .unwrap();
        assert!(matches!(inspect(&project, "f", read(&old, root)), Err(error) if error == STALE));
        let (scope, entries) = list(&project);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].oid, merged.to_string());
        assert!(inspect(&project, "f", read(&scope, side)).is_err());
        for path in ["", "../f", "/etc/passwd", ".git/config", "a/../f"] {
            assert!(inspect(&project, path, read(&scope, root)).is_err());
        }
        repo.set_head_detached(merged).unwrap();
        assert!(matches!(inspect(&project, "f", read(&scope, root)), Err(error) if error == STALE));
    }

    #[test]
    fn rejects_unsupported_blobs_and_bounds_blame() {
        let (dir, repo, project, _) = fixture();
        fs::write(dir.path().join("f"), b"a\0b").unwrap();
        let binary = commit(&repo, &["f"]);
        fs::write(dir.path().join("f"), vec![b'b'; 512 * 1024 + 1]).unwrap();
        let large = commit(&repo, &["f"]);
        fs::write(dir.path().join("f"), "\n".repeat(MAX_BLAME_LINES + 1)).unwrap();
        let long = commit(&repo, &["f"]);
        let scope = list(&project).0;
        assert!(matches!(
            inspect(&project, "f", read(&scope, binary)),
            Ok(Response::Source(FileVersion::Binary))
        ));
        assert!(matches!(
            inspect(&project, "f", read(&scope, large)),
            Ok(Response::Source(FileVersion::TooLarge))
        ));
        assert!(
            matches!(inspect(&project, "f", Request::Blame{scope, oid:long.to_string()}), Err(error) if error == TOO_LARGE)
        );
        fs::write(dir.path().join("f"), "short\n").unwrap();
        let head = commit(&repo, &["f"]);
        let scope = list(&project).0;
        assert!(
            matches!(inspect(&project, "f", Request::Blame { scope, oid: head.to_string() }), Ok(Response::Blame {limited: true, lines, ..}) if lines == [None])
        );
    }

    #[cfg(unix)]
    #[test]
    fn does_not_read_link_objects() {
        let (dir, repo, project, _) = fixture();
        std::os::unix::fs::symlink("f", dir.path().join("link")).unwrap();
        let linked = commit(&repo, &["link"]);
        let scope = list(&project).0;
        assert!(matches!(
            inspect(&project, "link", read(&scope, linked)),
            Ok(Response::Source(FileVersion::Unreadable))
        ));
    }

    #[test]
    fn paginates_changes_on_commit_boundaries_and_refuses_stale_cursors() {
        let (dir, repo, project, root) = fixture();
        for n in 0..PAGE_CHANGES {
            fs::write(dir.path().join("f"), n.to_string()).unwrap();
            commit(&repo, &["f"]);
        }
        let Response::Page {
            entries,
            scope,
            next,
            limited,
        } = inspect(
            &project,
            "f",
            Request::List {
                scope: None,
                offset: 0,
            },
        )
        .unwrap()
        else {
            panic!()
        };
        assert!(!limited);
        assert_eq!(entries.len(), PAGE_CHANGES);
        let more = || Request::List {
            scope: Some(scope.clone()),
            offset: next.unwrap(),
        };
        let Response::Page { entries, next, .. } = inspect(&project, "f", more()).unwrap() else {
            panic!()
        };
        assert!(next.is_none());
        assert_eq!(entries[0].oid, root.to_string());
        fs::write(dir.path().join("other"), "unrelated").unwrap();
        commit(&repo, &["other"]);
        assert!(matches!(inspect(&project, "f", more()), Err(error) if error == STALE));
    }
}
