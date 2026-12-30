//! Read-only checkpoints for a round of feedback. Never write Git objects for private edits.
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{self, ErrorKind, Read},
    path::Path,
};

use git2::{Delta, DiffOptions, FileMode, Oid, Tree};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;
use uuid::Uuid;

use super::{
    FileVersion, GitHead, MAX_CHANGES, MAX_FILE_BYTES, Project, Repository, ReviewState, STALE,
    UNAVAILABLE, open_git, open_nested_directory, review_index, review_index_revision,
    review_relative_path,
};
use crate::code_view::files::open_regular_file_nofollow;
use crate::text_file::MAX_TEXT;

// Keep the dirty digest budget independent of which feedback paths were requested.
const READ_BUDGET: u64 = 32 * 1024 * 1024;
const PREVIEW_BUDGET: usize = 8 * 1024 * 1024;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoundInput {
    previous_head: Option<String>,
    paths: Vec<String>,
    #[serde(default)]
    metadata_only: bool,
    /// Keep the full checkout revision while returning only the selected file.
    #[serde(default)]
    single_file: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoundSnapshot {
    head: Option<String>,
    branch: Option<String>,
    index_revision: String,
    revision: String,
    limited: bool,
    diverged: bool,
    files: Vec<RoundFile>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RoundFile {
    path: String,
    digest: Option<String>,
    after: FileVersion,
    before: Option<FileVersion>,
    before_digest: Option<String>,
    dirty: bool,
}

struct Evidence {
    digest: Option<String>,
    version: FileVersion,
}

impl Evidence {
    fn unavailable(version: FileVersion) -> Self {
        Self {
            digest: None,
            version,
        }
    }

    fn missing() -> Self {
        Self {
            digest: Some(content_digest(0, &[])),
            version: FileVersion::Missing,
        }
    }

    fn from_bytes(mode: u32, bytes: &[u8], preview: bool) -> Self {
        let version = if !preview || bytes.len() as u64 > MAX_FILE_BYTES {
            FileVersion::TooLarge
        } else if bytes.contains(&0) {
            FileVersion::Binary
        } else if let Ok(text) = std::str::from_utf8(bytes) {
            FileVersion::Text(text.to_owned())
        } else {
            FileVersion::Encoding
        };
        Self {
            digest: Some(content_digest(mode, bytes)),
            version,
        }
    }

    fn limit_preview(&mut self, remaining: &mut usize) {
        if let FileVersion::Text(text) = &self.version {
            if let Some(left) = remaining.checked_sub(text.len()) {
                *remaining = left;
            } else {
                self.version = FileVersion::TooLarge;
            }
        }
    }
}

fn content_digest(mode: u32, bytes: &[u8]) -> String {
    let hash = Sha256::new()
        .chain_update(mode.to_le_bytes())
        .chain_update(bytes);
    format!("{:x}", hash.finalize())
}

fn disk_evidence(
    directory: &Repository,
    path: &Path,
    index: &git2::Index,
    remaining: &mut u64,
    preview: bool,
) -> Evidence {
    let mut read = || -> io::Result<_> {
        let parent = open_nested_directory(
            &directory.dir,
            path.parent().ok_or(ErrorKind::InvalidInput)?,
        )?;
        let name = Path::new(path.file_name().ok_or(ErrorKind::InvalidInput)?);
        let limit = MAX_TEXT.min(*remaining);
        let (file, meta) = open_regular_file_nofollow(&parent, name, limit)?;
        let mut bytes = Vec::new();
        let result = file.take(limit + 1).read_to_end(&mut bytes);
        *remaining = remaining.saturating_sub(bytes.len() as u64);
        result?;
        if bytes.len() as u64 != meta.len() {
            return Err(ErrorKind::InvalidData.into());
        }
        #[cfg(unix)]
        let executable = {
            use cap_std::fs::PermissionsExt;
            let _ = index;
            meta.permissions().mode() & 0o100 != 0
        };
        #[cfg(not(unix))]
        let executable = index
            .get_path(path, 0)
            .is_some_and(|entry| entry.mode == 0o100_755);
        let mode = if executable { 0o100_755 } else { 0o100_644 };
        Ok((mode, bytes))
    };
    match read() {
        Ok((mode, bytes)) => Evidence::from_bytes(mode, &bytes, preview),
        Err(err) if err.kind() == ErrorKind::NotFound => Evidence::missing(),
        Err(err) if err.kind() == ErrorKind::FileTooLarge => {
            Evidence::unavailable(FileVersion::TooLarge)
        }
        Err(_) => Evidence::unavailable(FileVersion::Unreadable),
    }
}

fn tree_evidence(
    repo: &git2::Repository,
    tree: &Tree<'_>,
    path: &Path,
    remaining: &mut u64,
    preview: bool,
) -> Evidence {
    let mut read = || -> Result<Evidence, git2::Error> {
        let entry = match tree.get_path(path) {
            Ok(entry) => entry,
            Err(error) if error.code() == git2::ErrorCode::NotFound => {
                return Ok(Evidence::missing());
            }
            Err(error) => return Err(error),
        };
        if !matches!(entry.filemode(), 0o100_644 | 0o100_755 | 0o100_664) {
            return Ok(Evidence::unavailable(FileVersion::Unreadable));
        }
        let (bytes, _) = repo.odb()?.read_header(entry.id())?;
        if bytes as u64 > MAX_TEXT.min(*remaining) {
            return Ok(Evidence::unavailable(FileVersion::TooLarge));
        }
        let blob = repo.find_blob(entry.id())?;
        *remaining -= bytes as u64;
        Ok(Evidence::from_bytes(
            entry.filemode().cast_unsigned(),
            blob.content(),
            preview,
        ))
    };
    read().unwrap_or_else(|_| Evidence::unavailable(FileVersion::Unreadable))
}

// Disable rename detection. The old and new names are distinct paths for round comparisons.
fn add_paths(paths: &mut BTreeSet<String>, diff: &git2::Diff<'_>, limited: &mut bool) {
    for delta in diff.deltas() {
        if matches!(delta.status(), Delta::Conflicted | Delta::Unreadable) {
            *limited = true;
        }
        for file in [delta.old_file(), delta.new_file()] {
            if file.mode() == FileMode::Commit {
                *limited = true;
            }
            let Some(path) = file
                .path_bytes()
                .and_then(|bytes| std::str::from_utf8(bytes).ok())
                .filter(|path| review_relative_path(path, false).is_ok())
            else {
                *limited = true;
                continue;
            };
            if paths.len() == MAX_CHANGES && !paths.contains(path) {
                *limited = true;
                return;
            }
            paths.insert(path.to_owned());
        }
    }
}

struct DirtyPaths {
    hashed: BTreeSet<String>,
    extra: BTreeSet<String>,
}

fn modified_paths(
    repo: &git2::Repository,
    index: &git2::Index,
    head: Option<&Tree<'_>>,
    requested: &[String],
    limited: &mut bool,
) -> Result<DirtyPaths, git2::Error> {
    let mut paths = BTreeSet::new();
    let mut options = DiffOptions::new();
    options.skip_binary_check(true).update_index(false);
    let staged = repo.diff_tree_to_index(head, Some(index), Some(&mut options))?;
    add_paths(&mut paths, &staged, limited);
    options
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .include_unreadable(true);
    let unstaged = repo.diff_index_to_workdir(Some(index), Some(&mut options))?;
    add_paths(&mut paths, &unstaged, limited);
    // The result is incomplete once capped. Still label requested paths correctly
    // without letting the request alter which files enter the checkout digest.
    let mut extra = BTreeSet::new();
    if paths.len() == MAX_CHANGES && *limited && !requested.is_empty() {
        let wanted: BTreeSet<_> = requested
            .iter()
            .take(MAX_CHANGES)
            .map(String::as_str)
            .collect();
        for delta in staged.deltas().chain(unstaged.deltas()) {
            if let Some(path) = delta
                .new_file()
                .path_bytes()
                .and_then(|bytes| std::str::from_utf8(bytes).ok())
                && wanted.contains(path)
                && !paths.contains(path)
            {
                extra.insert(path.to_owned());
            }
        }
    }
    Ok(DirtyPaths {
        hashed: paths,
        extra,
    })
}

fn previous_commit(input: &RoundInput) -> Result<Option<Oid>, String> {
    input
        .previous_head
        .as_deref()
        .map(|raw| {
            if raw.len() != 40 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(STALE.to_owned());
            }
            Oid::from_str(raw).map_err(|_| STALE.to_owned())
        })
        .transpose()
}

fn previous_changes(
    repo: &git2::Repository,
    previous: Option<&Tree<'_>>,
    current: Option<&Tree<'_>>,
    limited: &mut bool,
) -> Result<BTreeSet<String>, String> {
    let mut paths = BTreeSet::new();
    if previous.is_some() {
        let diff = repo
            .diff_tree_to_tree(
                previous,
                current,
                Some(DiffOptions::new().skip_binary_check(true)),
            )
            .map_err(|_| UNAVAILABLE)?;
        add_paths(&mut paths, &diff, limited);
    }
    Ok(paths)
}

fn preview_paths(
    requested: &[String],
    dirty_files: &BTreeMap<String, Evidence>,
    changed: &BTreeSet<String>,
    limited: &mut bool,
) -> Result<Vec<String>, String> {
    let mut paths = Vec::new();
    let mut seen = BTreeSet::new();
    for path in requested
        .iter()
        .take(MAX_CHANGES)
        .chain(dirty_files.keys())
        .chain(changed)
    {
        if !seen.insert(path) {
            continue;
        }
        if paths.len() == MAX_CHANGES {
            *limited = true;
            break;
        }
        review_relative_path(path, false).map_err(|_| UNAVAILABLE)?;
        paths.push(path.clone());
    }
    Ok(paths)
}

fn capture(project: &Project, input: &RoundInput, preview: bool) -> Result<RoundSnapshot, String> {
    if input.single_file && input.paths.len() != 1 {
        return Err(UNAVAILABLE.into());
    }
    let directory = project.directory()?;
    let repo = open_git(&directory, &project.root)?;
    let head = GitHead::load(&repo).map_err(|_| UNAVAILABLE)?;
    let index = repo.index().map_err(|_| UNAVAILABLE)?;
    let tree = |id| repo.find_commit(id).and_then(|commit| commit.tree());
    let current = head.commit.map(tree).transpose().map_err(|_| UNAVAILABLE)?;
    let previous_id = previous_commit(input)?;
    let previous = previous_id.and_then(|id| tree(id).ok());
    let diverged = previous_id.is_some_and(|old| {
        head.commit
            .is_none_or(|new| new != old && !repo.graph_descendant_of(new, old).unwrap_or(false))
    });
    let mut limited = current.is_none()
        || index.has_conflicts()
        || (previous_id.is_some() && previous.is_none())
        || input.paths.len() > MAX_CHANGES;
    let changed = if input.single_file {
        BTreeSet::new()
    } else {
        previous_changes(&repo, previous.as_ref(), current.as_ref(), &mut limited)?
    };
    let dirty = modified_paths(&repo, &index, current.as_ref(), &input.paths, &mut limited)
        .map_err(|_| UNAVAILABLE)?;
    let index_revision = review_index_revision(&review_index::revision(&index), &head);
    let mut hash = Sha256::new().chain_update(index_revision.as_bytes());
    let mut dirty_files = BTreeMap::new();
    let mut budget = READ_BUDGET;
    for path in dirty.hashed {
        let include = !input.single_file || path == input.paths[0];
        let data = disk_evidence(
            &directory,
            Path::new(&path),
            &index,
            &mut budget,
            preview && include,
        );
        limited |= data.digest.is_none();
        hash.update((path.len() as u64).to_le_bytes());
        hash.update(path.as_bytes());
        hash.update(data.digest.as_deref().unwrap_or("-"));
        if include {
            dirty_files.insert(path, data);
        }
    }
    let paths = preview_paths(&input.paths, &dirty_files, &changed, &mut limited)?;
    let mut budget = READ_BUDGET;
    let mut text = PREVIEW_BUDGET;
    let mut files = Vec::with_capacity(paths.len());
    for path in paths {
        let relative = Path::new(&path);
        let evidence = dirty_files.remove(&path);
        let is_dirty = evidence.is_some() || dirty.extra.contains(&path);
        let mut after = evidence
            .unwrap_or_else(|| disk_evidence(&directory, relative, &index, &mut budget, preview));
        if !is_dirty {
            // An ignored or sparse path is not covered by the checkout-wide revision.
            limited |= index.get_path(relative, 0).map_or(
                !matches!(after.version, FileVersion::Missing),
                |entry| {
                    git2::IndexEntryFlag::from_bits_truncate(entry.flags).is_valid()
                        || git2::IndexEntryExtendedFlag::from_bits_truncate(entry.flags_extended)
                            .is_skip_worktree()
                },
            );
        }
        let mut before = previous
            .as_ref()
            .map(|tree| tree_evidence(&repo, tree, relative, &mut budget, preview));
        limited |=
            after.digest.is_none() || before.as_ref().is_some_and(|value| value.digest.is_none());
        after.limit_preview(&mut text);
        if let Some(old) = &mut before {
            old.limit_preview(&mut text);
        }
        files.push(RoundFile {
            path,
            digest: after.digest,
            after: after.version,
            before_digest: before.as_ref().and_then(|value| value.digest.clone()),
            before: before.map(|value| value.version),
            dirty: is_dirty,
        });
    }
    Ok(RoundSnapshot {
        head: head.commit.map(|id| id.to_string()),
        branch: head.branch(),
        index_revision,
        revision: format!("{:x}", hash.finalize()),
        limited,
        diverged,
        files,
    })
}

fn snapshot(project: &Project, input: &RoundInput) -> Result<RoundSnapshot, String> {
    verify(
        project,
        input,
        capture(project, input, !input.metadata_only)?,
    )
}

fn verify(
    project: &Project,
    input: &RoundInput,
    mut round: RoundSnapshot,
) -> Result<RoundSnapshot, String> {
    // The second pass reopens the repository and index and re-reads disk bytes. Git's
    // index revision alone does not cover a second edit to an already dirty file.
    let check = capture(project, input, false)?;
    if round.revision != check.revision
        || round.limited != check.limited
        || project.git_revision()? != round.index_revision
        || round.files.len() != check.files.len()
        || round.files.iter().zip(check.files).any(|(first, last)| {
            first.path != last.path
                || first.digest != last.digest
                || first.before_digest != last.before_digest
        })
    {
        return Err(STALE.into());
    }
    if input.metadata_only {
        round.files.clear();
    }
    Ok(round)
}

#[tauri::command]
pub(crate) async fn code_review_round(
    project_id: Uuid,
    input: RoundInput,
    state: State<'_, ReviewState>,
) -> Result<RoundSnapshot, String> {
    static READERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = READERS.acquire().await.map_err(|_| UNAVAILABLE)?;
    let project = state.project(project_id)?;
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        snapshot(&project, &input)
    })
    .await
    .map_err(|_| UNAVAILABLE)??;
    state.project(project_id)?;
    Ok(result)
}

#[cfg(all(test, not(feature = "mac-app-store")))]
mod tests {
    use super::super::tests::commit;
    use super::*;
    use std::{fs, time::Instant};

    fn fixture() -> (tempfile::TempDir, git2::Repository, Project, Oid) {
        let dir = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(dir.path()).unwrap();
        fs::write(dir.path().join("first"), b"original\n").unwrap();
        let head = commit(&repo, &["first"]);
        let project = Project::open(dir.path().to_owned()).unwrap();
        (dir, repo, project, head)
    }

    fn request(previous: Option<Oid>, paths: &[&str]) -> RoundInput {
        RoundInput {
            previous_head: previous.map(|oid| oid.to_string()),
            paths: paths.iter().map(|path| (*path).to_owned()).collect(),
            ..RoundInput::default()
        }
    }

    fn file<'a>(data: &'a RoundSnapshot, path: &str) -> &'a RoundFile {
        data.files.iter().find(|item| item.path == path).unwrap()
    }

    #[test]
    fn single_file_checks_other_dirty_files_without_returning_their_contents() {
        let (dir, _repo, project, head) = fixture();
        let selected = |paths: &[&str]| RoundInput {
            single_file: true,
            ..request(Some(head), paths)
        };
        assert!(snapshot(&project, &selected(&[])).is_err());
        assert!(snapshot(&project, &selected(&["first", "other"])).is_err());
        let input = selected(&["first"]);
        let path = dir.path().join("other");
        fs::write(&path, b"unrelated").unwrap();
        let first = snapshot(&project, &input).unwrap();
        assert_eq!(first.files.len(), 1);
        assert_eq!(first.files[0].path, "first");
        fs::write(path, b"changed").unwrap();
        assert!(matches!(verify(&project, &input, first), Err(e) if e == STALE));
    }

    #[test]
    fn reads_final_bytes_across_staging_and_detects_drift_during_collection() {
        let (dir, repo, project, head) = fixture();
        let path = dir.path().join("first");
        let input = request(Some(head), &["first", "first"]);
        let clean = snapshot(&project, &input).unwrap();
        assert!(!clean.limited && !clean.diverged);
        assert_eq!(clean.files.len(), 1);
        assert_eq!(clean.files[0].before_digest, clean.files[0].digest);
        assert!(!clean.files[0].dirty);
        fs::write(&path, "staged\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("first")).unwrap();
        index.write().unwrap();
        fs::write(&path, "unstaged\n").unwrap();
        fs::write(dir.path().join("added"), b"").unwrap();
        let original_index = fs::read(repo.path().join("index")).unwrap();
        let mixed = snapshot(&project, &input).unwrap();
        assert_eq!(mixed.files.len(), 2);
        assert!(mixed.files.iter().all(|f| f.dirty));
        assert!(matches!(&mixed.files[0].after, FileVersion::Text(value) if value == "unstaged\n"));
        let selected = snapshot(
            &project,
            &RoundInput {
                single_file: true,
                ..request(Some(head), &["first"])
            },
        )
        .unwrap();
        assert_eq!(selected.revision, mixed.revision);
        assert_eq!(selected.files.len(), 1);
        assert_eq!(selected.files[0].path, "first");
        assert_eq!(selected.files[0].digest, mixed.files[0].digest);
        assert_eq!(
            selected.files[0].before_digest,
            mixed.files[0].before_digest
        );
        let added = file(&mixed, "added");
        assert!(matches!(added.before, Some(FileVersion::Missing)));
        assert_ne!(added.before_digest, added.digest);
        assert_eq!(project.git_revision().unwrap(), mixed.index_revision);
        let probe = snapshot(
            &project,
            &RoundInput {
                metadata_only: true,
                ..RoundInput::default()
            },
        )
        .unwrap();
        assert!(probe.files.is_empty());
        assert_eq!(mixed.revision, probe.revision);
        assert_eq!(original_index, fs::read(repo.path().join("index")).unwrap());
        fs::write(&path, "modified\n").unwrap();
        assert!(matches!(verify(&project, &input, mixed), Err(e) if e == STALE));
        fs::write(&path, "original\n").unwrap();
        fs::remove_file(dir.path().join("added")).unwrap();
        let staged_only = snapshot(&project, &input).unwrap();
        assert!(staged_only.files[0].dirty);
        assert_ne!(clean.revision, staged_only.revision);
        assert_eq!(clean.files[0].digest, staged_only.files[0].digest);
        assert!(
            matches!(&staged_only.files[0].after, FileVersion::Text(value) if value == "original\n")
        );
    }

    #[test]
    fn exact_trees_include_both_rename_paths_after_commit_and_on_rewind() {
        let (dir, repo, project, head) = fixture();
        fs::rename(dir.path().join("first"), dir.path().join("renamed")).unwrap();
        let mut index = repo.index().unwrap();
        index.remove_path(Path::new("first")).unwrap();
        index.add_path(Path::new("renamed")).unwrap();
        index.write().unwrap();
        let input = request(Some(head), &[]);
        let staged = snapshot(&project, &input).unwrap();
        assert_eq!(staged.files.len(), 2);
        assert!(staged.files.iter().all(|f| f.dirty));
        let renamed = commit(&repo, &[]);
        let result = snapshot(&project, &input).unwrap();
        assert!(!result.diverged && !result.limited);
        assert_eq!(result.files.len(), 2);
        assert!(result.files.iter().all(|f| !f.dirty));
        assert!(matches!(file(&result, "first").after, FileVersion::Missing));
        assert_eq!(
            file(&result, "first").before_digest,
            file(&result, "renamed").digest
        );
        assert_eq!(
            result.revision,
            snapshot(&project, &RoundInput::default()).unwrap().revision
        );
        repo.reset(
            &repo.find_object(head, None).unwrap(),
            git2::ResetType::Hard,
            None,
        )
        .unwrap();
        let rewind = snapshot(&project, &request(Some(renamed), &[])).unwrap();
        assert!(rewind.diverged);
        assert_eq!(rewind.files.len(), 2);
        assert!(matches!(
            file(&rewind, "renamed").after,
            FileVersion::Missing
        ));
        assert!(matches!(
            file(&rewind, "first").before,
            Some(FileVersion::Missing)
        ));
    }

    #[test]
    fn rejects_refs_and_traversal_and_reports_unborn_or_missing_commits() {
        let dir = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(dir.path()).unwrap();
        let project = Project::open(dir.path().to_owned()).unwrap();
        fs::write(dir.path().join("first"), "new").unwrap();
        let unborn = snapshot(&project, &RoundInput::default()).unwrap();
        assert!(unborn.limited && unborn.head.is_none());
        let head = commit(&repo, &["first"]);
        let clean = snapshot(&project, &RoundInput::default()).unwrap();
        let sha = repo.find_commit(head).unwrap();
        repo.branch("other", &sha, false).unwrap();
        repo.set_head("refs/heads/other").unwrap();
        let changed = snapshot(&project, &RoundInput::default()).unwrap();
        assert_eq!(clean.head, changed.head);
        assert_ne!(clean.revision, changed.revision);
        let unknown = snapshot(&project, &request(Some(Oid::ZERO_SHA1), &["first"])).unwrap();
        assert!(unknown.limited && unknown.diverged && unknown.files[0].before.is_none());
        for name in ["HEAD", "other", "12345"] {
            assert!(
                snapshot(
                    &project,
                    &RoundInput {
                        previous_head: Some(name.into()),
                        ..RoundInput::default()
                    }
                )
                .is_err()
            );
        }
        for path in [".git/config", "../secret", "/etc/hosts"] {
            assert!(snapshot(&project, &request(None, &[path])).is_err());
        }
    }

    #[test]
    fn binary_and_large_files_separate_raw_evidence_from_text_budget() {
        let (dir, _repo, project, _) = fixture();
        let path = dir.path().join("data");
        fs::write(&path, b"ab\0cd").unwrap();
        let binary = snapshot(&project, &RoundInput::default()).unwrap();
        assert!(!binary.limited);
        assert!(binary.files[0].digest.is_some());
        assert!(matches!(binary.files[0].after, FileVersion::Binary));
        fs::write(&path, b"ab\0ef").unwrap();
        assert_ne!(
            binary.revision,
            snapshot(&project, &RoundInput::default()).unwrap().revision
        );
        let stream = fs::File::create(path).unwrap();
        stream.set_len(MAX_TEXT).unwrap();
        let capped = snapshot(&project, &RoundInput::default()).unwrap();
        assert!(matches!(capped.files[0].after, FileVersion::TooLarge));
        assert!(!capped.limited && capped.files[0].digest.is_some());
        stream.set_len(MAX_TEXT + 1).unwrap();
        let large = snapshot(&project, &RoundInput::default()).unwrap();
        assert!(large.limited && large.files[0].digest.is_none());
        let mut over = Evidence::from_bytes(0o100_644, b"abc", true);
        over.limit_preview(&mut 2);
        assert!(matches!(over.version, FileVersion::TooLarge));
        assert!(over.digest.is_some());
    }

    #[cfg(unix)]
    #[test]
    fn tracks_executable_bit_and_never_reads_link_targets() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let (dir, _repo, project, head) = fixture();
        let path = dir.path().join("first");
        let input = request(Some(head), &["first"]);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        let changed = snapshot(&project, &input).unwrap();
        assert_ne!(changed.files[0].before_digest, changed.files[0].digest);
        let secret = tempfile::tempdir().unwrap();
        fs::write(secret.path().join("note"), "private").unwrap();
        symlink(secret.path(), dir.path().join("linked")).unwrap();
        symlink(secret.path().join("note"), dir.path().join("file")).unwrap();
        let blocked = snapshot(&project, &request(None, &["linked/note", "file"])).unwrap();
        assert!(blocked.limited);
        for name in ["linked/note", "file"] {
            assert!(file(&blocked, name).digest.is_none());
            assert!(matches!(
                file(&blocked, name).after,
                FileVersion::Unreadable
            ));
        }
    }

    #[test]
    fn review_round_prioritizes_requested_paths_and_bounds_large_checkouts() {
        let (dir, _repo, project, head) = fixture();
        for n in 0..=MAX_CHANGES {
            fs::write(dir.path().join(format!("change-{n:04}")), [b'a'; 1024]).unwrap();
        }
        let start = Instant::now();
        let round = snapshot(&project, &request(Some(head), &["change-1000", "first"])).unwrap();
        let elapsed = start.elapsed();
        assert!(round.limited);
        assert_eq!(round.files.len(), MAX_CHANGES);
        assert_eq!(round.files[0].path, "change-1000");
        assert!(round.files[0].dirty);
        assert_eq!(round.files[1].path, "first");
        let start = Instant::now();
        let probe = snapshot(
            &project,
            &RoundInput {
                metadata_only: true,
                ..RoundInput::default()
            },
        )
        .unwrap();
        eprintln!(
            "1,001 dirty files × 1 KiB. Snapshot {elapsed:?}, probe {:?}",
            start.elapsed()
        );
        assert_eq!(round.revision, probe.revision);
        assert!(probe.limited);
    }
}
