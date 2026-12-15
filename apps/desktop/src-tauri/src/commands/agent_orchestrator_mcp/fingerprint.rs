//! Fingerprints used by the queue, interactive review and session handoff.
use super::{FingerprintIssue, WorkspaceFingerprint};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path};

type FileHashes = BTreeMap<String, String>;
pub(super) const MAX_REVIEW_FILES: usize = 16;

// Paired and L4 writes can supply bounded per-file digests for later reviews.
// Store neither paths nor contents. These observations do not authorize delivery.
pub(super) async fn implementation_fingerprint(
    worktree_path: &str,
) -> (WorkspaceFingerprint, FileHashes) {
    let path = worktree_path.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut files = FileHashes::new();
        let fp = scan(&path, Some(&mut files));
        if fp.issue.is_some() {
            files.clear();
        }
        (fp, files)
    })
    .await
    .unwrap_or_else(|_| {
        (
            unavailable(None, FingerprintIssue::Unreadable),
            FileHashes::new(),
        )
    })
}

const MAX_UNTRACKED_HASH_FILES: usize = 1024;
pub(super) const MAX_UNTRACKED_BYTES: u64 = 32 * 1024 * 1024;

fn unavailable(head_commit: Option<String>, issue: FingerprintIssue) -> WorkspaceFingerprint {
    WorkspaceFingerprint {
        head_commit,
        fingerprint: "unavailable".into(),
        dirty_files: Vec::new(),
        issue: Some(issue),
    }
}

pub(crate) async fn compute_workspace_fingerprint(worktree_path: &str) -> WorkspaceFingerprint {
    let path = worktree_path.to_string();
    tokio::task::spawn_blocking(move || compute_workspace_fingerprint_sync(&path))
        .await
        .unwrap_or_else(|_| unavailable(None, FingerprintIssue::Unreadable))
}

fn non_git_workspace(
    root: &Path,
    omit: Option<&Path>,
) -> Result<WorkspaceFingerprint, FingerprintIssue> {
    let mut files = Vec::new();
    let mut dirs = vec![root.to_owned()];
    let mut visited = 0;
    while let Some(dir) = dirs.pop() {
        for item in std::fs::read_dir(dir).map_err(|_| FingerprintIssue::Unreadable)? {
            let item = item.map_err(|_| FingerprintIssue::Unreadable)?;
            if matches!(
                item.file_name().to_str(),
                Some(".git" | "node_modules" | "target" | ".DS_Store")
            ) {
                continue;
            }
            visited += 1;
            if visited > MAX_UNTRACKED_HASH_FILES {
                return Err(FingerprintIssue::FileCount);
            }
            if item
                .file_type()
                .map_err(|_| FingerprintIssue::Unreadable)?
                .is_dir()
            {
                dirs.push(item.path());
            } else {
                let path = item.path();
                let rel = path
                    .strip_prefix(root)
                    .ok()
                    .and_then(Path::to_str)
                    .ok_or(FingerprintIssue::Unreadable)?;
                if Some(path.as_path()) != omit {
                    files.push(rel.to_owned());
                }
            }
        }
    }
    files.sort();
    let mut hasher = Sha256::new();
    hasher.update(b"--NON-GIT-CONTENT--\n");
    let mut remaining = MAX_UNTRACKED_BYTES;
    for path in &files {
        hash_worktree_file(root, path, &mut hasher, &mut remaining, None)?;
    }
    Ok(WorkspaceFingerprint {
        head_commit: None,
        fingerprint: hex::encode(hasher.finalize()),
        dirty_files: files,
        issue: None,
    })
}

fn hash_worktree_file(
    root: &Path,
    rel: &str,
    hasher: &mut Sha256,
    remaining: &mut u64,
    receipts: Option<&mut FileHashes>,
) -> Result<(), FingerprintIssue> {
    use std::io::Read;
    if !Path::new(rel)
        .components()
        .all(|part| matches!(part, std::path::Component::Normal(_)))
    {
        return Err(FingerprintIssue::Unreadable);
    }
    let full = root.join(rel);
    let meta = std::fs::symlink_metadata(&full).map_err(|_| FingerprintIssue::Unreadable)?;
    hasher.update(b"\n--UNTRACKED:");
    hasher.update(rel.as_bytes());
    hasher.update(b":");
    if meta.is_symlink() {
        // Git records the link text, never the contents of its destination.
        let target = std::fs::read_link(full).map_err(|_| FingerprintIssue::Unreadable)?;
        hasher.update(b"symlink:");
        hasher.update(target.as_os_str().as_encoded_bytes());
        return Ok(());
    }
    if meta.len() > *remaining {
        return Err(FingerprintIssue::ByteLimit);
    }
    if !meta.is_file() {
        return Err(FingerprintIssue::Unreadable);
    }
    let mut options = std::fs::File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use rustix::fs::OFlags;
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits().cast_signed());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let mut file = options
        .open(full)
        .map_err(|_| FingerprintIssue::Unreadable)?;
    let actual = file.metadata().map_err(|_| FingerprintIssue::Unreadable)?;
    if !actual.is_file() || actual.len() != meta.len() {
        return Err(FingerprintIssue::Unreadable);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if actual.permissions().mode() & 0o111 != 0 {
            hasher.update(b"executable:");
        }
    }
    hasher.update(actual.len().to_le_bytes());
    let mut digest = receipts.as_ref().map(|_| Sha256::new());
    let mut buffer = [0; 8192];
    let mut read = 0;
    loop {
        let n = file
            .read(&mut buffer)
            .map_err(|_| FingerprintIssue::Unreadable)?;
        if n == 0 {
            if read != actual.len() {
                return Err(FingerprintIssue::Unreadable);
            }
            if let (Some(files), Some(digest)) = (receipts, digest) {
                files.insert(
                    hex::encode(Sha256::digest(rel.as_bytes())),
                    hex::encode(digest.finalize()),
                );
            }
            return Ok(());
        }
        let bytes = u64::try_from(n).map_err(|_| FingerprintIssue::Unreadable)?;
        read += bytes;
        if read > actual.len() {
            return Err(FingerprintIssue::Unreadable);
        }
        *remaining = remaining
            .checked_sub(bytes)
            .ok_or(FingerprintIssue::ByteLimit)?;
        hasher.update(&buffer[..n]);
        if let Some(digest) = &mut digest {
            digest.update(&buffer[..n]);
        }
    }
}

pub(super) fn compute_workspace_fingerprint_sync(worktree_path: &str) -> WorkspaceFingerprint {
    scan(worktree_path, None)
}

fn scan(worktree_path: &str, receipts: Option<&mut FileHashes>) -> WorkspaceFingerprint {
    scan_with_document(worktree_path, receipts, None, None)
}

// Navigation only. Reuse bytes already read for the fresh launch fingerprint.
// Never pass Git paths, function headers or patch contents to a prompt here.
fn review_index(diff: &[u8]) -> String {
    let mut ranges = Vec::new();
    let mut file = 0usize;
    for line in diff.split(|b| *b == b'\n') {
        if line.starts_with(b"diff --git ") {
            file += 1;
        } else if file > 0 && line.starts_with(b"@@ -") {
            let Some(range) = line
                .split(|b| *b == b' ')
                .nth(2)
                .and_then(|r| r.strip_prefix(b"+"))
                .filter(|r| r.len() <= 21)
                .and_then(|r| std::str::from_utf8(r).ok())
            else {
                continue;
            };
            let (start, count) = range.split_once(',').unwrap_or((range, "1"));
            if let (Ok(start), Ok(count)) = (start.parse::<u32>(), count.parse::<u32>()) {
                ranges.push(format!("{file}:+{start},{count}"));
                if ranges.len() == 16 {
                    break;
                }
            }
        }
    }
    ranges.join(" ")
}

pub(super) async fn review_snapshot(path: &str) -> (WorkspaceFingerprint, String) {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut index = String::new();
        let fp = scan_with_document(&path, None, None, Some(&mut index));
        (fp, index)
    })
    .await
    .unwrap_or_else(|_| {
        (
            unavailable(None, FingerprintIssue::Unreadable),
            String::new(),
        )
    })
}

#[test]
fn review_index_is_bounded_and_ignores_patch_content() {
    let patch = "diff --git a/private b/private\n@@ -1 +9 @@ secret\n+@@ -1 +22 @@\n@@ -1 +3,0 @@\n@@ -1 +injection @@\n";
    assert_eq!(review_index(patch.as_bytes()), "1:+9,1 1:+3,0");
    assert_eq!(
        review_index(patch.repeat(20).as_bytes())
            .split_whitespace()
            .count(),
        16
    );
}

// Only for checking a newly published proposal. Never use for queue or delivery evidence.
pub(crate) fn proposal_baseline(worktree_path: &str, document: &Path) -> WorkspaceFingerprint {
    scan_with_document(worktree_path, None, Some(document), None)
}

#[allow(clippy::too_many_lines)]
fn scan_with_document(
    worktree_path: &str,
    mut receipts: Option<&mut FileHashes>,
    omit: Option<&Path>,
    review: Option<&mut String>,
) -> WorkspaceFingerprint {
    let root = Path::new(worktree_path);
    // In a committed checkout a single rev-parse provides both answers.
    // Keep the separate probe on failure to distinguish unborn and non-Git roots.
    let head_commit = std::process::Command::new("git")
        .args(["rev-parse", "--is-inside-work-tree", "--short", "HEAD"])
        .current_dir(root)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|out| {
            let value = std::str::from_utf8(&out.stdout).ok()?;
            let mut fields = value.lines();
            if fields.next() != Some("true") {
                return None;
            }
            let id = fields.next()?;
            (!id.is_empty() && id.bytes().all(|c| c.is_ascii_hexdigit()) && fields.next().is_none())
                .then(|| id.to_owned())
        });
    if head_commit.is_none()
        && !std::process::Command::new("git")
            .args(["rev-parse", "--is-inside-work-tree"])
            .current_dir(root)
            .output()
            .is_ok_and(|o| o.status.success() && o.stdout.starts_with(b"true"))
    {
        if root
            .ancestors()
            .any(|p| p.join(".git").symlink_metadata().is_ok())
        {
            return unavailable(None, FingerprintIssue::Git);
        }
        return non_git_workspace(root, omit).unwrap_or_else(|issue| unavailable(None, issue));
    }

    // Read-only, no optional index writes. Always reap the diff process even
    // on an invalid status record. Never reuse a snapshot as authorization.
    let diff = head_commit.as_ref().map(|_| {
        std::process::Command::new("git")
            .args([
                "--no-optional-locks",
                "diff",
                "HEAD",
                "--no-ext-diff",
                "--no-textconv",
            ])
            .current_dir(root)
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .spawn()
    });

    let status_output = std::process::Command::new("git")
        .args([
            "--no-optional-locks",
            "-c",
            "core.quotePath=false",
            "status",
            "--porcelain=v1",
            "-z",
            "--no-renames",
            "-uall",
        ])
        .current_dir(root)
        .output();
    let diff_output = diff.map(|child| child.and_then(std::process::Child::wait_with_output));
    let Ok(status_res) = status_output else {
        return unavailable(head_commit, FingerprintIssue::Git);
    };
    if !status_res.status.success() {
        return unavailable(head_commit, FingerprintIssue::Git);
    }
    let Ok(status_out) = std::str::from_utf8(&status_res.stdout) else {
        return unavailable(head_commit, FingerprintIssue::Git);
    };

    // Exclude only the exact untracked file, never staged or tracked changes.
    let filtered;
    let status_out = if let Some(path) = omit {
        filtered = status_out
            .split_inclusive('\0')
            .filter(|entry| {
                entry
                    .strip_prefix("?? ")
                    .and_then(|name| name.strip_suffix('\0'))
                    .is_none_or(|name| root.join(name) != path)
            })
            .collect::<String>();
        filtered.as_str()
    } else {
        status_out
    };
    let diff_out = if let Some(diff_output) = diff_output {
        match diff_output {
            Ok(out) if out.status.success() => out.stdout,
            _ => {
                return unavailable(head_commit, FingerprintIssue::Git);
            }
        }
    } else {
        // Unborn repository (no commits yet): combine staged and unstaged diffs.
        let cached = std::process::Command::new("git")
            .args(["diff", "--cached", "--no-ext-diff", "--no-textconv"])
            .current_dir(root)
            .output();
        let unstaged = std::process::Command::new("git")
            .args(["diff", "--no-ext-diff", "--no-textconv"])
            .current_dir(root)
            .output();
        match (cached, unstaged) {
            (Ok(c), Ok(u)) if c.status.success() && u.status.success() => {
                let mut combined = c.stdout;
                combined.extend_from_slice(b"\n--UNSTAGED--\n");
                combined.extend_from_slice(&u.stdout);
                combined
            }
            _ => {
                return unavailable(head_commit, FingerprintIssue::Git);
            }
        }
    };

    let mut hasher = Sha256::new();
    hasher.update(head_commit.as_deref().unwrap_or("no-head").as_bytes());
    hasher.update(b"\n--STATUS--\n");
    // Keep ordinary pre-upgrade status fingerprints stable. Parse the original
    // NUL-delimited records below without trimming or unquoting any filenames.
    hasher.update(status_out.replace('\0', "\n").as_bytes());
    hasher.update(b"\n--DIFF--\n");
    hasher.update(&diff_out);
    if let Some(index) = review {
        *index = review_index(&diff_out);
    }

    let mut dirty_files = Vec::new();
    let mut remaining = MAX_UNTRACKED_BYTES;
    let mut tracked_budget = MAX_UNTRACKED_BYTES;
    let mut count = 0;
    let mut issue = None;
    for record in status_out.split_terminator('\0') {
        let Some(rel) = record.get(3..).filter(|name| !name.is_empty()) else {
            issue.get_or_insert(FingerprintIssue::Unreadable);
            continue;
        };
        dirty_files.push(rel.to_owned());
        if issue.is_none() && record.starts_with("?? ") {
            count += 1;
            issue = if count > MAX_UNTRACKED_HASH_FILES {
                Some(FingerprintIssue::FileCount)
            } else {
                let files = receipts
                    .as_deref_mut()
                    .filter(|files| files.len() < MAX_REVIEW_FILES);
                hash_worktree_file(root, rel, &mut hasher, &mut remaining, files).err()
            };
        } else if issue.is_none()
            && matches!(record.get(..2), Some(" M" | "M " | "MM" | "A " | "AM"))
            && let Some(files) = receipts
                .as_deref_mut()
                .filter(|files| files.len() < MAX_REVIEW_FILES)
        {
            // Git's diff already covers tracked paths. Optional file receipts must
            // never change the checkout hash or consume the untracked-file budget.
            let _ = hash_worktree_file(
                root,
                rel,
                &mut Sha256::new(),
                &mut tracked_budget,
                Some(files),
            );
        }
    }
    if issue.is_some() {
        return WorkspaceFingerprint {
            head_commit,
            fingerprint: "unavailable".into(),
            dirty_files,
            issue,
        };
    }

    let digest = hex::encode(hasher.finalize());
    WorkspaceFingerprint {
        head_commit,
        fingerprint: digest[..16].to_string(),
        issue: None,
        dirty_files,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proposal_baseline_excludes_only_the_new_document() {
        for git in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            if git {
                git2::Repository::init(dir.path()).unwrap();
            }
            let root = dir.path().to_str().unwrap();
            let draft = dir.path().join("plan.md");
            let file = dir.path().join("work.txt");
            std::fs::write(&file, "existing user work").unwrap();
            let original = compute_workspace_fingerprint_sync(root).fingerprint;
            assert_ne!(original, "unavailable");
            std::fs::write(&draft, "reviewed").unwrap();
            assert_eq!(original, proposal_baseline(root, &draft).fingerprint);
            assert_ne!(
                original,
                compute_workspace_fingerprint_sync(root).fingerprint
            );
            std::fs::write(file, "different work").unwrap();
            assert_ne!(original, proposal_baseline(root, &draft).fingerprint);
        }
    }

    #[test]
    #[ignore = "explicit local Git timing benchmark"]
    fn benchmark_workspace_scan() {
        let dir = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(dir.path()).unwrap();
        let tree = repo
            .find_tree(repo.index().unwrap().write_tree().unwrap())
            .unwrap();
        let author = git2::Signature::now("Benchmark", "bench@example.invalid").unwrap();
        repo.commit(Some("HEAD"), &author, &author, "baseline", &tree, &[])
            .unwrap();
        let root = dir.path().to_str().unwrap();
        for count in [0, 1000] {
            for i in 0..count {
                std::fs::write(dir.path().join(format!("item-{i}")), [0u8; 8192]).unwrap();
            }
            let expected = compute_workspace_fingerprint_sync(root);
            assert!(expected.issue.is_none() && expected.head_commit.is_some());
            assert_eq!(expected.dirty_files.len(), count);
            let mut samples = Vec::new();
            for _ in 0..20 {
                let start = std::time::Instant::now();
                let actual = compute_workspace_fingerprint_sync(root);
                samples.push(start.elapsed());
                assert_eq!(actual.fingerprint, expected.fingerprint);
            }
            samples.sort_unstable();
            println!(
                "scan count={count} bytes_per_file=8192 p50={:?} p95={:?}",
                samples[9], samples[18]
            );
        }
    }

    #[test]
    fn paired_hashes_are_bounded_and_leave_the_checkout_fingerprint_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let _repo = git2::Repository::init(dir.path()).unwrap();
        let path = dir.path().to_str().unwrap();
        for i in 0..=MAX_REVIEW_FILES {
            std::fs::write(dir.path().join(format!("file-{i}")), b"hello").unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink("file-0", dir.path().join("a-link")).unwrap();
        let mut files = FileHashes::new();
        let fp = scan(path, Some(&mut files));
        assert!(fp.issue.is_none());
        assert_eq!(
            fp.fingerprint,
            compute_workspace_fingerprint_sync(path).fingerprint
        );
        assert_eq!(files.len(), MAX_REVIEW_FILES);
        assert!(!files.contains_key(&hex::encode(Sha256::digest(b"a-link"))));
        assert_eq!(
            files[&hex::encode(Sha256::digest(b"file-0"))],
            hex::encode(Sha256::digest(b"hello"))
        );
    }

    #[test]
    fn a_corrected_tracked_file_has_distinct_receipts_without_changing_the_scan() {
        let dir = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(dir.path()).unwrap();
        let path = dir.path().to_str().unwrap();
        let file = dir.path().join("keys.py");
        std::fs::write(&file, "stub").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("keys.py")).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let author = git2::Signature::now("QA", "test@example.invalid").unwrap();
        repo.commit(Some("HEAD"), &author, &author, "base", &tree, &[])
            .unwrap();
        for candidate in ["lower", "casefold"] {
            std::fs::write(&file, candidate).unwrap();
            let mut files = FileHashes::new();
            let observed = scan(path, Some(&mut files));
            assert_eq!(
                observed.fingerprint,
                compute_workspace_fingerprint_sync(path).fingerprint
            );
            assert_eq!(
                files[&hex::encode(Sha256::digest(b"keys.py"))],
                hex::encode(Sha256::digest(candidate.as_bytes()))
            );
        }
    }

    #[test]
    fn deep_non_git_changes_and_missing_paths_are_not_silent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a/b/c/d/e/f");
        std::fs::create_dir_all(&path).unwrap();
        let file = path.join("sample");
        std::fs::write(&file, "one").unwrap();
        let before = non_git_workspace(dir.path(), None).unwrap();
        std::fs::write(&file, "two").unwrap();
        assert_ne!(
            before.fingerprint,
            non_git_workspace(dir.path(), None).unwrap().fingerprint
        );
        assert_eq!(
            non_git_workspace(&path.join("absent"), None).unwrap_err(),
            FingerprintIssue::Unreadable
        );
    }
}
