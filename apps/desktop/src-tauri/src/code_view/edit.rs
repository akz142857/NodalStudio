//! Versioned working-tree edits and exclusive creation through a native save picker.
use super::{
    files::{MAX_FILE_BYTES, open_nested_directory, review_relative_path},
    review::{ReviewState, UNAVAILABLE},
};
use crate::text_file;
use cap_fs_ext::MetadataExt;
use cap_std::fs::Dir;
use tauri::State;
use uuid::Uuid;

// A save panel grants access to the selected file only. Do not create a
// temporary sibling or accept a path from the WebView.
fn create_copy(path: &std::path::Path, text: &str) -> Result<(), String> {
    use std::io::Write;
    if !path.is_absolute()
        || path
            .components()
            .any(|item| item.as_os_str().eq_ignore_ascii_case(".git"))
        || text.contains('\0')
    {
        return Err("invalid".into());
    }
    if text.len() as u64 > text_file::MAX_TEXT {
        return Err("large".into());
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|err| match err.kind() {
        std::io::ErrorKind::AlreadyExists => "exists",
        _ => "write",
    })?;
    // On an I/O failure keep the draft. Never delete by path after a failed
    // write, as a concurrent application may already have replaced the file.
    file.write_all(text.as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|_| "write".to_owned())
}

#[tauri::command]
pub(crate) async fn save_code_copy(
    app: tauri::AppHandle,
    name: String,
    text: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    if name.is_empty() || name.contains(['/', '\\', '\0', ':']) || name == "." || name == ".." {
        return Err("invalid".into());
    }
    tokio::task::spawn_blocking(move || {
        let Some(file) = app
            .dialog()
            .file()
            .set_title("Save as a new file / 另存为新文件")
            .set_file_name(name)
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = file.into_path().map_err(|_| "invalid")?;
        create_copy(&path, &text)?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

fn target(root: &Dir, path: &str) -> Result<(Dir, String), String> {
    let relative = review_relative_path(path, false).map_err(|_| "invalid")?;
    let name = relative
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("invalid")?;
    let folder =
        open_nested_directory(root, relative.parent().ok_or("invalid")?).map_err(|_| "access")?;
    Ok((folder, name.to_owned()))
}

// Issue a save token only for a writable, unlinked source file. Compute it
// over the exact bytes and metadata read from the same open handle.
pub(super) fn version(meta: &cap_std::fs::Metadata, text: &str) -> Option<String> {
    if meta.nlink() != 1 || meta.permissions().readonly() || text.starts_with("%PDF-") {
        return None;
    }
    if text.contains('\r')
        && text.as_bytes().iter().enumerate().any(|(i, &ch)| {
            (ch == b'\r' && text.as_bytes().get(i + 1) != Some(&b'\n'))
                || (ch == b'\n' && (i == 0 || text.as_bytes()[i - 1] != b'\r'))
        })
    {
        return None;
    }
    Some(text_file::version(meta, text))
}

fn save(root: &Dir, path: &str, text: &str, version: &str) -> Result<String, String> {
    let (folder, name) = target(root, path)?;
    if text.contains('\r') {
        return Err("endings".into());
    }
    text_file::save(&folder, &name, text, Some(version), MAX_FILE_BYTES).map(|doc| doc.version)
}

#[tauri::command]
pub(crate) async fn save_code_edit(
    state: State<'_, ReviewState>,
    project_id: Uuid,
    path: String,
    text: String,
    version: String,
) -> Result<String, String> {
    let project = state.project(project_id)?;
    tokio::task::spawn_blocking(move || save(&project.directory()?.dir, &path, &text, &version))
        .await
        .map_err(|_| UNAVAILABLE)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::fs;

    #[test]
    fn creates_only_a_new_selected_copy() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("copy.ts");
        create_copy(&path, "new\n").unwrap();
        assert_eq!(create_copy(&path, "other").unwrap_err(), "exists");
        assert_eq!(std::fs::read_to_string(path).unwrap(), "new\n");
        assert!(create_copy(&root.path().join(".git/config"), "x").is_err());
        assert!(create_copy(&root.path().join("binary"), "x\0").is_err());
    }

    fn read(dir: &Dir, path: &str) -> Result<String, String> {
        let (folder, name) = target(dir, path)?;
        let (bytes, meta) = text_file::read_bytes(&folder, &name, MAX_FILE_BYTES)?;
        version(&meta, std::str::from_utf8(&bytes).map_err(|_| "encoding")?)
            .ok_or_else(|| "readonly".into())
    }

    #[test]
    fn saves_versioned_worktree_text_without_touching_the_index() {
        let temp = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(temp.path()).unwrap();
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
        dir.create_dir("src").unwrap();
        let path = "src/main.ts";
        dir.write(path, "\u{feff}one\r\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(temp.path().join(path), fs::Permissions::from_mode(0o750)).unwrap();
        }
        let mut index = repo.index().unwrap();
        index.add_path(path.as_ref()).unwrap();
        index.write().unwrap();
        let before = dir.read(".git/index").unwrap();
        let doc = read(&dir, path).unwrap();

        let version = save(&dir, path, "二\n", &doc).unwrap();
        assert_eq!(dir.read_to_string(path).unwrap(), "\u{feff}二\r\n");
        assert_eq!(dir.read(".git/index").unwrap(), before);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(temp.path().join(path))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o750
            );
        }
        assert_eq!(save(&dir, path, "bad", &doc).unwrap_err(), "conflict");
        let next = save(&dir, path, "", &version).unwrap();
        dir.write(path, "external").unwrap();
        assert_eq!(save(&dir, path, "stale", &next).unwrap_err(), "conflict");
        assert_eq!(dir.read_to_string(path).unwrap(), "external");
        dir.remove_file(path).unwrap();
        assert!(save(&dir, path, "stale", &next).is_err());
        assert!(!dir.exists(path));
    }

    #[test]
    fn refuses_unsafe_files_paths_and_oversize_saves() {
        let temp = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
        dir.write(".gitignore", "dist/\n").unwrap();
        let doc = read(&dir, ".gitignore").unwrap();
        for path in [
            "../file",
            "/file",
            ".git/config",
            "nested/.GiT/hooks/test",
            "a/../file",
        ] {
            assert!(target(&dir, path).is_err());
        }
        for text in [
            "bad\0",
            "bad\r",
            &"x".repeat(usize::try_from(MAX_FILE_BYTES).unwrap() + 1),
        ] {
            assert!(save(&dir, ".gitignore", text, &doc).is_err());
        }
        for bytes in [&b"x\0"[..], &[255], b"a\r\nb\n"] {
            dir.write("bad", bytes).unwrap();
            assert!(read(&dir, "bad").is_err());
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(".gitignore", temp.path().join("alias")).unwrap();
            std::os::unix::fs::symlink(".", temp.path().join("linked")).unwrap();
            for path in ["alias", "linked/.gitignore"] {
                assert!(read(&dir, path).is_err());
                assert!(save(&dir, path, "bad", &doc).is_err());
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = temp.path().join(".gitignore");
            fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();
            assert!(read(&dir, ".gitignore").is_err());
            assert!(save(&dir, ".gitignore", "bad", &doc).is_err());
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        }
        dir.hard_link(".gitignore", &dir, "other").unwrap();
        assert!(read(&dir, "other").is_err());
        assert!(save(&dir, ".gitignore", "bad", &doc).is_err());
        assert_eq!(dir.read_to_string(".gitignore").unwrap(), "dist/\n");
    }
}
