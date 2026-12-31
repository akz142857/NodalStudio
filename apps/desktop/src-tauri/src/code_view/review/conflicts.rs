//! Resolve one ordinary text conflict in the currently authorized checkout.
//! The working file and the index are separate writes. Keep Git's lock until
//! publication or rollback and never roll back over a subsequent editor save.
use std::path::Path;

use cap_std::fs::Dir;
use git2::{AttrCheckFlags, Index, Repository};
use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;

use super::{
    GitHead, Project, ReviewState, STALE, UNAVAILABLE, open_git, open_nested_directory,
    review_index::{self, UNSUPPORTED},
    review_index_revision, review_relative_path,
};
use crate::{code_view::edit, text_file};

const LIMIT: u64 = 256 * 1024;
const RECOVERY: &str = "codeConflictRecovery";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Conflict {
    base: String,
    ours: String,
    theirs: String,
    working: String,
    version: String,
    index_revision: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Resolution {
    text: String,
    version: String,
    index_revision: String,
}

struct WorkingFile {
    folder: Dir,
    raw: String,
    version: String,
    permissions: cap_std::fs::Permissions,
}

fn working_file(root: &Dir, path: &Path) -> Result<WorkingFile, String> {
    let folder =
        open_nested_directory(root, path.parent().ok_or(UNSUPPORTED)?).map_err(|_| UNSUPPORTED)?;
    let name = filename(path)?;
    let (bytes, meta) = text_file::read_bytes(&folder, name, LIMIT).map_err(|_| UNSUPPORTED)?;
    let raw = String::from_utf8(bytes).map_err(|_| UNSUPPORTED)?;
    let version = edit::version(&meta, &raw).ok_or(UNSUPPORTED)?;
    Ok(WorkingFile {
        folder,
        raw,
        version,
        permissions: meta.permissions(),
    })
}

fn filename(path: &Path) -> Result<&str, String> {
    path.file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| UNSUPPORTED.into())
}

fn stages(repo: &Repository, index: &Index, path: &Path) -> Result<([String; 3], u32), String> {
    review_index::require_supported_filters(repo, path)?;
    if !matches!(
        repo.get_attr_bytes(
            path,
            "conflict-marker-size",
            AttrCheckFlags::FILE_THEN_INDEX
        )
        .map_err(|_| UNSUPPORTED)?,
        None | Some(b"7")
    ) {
        return Err(UNSUPPORTED.into());
    }
    let read = |stage| {
        let entry = index.get_path(path, stage).ok_or(UNSUPPORTED)?;
        if entry.path != path.as_os_str().as_encoded_bytes()
            || !matches!(entry.mode, 0o100_644 | 0o100_755)
            || repo
                .odb()
                .and_then(|odb| odb.read_header(entry.id))
                .map_err(|_| UNSUPPORTED)?
                .0 as u64
                > LIMIT
        {
            return Err(UNSUPPORTED);
        }
        let blob = repo.find_blob(entry.id).map_err(|_| UNSUPPORTED)?;
        let text = std::str::from_utf8(blob.content()).map_err(|_| UNSUPPORTED)?;
        if blob.is_binary() || text.contains('\0') {
            return Err(UNSUPPORTED);
        }
        Ok((text_file::normalize(text), entry.mode))
    };
    let (base, base_mode) = read(1)?;
    let (ours, our_mode) = read(2)?;
    let (theirs, their_mode) = read(3)?;
    if our_mode != their_mode || our_mode != base_mode || index.get_path(path, 0).is_some() {
        return Err(UNSUPPORTED.into());
    }
    Ok(([base, ours, theirs], our_mode))
}

fn inspect(project: &Project, relative: &str) -> Result<Conflict, String> {
    let path = review_relative_path(relative, false).map_err(|_| UNSUPPORTED)?;
    let directory = project.directory()?;
    let repo = open_git(&directory, &project.root)?;
    let head = GitHead::load(&repo).map_err(|_| STALE)?;
    let index = repo.index().map_err(|_| STALE)?;
    let index_revision = review_index_revision(&review_index::revision(&index), &head);
    let ([base, ours, theirs], mode) = stages(&repo, &index, &path)?;
    let file = working_file(&directory.dir, &path)?;
    if review_index::worktree_mode(&repo, &directory, &path, Some(mode))? != mode {
        return Err(UNSUPPORTED.into());
    }
    if project.git_revision()? != index_revision {
        return Err(STALE.into());
    }
    Ok(Conflict {
        base,
        ours,
        theirs,
        working: text_file::normalize(&file.raw),
        version: file.version,
        index_revision,
    })
}

fn contains_markers(text: &str) -> bool {
    text.lines().any(|line| {
        let trimmed = line.trim_start_matches([' ', '\t', '\u{feff}']);
        trimmed.trim_end_matches([' ', '\t']) == "======="
            || ["<<<<<<<", "|||||||", ">>>>>>>"].into_iter().any(|prefix| {
                trimmed
                    .strip_prefix(prefix)
                    .is_some_and(|label| label.is_empty() || label.starts_with([' ', '\t']))
            })
    })
}

// Validate against the complete remaining index. A file/directory collision
// must not remove a different conflict or a previously staged entry.
fn replace_stages(index: &mut Index, path: &Path, id: git2::Oid, mode: u32) -> Result<(), String> {
    let others = |index: &Index| {
        index
            .iter()
            .filter(|entry| entry.path != path.as_os_str().as_encoded_bytes())
            .map(|entry| {
                (
                    entry.path,
                    entry.id,
                    entry.mode,
                    entry.flags,
                    entry.flags_extended,
                )
            })
            .collect::<Vec<_>>()
    };
    let preserved = others(index);
    index.conflict_remove(path).map_err(|_| STALE)?;
    review_index::set_entry(index, path, Some((id, mode)))?;
    if preserved != others(index) {
        return Err(UNSUPPORTED.into());
    }
    index.write().map_err(|_| UNAVAILABLE.into())
}

impl WorkingFile {
    fn publish(
        &self,
        name: &str,
        text: &str,
        commit: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<(), String> {
        // A recovery copy is required even if the original contains manual
        // edits not reconstructable from Git's three index stages.
        let backup = format!(".nodal-doc-{}", Uuid::new_v4());
        let original = text_file::save(&self.folder, &backup, &self.raw, None, LIMIT)
            .map_err(|_| UNAVAILABLE)?;
        let discard_backup = || {
            if text_file::load(&self.folder, &backup, LIMIT)
                .is_ok_and(|doc| doc.version == original.version)
            {
                let _ = self.folder.remove_file(&backup);
            }
        };
        let written = match text_file::save(&self.folder, name, text, Some(&self.version), LIMIT) {
            Ok(doc) => doc,
            Err(reason) if reason == "displaced" => return Err(RECOVERY.into()),
            Err(reason) => {
                discard_backup();
                return Err(if reason == "conflict" {
                    STALE
                } else {
                    UNAVAILABLE
                }
                .into());
            }
        };
        match commit(&written.version) {
            Ok(()) => {
                discard_backup();
                Ok(())
            }
            Err(error) => {
                let current = working_file(&self.folder, Path::new(name)).map_err(|_| RECOVERY)?;
                if current.version != written.version || current.permissions != self.permissions {
                    return Err(RECOVERY.into());
                }
                let (file, meta) = crate::code_view::files::open_regular_file_nofollow(
                    &self.folder,
                    Path::new(&backup),
                    LIMIT,
                )
                .map_err(|_| RECOVERY)?;
                let bytes = text_file::read_open_bytes(
                    file.try_clone().map_err(|_| RECOVERY)?,
                    &meta,
                    LIMIT,
                )
                .map_err(|_| RECOVERY)?;
                if bytes != self.raw.as_bytes()
                    || text_file::version(&meta, &self.raw) != original.version
                {
                    return Err(RECOVERY.into());
                }
                // Windows exposes only the read-only bit here. A new backup is
                // already writable and its read handle cannot change attributes.
                if meta.permissions() != self.permissions {
                    file.set_permissions(self.permissions.clone())
                        .map_err(|_| RECOVERY)?;
                }
                drop(file);
                text_file::replace_existing(
                    &self.folder,
                    &backup,
                    name,
                    &written.version,
                    &original.version,
                )
                .map_err(|_| RECOVERY)?;
                Err(error)
            }
        }
    }
}

fn resolve(
    project: &Project,
    relative: &str,
    input: &Resolution,
    after_save: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if input.text.len() as u64 > LIMIT || input.text.contains(['\r', '\0']) {
        return Err(UNSUPPORTED.into());
    }
    if contains_markers(&input.text) {
        return Err("codeConflictMarkers".into());
    }
    let path = review_relative_path(relative, false).map_err(|_| UNSUPPORTED)?;
    let name = filename(&path)?;
    let directory = project.directory()?;
    let repo = open_git(&directory, &project.root)?;
    let mut copy = review_index::locked_copy(&repo, &directory)?;
    let mut index = Index::open_ext(&copy.path(), repo.object_format()).map_err(|_| UNSUPPORTED)?;
    let head = GitHead::load(&repo).map_err(|_| STALE)?;
    if review_index_revision(&review_index::revision(&index), &head) != input.index_revision {
        return Err(STALE.into());
    }
    let (_, mode) = stages(&repo, &index, &path)?;
    let file = working_file(&directory.dir, &path)?;
    if file.version != input.version
        || review_index::worktree_mode(&repo, &directory, &path, Some(mode))? != mode
    {
        return Err(STALE.into());
    }
    let verify = |expected: &str| {
        if project.git_revision()? != input.index_revision {
            return Err(STALE.into());
        }
        let disk = working_file(&project.directory()?.dir, &path)?;
        if disk.version != expected || disk.permissions != file.permissions {
            return Err(STALE.into());
        }
        Ok(disk)
    };
    verify(&input.version)?;
    file.publish(name, &input.text, |version| {
        after_save()?;
        let disk = verify(version)?;
        let id = review_index::blob_for_stage(&repo, &path, &disk.raw)?;
        replace_stages(&mut index, &path, id, mode)?;
        copy.publish(|| verify(version).map(|_| ()))
    })
}

#[tauri::command]
pub(crate) async fn read_code_review_conflict(
    state: State<'_, ReviewState>,
    project_id: Uuid,
    path: String,
) -> Result<Conflict, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || inspect(&project, &path))
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub(crate) async fn resolve_code_review_conflict(
    state: State<'_, ReviewState>,
    project_id: Uuid,
    path: String,
    input: Resolution,
) -> Result<(), String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || resolve(&project, &path, &input, || Ok(())))
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, process::Command};

    fn git(root: &Path, args: &[&str]) -> bool {
        Command::new("git")
            .args(args)
            .current_dir(root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", root.join("empty-global"))
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .output()
            .unwrap()
            .status
            .success()
    }

    const SOURCE: &str = "src/a.txt";

    fn fixture() -> (tempfile::TempDir, Project, Resolution) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        fs::create_dir(root.join("src")).unwrap();
        assert!(git(root, &["init", "-b", "main"]));
        assert!(git(root, &["config", "user.name", "Fixture"]));
        assert!(git(
            root,
            &["config", "user.email", "fixture@example.invalid"]
        ));
        assert!(git(root, &["config", "core.autocrlf", "false"]));
        let commit = |value: &str| {
            let text = format!("{value}\n1\n2\n3\n4\n5\n6\n7\n8\n{value}\n");
            fs::write(root.join(SOURCE), text).unwrap();
            fs::write(root.join("other"), value).unwrap();
            assert!(git(root, &["add", "."]));
            assert!(git(root, &["commit", "-m", value]));
        };
        commit("base");
        assert!(git(root, &["switch", "-c", "topic"]));
        commit("theirs");
        assert!(git(root, &["switch", "main"]));
        commit("ours");
        assert!(!git(root, &["merge", "topic"]));
        fs::write(root.join("staged"), "keep me").unwrap();
        assert!(git(root, &["add", "staged"]));
        let project = Project::open(root.to_path_buf()).unwrap();
        let file = inspect(&project, SOURCE).unwrap();
        assert!(file.base.starts_with("base\n"));
        assert!(file.ours.starts_with("ours\n"));
        assert!(file.theirs.starts_with("theirs\n"));
        assert_eq!(file.working.matches("<<<<<<<").count(), 2);
        let input = Resolution {
            text: "chosen\n".into(),
            version: file.version,
            index_revision: file.index_revision,
        };
        (temp, project, input)
    }

    #[test]
    fn resolves_only_the_confirmed_file_and_leaves_the_merge_open() {
        let (temp, project, input) = fixture();
        assert!(!contains_markers(
            "A heading\n===========\n<<<<<<<literal\n"
        ));
        let root = temp.path();
        let original = fs::read(root.join(SOURCE)).unwrap();
        let old_index = fs::read(root.join(".git/index")).unwrap();
        assert!(inspect(&project, "../src/a.txt").is_err());
        for marker in ["<<<<<<< ours", "||||||| base", "=======", ">>>>>>> theirs"] {
            let bad = Resolution {
                text: format!("line\n{marker}\n"),
                version: input.version.clone(),
                index_revision: input.index_revision.clone(),
            };
            assert_eq!(
                resolve(&project, SOURCE, &bad, || Ok(())).unwrap_err(),
                "codeConflictMarkers"
            );
        }
        fs::write(root.join(".git/index.lock"), "").unwrap();
        assert_eq!(
            resolve(&project, SOURCE, &input, || Ok(())).unwrap_err(),
            "codeReviewIndexLocked"
        );
        fs::remove_file(root.join(".git/index.lock")).unwrap();
        assert_eq!(fs::read(root.join(SOURCE)).unwrap(), original);
        assert_eq!(fs::read(root.join(".git/index")).unwrap(), old_index);
        resolve(&project, SOURCE, &input, || Ok(())).unwrap();
        assert_eq!(fs::read_to_string(root.join(SOURCE)).unwrap(), input.text);
        let repo = Repository::open(root).unwrap();
        let index = repo.index().unwrap();
        for (path, expected) in [(SOURCE, "chosen\n"), ("staged", "keep me")] {
            let entry = index.get_path(Path::new(path), 0).unwrap();
            assert_eq!(
                repo.find_blob(entry.id).unwrap().content(),
                expected.as_bytes()
            );
        }
        assert!(index.conflict_get(Path::new(SOURCE)).is_err());
        assert!(index.conflict_get(Path::new("other")).is_ok());
        assert!(root.join(".git/MERGE_HEAD").exists());
        assert!(git(root, &["diff", "--exit-code", "--", SOURCE]));
        assert!(resolve(&project, SOURCE, &input, || Ok(())).is_err());
    }

    #[test]
    fn rejects_a_stale_head_index_or_editor_copy() {
        let (temp, project, input) = fixture();
        let root = temp.path();
        fs::write(root.join(SOURCE), "manual edits").unwrap();
        assert_eq!(
            resolve(&project, SOURCE, &input, || Ok(())).unwrap_err(),
            STALE
        );
        let current = inspect(&project, SOURCE).unwrap();
        let input = Resolution {
            version: current.version,
            ..input
        };
        fs::write(root.join("staged"), "other staged change").unwrap();
        assert!(git(root, &["add", "staged"]));
        assert_eq!(
            resolve(&project, SOURCE, &input, || Ok(())).unwrap_err(),
            STALE
        );
        let input = Resolution {
            index_revision: project.git_revision().unwrap(),
            ..input
        };
        assert!(git(root, &["symbolic-ref", "HEAD", "refs/heads/topic"]));
        assert_eq!(
            resolve(&project, SOURCE, &input, || Ok(())).unwrap_err(),
            STALE
        );
        assert_eq!(
            fs::read_to_string(root.join(SOURCE)).unwrap(),
            "manual edits"
        );
    }

    #[test]
    fn restores_the_original_on_index_failure_but_keeps_a_parallel_edit_and_backup() {
        let (temp, project, input) = fixture();
        let root = temp.path();
        let original = fs::read(root.join(SOURCE)).unwrap();
        let permissions = fs::metadata(root.join(SOURCE)).unwrap().permissions();
        let old_index = fs::read(root.join(".git/index")).unwrap();
        assert!(
            resolve(&project, SOURCE, &input, || {
                assert_eq!(fs::read_to_string(root.join(SOURCE)).unwrap(), input.text);
                // Simulate failed index publication after the worktree write.
                fs::remove_file(root.join(".git/index.lock")).unwrap();
                Ok(())
            })
            .is_err()
        );
        assert_eq!(fs::read(root.join(SOURCE)).unwrap(), original);
        assert_eq!(
            fs::metadata(root.join(SOURCE)).unwrap().permissions(),
            permissions
        );
        assert_eq!(fs::read(root.join(".git/index")).unwrap(), old_index);
        let input = Resolution {
            version: inspect(&project, SOURCE).unwrap().version,
            ..input
        };
        assert_eq!(
            resolve(&project, SOURCE, &input, || {
                fs::write(root.join(SOURCE), "newer work").unwrap();
                Ok(())
            })
            .unwrap_err(),
            RECOVERY
        );
        assert_eq!(fs::read_to_string(root.join(SOURCE)).unwrap(), "newer work");
        let backup = fs::read_dir(root.join("src"))
            .unwrap()
            .flatten()
            .find(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".nodal-doc-")
            })
            .unwrap();
        assert_eq!(fs::read(backup.path()).unwrap(), original);
        assert_eq!(fs::read(root.join(".git/index")).unwrap(), old_index);
    }

    #[cfg(unix)]
    #[test]
    fn rollback_keeps_a_concurrent_permission_change() {
        use std::os::unix::fs::PermissionsExt;
        let (temp, project, input) = fixture();
        let path = temp.path().join(SOURCE);
        let original = fs::read(&path).unwrap();
        let changed_mode = fs::metadata(&path).unwrap().permissions().mode() ^ 0o100;
        let result = resolve(&project, SOURCE, &input, || {
            fs::set_permissions(&path, fs::Permissions::from_mode(changed_mode)).unwrap();
            Err(STALE.into())
        });
        assert_eq!(result.unwrap_err(), RECOVERY);
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode(),
            changed_mode
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), input.text);
        assert!(
            fs::read_dir(path.parent().unwrap())
                .unwrap()
                .flatten()
                .any(|entry| entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".nodal-doc-")
                    && fs::read(entry.path()).unwrap() == original)
        );
    }

    #[test]
    fn rejects_non_text_filters_large_files_and_links() {
        let (temp, project, _) = fixture();
        let root = temp.path();
        let path = root.join(SOURCE);
        fs::write(root.join(".gitattributes"), "*.txt filter=custom\n").unwrap();
        assert!(inspect(&project, SOURCE).is_err());
        fs::remove_file(root.join(".gitattributes")).unwrap();
        fs::write(&path, b"bad\0data").unwrap();
        assert!(inspect(&project, SOURCE).is_err());
        fs::write(&path, vec![b'A'; 262_145]).unwrap();
        assert!(inspect(&project, SOURCE).is_err());
        #[cfg(unix)]
        {
            fs::remove_file(&path).unwrap();
            std::os::unix::fs::symlink(root.join("staged"), path).unwrap();
            assert!(inspect(&project, SOURCE).is_err());
        }
    }
}
