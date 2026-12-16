use super::{Path, PathBuf, Serialize, Value, json};
use crate::code_view::files::{
    compare_file_names, open_nested_directory, open_regular_file_nofollow, read_document_media,
    relative_path,
};
use crate::text_file::{self, Document, MAX_TEXT, publish_new};
use base64::{Engine, engine::general_purpose::STANDARD};
use cap_fs_ext::MetadataExt;
use cap_std::fs::Dir;

pub(super) fn is_text(path: &str) -> bool {
    matches!(
        path.rsplit_once('.')
            .map(|(_, ext)| ext)
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "md" | "markdown" | "txt"
    )
}
pub(super) fn valid(path: &str) -> Result<PathBuf, String> {
    relative_path(path, false).map_err(|_| "invalid".into())
}

fn parent(dir: &Dir, path: &str) -> Result<(Dir, String), String> {
    let relative = valid(path)?;
    let parent =
        open_nested_directory(dir, relative.parent().ok_or("invalid")?).map_err(|_| "missing")?;
    let name = relative
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("invalid")?
        .to_owned();
    Ok((parent, name))
}

pub(super) fn search_text(dir: &Dir, path: &str) -> Result<String, String> {
    search_document(dir, path).map(|v| v.0)
}
pub(super) fn search_metadata(dir: &Dir, path: &str) -> Result<cap_std::fs::Metadata, String> {
    if !path.contains('/') {
        return dir
            .symlink_metadata(valid(path)?)
            .map_err(|_| "missing".into());
    }
    let (folder, name) = parent(dir, path)?;
    folder.symlink_metadata(name).map_err(|_| "missing".into())
}
pub(super) fn search_document(
    dir: &Dir,
    path: &str,
) -> Result<(String, cap_std::fs::Metadata), String> {
    let (bytes, meta) = if path.contains('/') {
        let (folder, name) = parent(dir, path)?;
        text_file::read_bytes(&folder, &name, MAX_TEXT)?
    } else {
        valid(path)?;
        text_file::read_bytes(dir, path, MAX_TEXT)?
    };
    Ok((String::from_utf8(bytes).map_err(|_| "encoding")?, meta))
}
pub(super) fn read(dir: &Dir, path: &str) -> Result<Document, String> {
    if !is_text(path) {
        return Err("invalid".into());
    }
    let (folder, name) = parent(dir, path)?;
    text_file::load(&folder, &name, MAX_TEXT)
}

pub(super) fn media(dir: &Dir, path: &str) -> Result<Value, String> {
    valid(path)?;
    let media = read_document_media(dir, path).map_err(|error| {
        if error == "codeReviewMediaTooLarge" {
            error
        } else {
            "media".into()
        }
    })?;
    Ok(
        json!({"kind":media.kind,"mime":media.mime,"size":media.size,"dataBase64":STANDARD.encode(media.bytes)}),
    )
}

pub(super) fn save(
    dir: &Dir,
    path: &str,
    text: &str,
    expected: Option<&str>,
) -> Result<Document, String> {
    if !is_text(path) || text.contains('\0') {
        return Err("invalid".into());
    }
    let (folder, name) = parent(dir, path)?;
    text_file::save(&folder, &name, text, expected, MAX_TEXT)
}

pub(super) fn mkdir(dir: &Dir, path: &str) -> Result<(), String> {
    let (parent, name) = parent(dir, path)?;
    parent.create_dir(name).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            "exists".into()
        } else {
            "write".into()
        }
    })
}
pub(super) fn change(
    dir: &Dir,
    root: &Path,
    path: &str,
    target: Option<&str>,
) -> Result<(), String> {
    let (source, name) = parent(dir, path)?;
    let meta = source.symlink_metadata(&name).map_err(|_| "missing")?;
    if !(meta.is_dir() || (meta.is_file() && meta.nlink() == 1)) {
        return Err("invalid".into());
    }
    if meta.is_dir() {
        let selected = open_nested_directory(dir, &valid(path)?).map_err(|_| "invalid")?;
        // A folder with its own repository carries history and possibly worktrees.
        if selected.symlink_metadata(".git").is_ok() {
            return Err("invalid".into());
        }
    }
    if let Some(next) = target {
        if next.starts_with(&format!("{path}/")) {
            return Err("invalid".into());
        }
        let (dest, new_name) = parent(dir, next)?;
        publish_new(&source, &name, &dest, &new_name)
    } else {
        // Trash requires a native path. Recheck its canonical location and identity first.
        let full = root.join(valid(path)?);
        if full.canonicalize().map_err(|_| "missing")? != full {
            return Err("invalid".into());
        }
        let now = if meta.is_dir() {
            open_nested_directory(dir, &valid(path)?).and_then(|d| d.dir_metadata())
        } else {
            open_regular_file_nofollow(&source, Path::new(&name), u64::MAX).map(|(_, meta)| meta)
        }
        .map_err(|_| "trash")?;
        if (meta.dev(), meta.ino()) != (now.dev(), now.ino()) {
            return Err("conflict".into());
        }
        trash::delete(full).map_err(|_| "trash".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Entry {
    pub path: String,
    pub folder: bool,
}
pub(super) const MAX_ENTRIES: usize = 200_000;
pub(super) const MAX_PATH_BYTES: usize = 64 * 1024 * 1024;
pub(super) fn list(dir: &Dir, path: &str) -> Result<Vec<Entry>, String> {
    list_cancellable(dir, path, &|| false)
}
pub(super) fn list_cancellable(
    dir: &Dir,
    path: &str,
    cancelled: &impl Fn() -> bool,
) -> Result<Vec<Entry>, String> {
    let mut bytes = 0;
    let relative = relative_path(path, true).map_err(|_| "invalid")?;
    let folder = open_nested_directory(dir, &relative).map_err(|_| "missing")?;
    let mut entries = vec![];
    for entry in folder.entries().map_err(|_| "missing")? {
        if cancelled() {
            return Err("cancel".into());
        }
        let entry = entry.map_err(|_| "missing")?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let child = if path.is_empty() {
            name
        } else {
            format!("{path}/{name}")
        };
        if valid(&child).is_err() {
            continue;
        }
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() || kind.is_file() {
            bytes += child.len();
            entries.push(Entry {
                path: child,
                folder: kind.is_dir(),
            });
        }
        if entries.len() > MAX_ENTRIES || bytes > MAX_PATH_BYTES {
            return Err("large".into());
        }
    }
    // Preserve folder-first, VS Code-style natural case-insensitive order.
    entries.sort_unstable_by(|a, b| {
        let a_leaf = a.path.rsplit_once('/').map_or(a.path.as_str(), |(_, n)| n);
        let b_leaf = b.path.rsplit_once('/').map_or(b.path.as_str(), |(_, n)| n);
        b.folder
            .cmp(&a.folder)
            .then_with(|| compare_file_names(a_leaf, b_leaf))
    });
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn open(root: &Path) -> Dir {
        Dir::open_ambient_dir(root, cap_std::ambient_authority()).unwrap()
    }
    #[test]
    fn document_video_uses_the_shared_media_limit_and_excludes_active_formats() {
        let temp = tempfile::tempdir().unwrap();
        let dir = open(temp.path());
        std::fs::write(temp.path().join("demo.mp4"), b"sample").unwrap();
        assert_eq!(media(&dir, "demo.mp4").unwrap()["kind"], "video");
        let large = std::fs::File::create(temp.path().join("large.mov")).unwrap();
        large.set_len(50 * 1024 * 1024 + 1).unwrap();
        assert!(media(&dir, "large.mov").is_err());
        std::fs::write(temp.path().join("active.svg"), b"<svg/>").unwrap();
        assert!(media(&dir, "active.svg").is_err());
    }
    #[test]
    fn refuses_text_and_media_hard_linked_from_another_folder() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("docs");
        std::fs::create_dir(&root).unwrap();
        let dir = open(&root);
        let source = temp.path().join("private");
        std::fs::write(&source, "unselected").unwrap();
        for name in ["linked.md", "linked.png", "linked.mp4"] {
            std::fs::hard_link(&source, root.join(name)).unwrap();
        }
        assert!(read(&dir, "linked.md").is_err());
        assert!(search_text(&dir, "linked.md").is_err());
        assert!(media(&dir, "linked.png").is_err());
        assert!(media(&dir, "linked.mp4").is_err());
        assert!(change(&dir, &root, "linked.md", Some("other.md")).is_err());
    }
    #[test]
    fn preserves_prior_version_when_a_writer_changes_the_file_during_publish() {
        let temp = tempfile::tempdir().unwrap();
        let dir = open(temp.path());
        let initial = save(&dir, "entry.md", "before", None).unwrap();
        dir.write("entry.md", "external").unwrap();
        let candidate = save(&dir, "candidate.md", "mine", None).unwrap();
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            assert_eq!(
                text_file::replace_existing(
                    &dir,
                    "candidate.md",
                    "entry.md",
                    &initial.version,
                    &candidate.version
                ),
                Err("conflict".into())
            );
            assert_eq!(read(&dir, "entry.md").unwrap().text, "external");
        }
        assert_ne!(initial.version, candidate.version);
    }

    #[test]
    fn roundtrip_and_conflict() {
        let temp = tempfile::tempdir().unwrap();
        let dir = open(temp.path());
        dir.write("中文.md", "\u{feff}---\r\nx: y\r\n---\r\n")
            .unwrap();
        let first = read(&dir, "中文.md").unwrap();
        let saved = save(
            &dir,
            "中文.md",
            &(first.text + "你好\n"),
            Some(&first.version),
        )
        .unwrap();
        assert_eq!(
            dir.read_to_string("中文.md").unwrap(),
            "\u{feff}---\r\nx: y\r\n---\r\n你好\r\n"
        );
        assert_eq!(saved.version, read(&dir, "中文.md").unwrap().version);
        dir.write("中文.md", "external").unwrap();
        assert!(
            matches!(save(&dir,"中文.md","stale",Some(&saved.version)),Err(e) if e=="conflict")
        );
        assert!(save(&dir, "中文.md", "overwrite", None).is_err());
        assert_eq!(dir.read_to_string("中文.md").unwrap(), "external");
        assert_eq!(dir.entries().unwrap().count(), 1);
    }
    #[test]
    fn rooted_moves_and_invalid_inputs() {
        let temp = tempfile::tempdir().unwrap();
        let dir = open(temp.path());
        mkdir(&dir, "Folder").unwrap();
        save(&dir, "a.md", "A", None).unwrap();
        save(&dir, "b.md", "B", None).unwrap();
        assert!(change(&dir, temp.path(), "a.md", Some("b.md")).is_err());
        change(&dir, temp.path(), "a.md", Some("Folder/a.md")).unwrap();
        assert_eq!(read(&dir, "Folder/a.md").unwrap().text, "A");
        for path in [
            "../bad.md",
            ".git/x.md",
            "/a.md",
            "a.exe",
            "a\\b.md",
            "Folder/../b.md",
        ] {
            assert!(save(&dir, path, "x", None).is_err());
        }
        dir.write("binary.txt", [0, 1, 2]).unwrap();
        assert!(read(&dir, "binary.txt").is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(temp.path(), temp.path().join("link")).unwrap();
            assert!(save(&dir, "link/o.md", "bad", None).is_err());
            assert!(read(&dir, "link/b.md").is_err());
            assert!(change(&dir, temp.path(), "link", None).is_err());
        }
    }
}
