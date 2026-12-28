use super::{Deserialize, Path, PathBuf, Serialize, Value, json};
use crate::code_view::files::{
    compare_file_names, open_nested_directory, open_regular_file_nofollow, read_document_media,
    relative_path,
};
use crate::text_file::{self, Document, MAX_TEXT, publish_new};
use base64::{Engine, engine::general_purpose::STANDARD};
use cap_fs_ext::MetadataExt;
use cap_std::fs::{Dir, OpenOptions};
use std::io;
use std::time::UNIX_EPOCH;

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
    preview_text(dir, path)
}

// Source previews do not expand the set of editable or indexed documents.
pub(super) fn preview_text(dir: &Dir, path: &str) -> Result<Document, String> {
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

fn ensure_parent_dirs(dir: &Dir, relative: &Path) -> Result<(Dir, String), String> {
    let mut current = dir.try_clone().map_err(|_| "access")?;
    let parent_rel = relative.parent().ok_or("invalid")?;
    for component in parent_rel.components() {
        let name = component.as_os_str();
        match current.symlink_metadata(name) {
            Ok(meta) if meta.is_dir() => {
                current = current.open_dir(name).map_err(|_| "access")?;
            }
            Ok(_) => return Err("invalid".into()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                current.create_dir(name).map_err(|_| "write")?;
                current = current.open_dir(name).map_err(|_| "access")?;
            }
            Err(_) => return Err("access".into()),
        }
    }
    let name = relative
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("invalid")?
        .to_owned();
    Ok((current, name))
}

pub(super) fn create_file(dir: &Dir, path: &str, text: &str) -> Result<(), String> {
    if !is_text(path) || text.contains('\0') {
        return Err("invalid".into());
    }
    let relative = valid(path)?;
    let (parent_dir, name) = ensure_parent_dirs(dir, &relative)?;
    text_file::save(&parent_dir, &name, text, None, MAX_TEXT)?;
    Ok(())
}

pub(super) fn mkdir(dir: &Dir, path: &str) -> Result<(), String> {
    let relative = valid(path)?;
    let (parent_dir, name) = ensure_parent_dirs(dir, &relative)?;
    parent_dir.create_dir(name).map_err(|e| {
        if e.kind() == io::ErrorKind::AlreadyExists {
            "exists".into()
        } else {
            "write".into()
        }
    })
}

const MAX_COPY_ENTRIES: usize = 10_000;
const MAX_COPY_BYTES: u64 = 128 * 1024 * 1024;
const MAX_COPY_DEPTH: usize = 64;

struct CopyBudget {
    entries: usize,
    bytes: u64,
}

fn copy_candidate_name(name: &str, is_dir: bool, attempt: usize) -> String {
    if attempt == 0 {
        return name.to_owned();
    }
    let (stem, ext) = if is_dir {
        (name, None)
    } else {
        match name.rfind('.') {
            Some(dot) if dot > 0 => (&name[..dot], Some(&name[dot..])),
            _ => (name, None),
        }
    };
    let suffix = if attempt == 1 {
        " copy".to_owned()
    } else {
        format!(" copy {attempt}")
    };
    match ext {
        Some(ext) => format!("{stem}{suffix}{ext}"),
        None => format!("{stem}{suffix}"),
    }
}

fn copy_recursive(
    src_dir: &Dir,
    src_name: &str,
    dst_dir: &Dir,
    dst_name: &str,
    depth: usize,
    budget: &mut CopyBudget,
) -> Result<(), String> {
    if depth > MAX_COPY_DEPTH || src_name.eq_ignore_ascii_case(".git") {
        return Err("invalid".into());
    }
    if budget.entries == 0 {
        return Err("large".into());
    }
    budget.entries -= 1;
    let meta = src_dir.symlink_metadata(src_name).map_err(|_| "missing")?;
    if meta.is_dir() {
        let child_src = src_dir.open_dir(src_name).map_err(|_| "access")?;
        if child_src.symlink_metadata(".git").is_ok() {
            return Err("invalid".into());
        }
        dst_dir.create_dir(dst_name).map_err(|e| {
            if e.kind() == io::ErrorKind::AlreadyExists {
                "exists".to_owned()
            } else {
                "write".to_owned()
            }
        })?;
        let child_dst = dst_dir.open_dir(dst_name).map_err(|_| "write")?;
        for entry in child_src.entries().map_err(|_| "access")? {
            let entry = entry.map_err(|_| "access")?;
            let Ok(child_name) = entry.file_name().into_string() else {
                continue;
            };
            if child_name.eq_ignore_ascii_case(".git") || child_name.starts_with(".nodal-doc-") {
                continue;
            }
            copy_recursive(
                &child_src,
                &child_name,
                &child_dst,
                &child_name,
                depth + 1,
                budget,
            )?;
        }
        Ok(())
    } else if meta.is_file() && meta.nlink() == 1 {
        let (reader, opened_meta) =
            open_regular_file_nofollow(src_dir, Path::new(src_name), budget.bytes)
                .map_err(|_| "access")?;
        if opened_meta.len() > budget.bytes {
            return Err("large".into());
        }
        let mut writer = dst_dir
            .open_with(dst_name, OpenOptions::new().write(true).create_new(true))
            .map_err(|e| {
                if e.kind() == io::ErrorKind::AlreadyExists {
                    "exists".to_owned()
                } else {
                    "write".to_owned()
                }
            })?;
        let mut limited = io::Read::take(reader, budget.bytes.saturating_add(1));
        let copied = io::copy(&mut limited, &mut writer).map_err(|_| "write")?;
        if copied > budget.bytes {
            let _ = dst_dir.remove_file(dst_name);
            return Err("large".into());
        }
        budget.bytes -= copied;
        Ok(())
    } else {
        Err("invalid".into())
    }
}

pub(super) fn copy_entry(
    dir: &Dir,
    source_path: &str,
    target_dir: &str,
    duplicate: bool,
) -> Result<String, String> {
    let (src_parent, src_name) = parent(dir, source_path)?;
    let meta = src_parent
        .symlink_metadata(&src_name)
        .map_err(|_| "missing")?;
    if !(meta.is_dir() || (meta.is_file() && meta.nlink() == 1)) {
        return Err("invalid".into());
    }
    if meta.is_dir()
        && (target_dir == source_path || target_dir.starts_with(&format!("{source_path}/")))
    {
        return Err("invalid".into());
    }
    let dest_rel = relative_path(target_dir, true).map_err(|_| "invalid")?;
    let dest_dir = open_nested_directory(dir, &dest_rel).map_err(|_| "missing")?;
    let same_dir = source_path.rsplit_once('/').map_or("", |p| p.0) == target_dir;
    let start_attempt = usize::from(duplicate || same_dir);
    for attempt in start_attempt..1000 {
        let candidate = copy_candidate_name(&src_name, meta.is_dir(), attempt);
        if dest_dir.symlink_metadata(&candidate).is_ok() {
            continue;
        }
        let mut budget = CopyBudget {
            entries: MAX_COPY_ENTRIES,
            bytes: MAX_COPY_BYTES,
        };
        match copy_recursive(
            &src_parent,
            &src_name,
            &dest_dir,
            &candidate,
            0,
            &mut budget,
        ) {
            Ok(()) => {
                return Ok(if target_dir.is_empty() {
                    candidate
                } else {
                    format!("{target_dir}/{candidate}")
                });
            }
            Err(err) if err == "exists" => {}
            Err(err) => {
                if meta.is_dir() {
                    let _ = dest_dir.remove_dir_all(&candidate);
                } else {
                    let _ = dest_dir.remove_file(&candidate);
                }
                return Err(err);
            }
        }
    }
    Err("exists".into())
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SortOrder {
    #[default]
    Name,
    Modified,
    Type,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) struct ListOptions {
    pub show_hidden: bool,
    pub compact_folders: bool,
    pub sort_order: SortOrder,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Entry {
    pub path: String,
    pub folder: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compact_segments: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub depth: Option<usize>,
    #[serde(skip)]
    pub modified_ms: u64,
}
pub(super) const MAX_ENTRIES: usize = 200_000;
pub(super) const MAX_PATH_BYTES: usize = 64 * 1024 * 1024;

fn file_ext(leaf: &str) -> &str {
    leaf.rfind('.')
        .filter(|&i| i > 0)
        .map_or("", |i| &leaf[i + 1..])
}

pub(super) fn compare_entries(a: &Entry, b: &Entry, sort_order: SortOrder) -> std::cmp::Ordering {
    let a_leaf = a.path.rsplit_once('/').map_or(a.path.as_str(), |(_, n)| n);
    let b_leaf = b.path.rsplit_once('/').map_or(b.path.as_str(), |(_, n)| n);
    b.folder.cmp(&a.folder).then_with(|| match sort_order {
        SortOrder::Name => compare_file_names(a_leaf, b_leaf),
        SortOrder::Modified => b
            .modified_ms
            .cmp(&a.modified_ms)
            .then_with(|| compare_file_names(a_leaf, b_leaf)),
        SortOrder::Type => {
            if a.folder {
                compare_file_names(a_leaf, b_leaf)
            } else {
                compare_file_names(file_ext(a_leaf), file_ext(b_leaf))
                    .then_with(|| compare_file_names(a_leaf, b_leaf))
            }
        }
    })
}

pub(super) fn list_cancellable(
    dir: &Dir,
    path: &str,
    cancelled: &impl Fn() -> bool,
) -> Result<Vec<Entry>, String> {
    list_with_options(
        dir,
        path,
        ListOptions {
            show_hidden: true,
            compact_folders: false,
            sort_order: SortOrder::Name,
        },
        cancelled,
    )
}
pub(super) fn list_with_options(
    dir: &Dir,
    path: &str,
    options: ListOptions,
    cancelled: &impl Fn() -> bool,
) -> Result<Vec<Entry>, String> {
    let mut bytes = 0;
    let relative = relative_path(path, true).map_err(|_| "invalid")?;
    let folder = open_nested_directory(dir, &relative).map_err(|_| "missing")?;
    let need_mtime = options.sort_order == SortOrder::Modified;
    let mut entries = vec![];
    for entry in folder.entries().map_err(|_| "missing")? {
        if cancelled() {
            return Err("cancel".into());
        }
        let entry = entry.map_err(|_| "missing")?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.starts_with(".nodal-doc-") || (!options.show_hidden && name.starts_with('.')) {
            continue;
        }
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
            let modified_ms = if need_mtime {
                entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.into_std().duration_since(UNIX_EPOCH).ok())
                    .and_then(|d| u64::try_from(d.as_millis()).ok())
                    .unwrap_or(0)
            } else {
                0
            };
            bytes += child.len();
            entries.push(Entry {
                path: child,
                folder: kind.is_dir(),
                compact_segments: None,
                depth: None,
                modified_ms,
            });
        }
        if entries.len() > MAX_ENTRIES || bytes > MAX_PATH_BYTES {
            return Err("large".into());
        }
    }
    entries.sort_unstable_by(|a, b| compare_entries(a, b, options.sort_order));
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
    fn source_previews_are_read_only_and_folder_scoped() {
        let temp = tempfile::tempdir().unwrap();
        let dir = open(temp.path());
        dir.write("config.json", "{}").unwrap();
        let doc = preview_text(&dir, "config.json").unwrap();
        assert_eq!(doc.text, "{}");
        assert!(read(&dir, "config.json").is_err());
        assert!(save(&dir, "config.json", "oops", Some(&doc.version)).is_err());
        assert!(preview_text(&dir, "../config.json").is_err());
        dir.write("binary", [0, 1]).unwrap();
        assert_eq!(preview_text(&dir, "binary").err().unwrap(), "encoding");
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

    #[test]
    fn nested_create_and_safe_copy_with_conflict_suffixes() {
        let temp = tempfile::tempdir().unwrap();
        let dir = open(temp.path());
        create_file(&dir, "guides/2026/spec.md", "hello").unwrap();
        assert_eq!(read(&dir, "guides/2026/spec.md").unwrap().text, "hello");
        assert!(create_file(&dir, "guides/2026/spec.md", "dup").is_err());
        mkdir(&dir, "archive/q1/notes").unwrap();

        let dup1 = copy_entry(&dir, "guides/2026/spec.md", "guides/2026", true).unwrap();
        assert_eq!(dup1, "guides/2026/spec copy.md");
        let dup2 = copy_entry(&dir, "guides/2026/spec.md", "guides/2026", true).unwrap();
        assert_eq!(dup2, "guides/2026/spec copy 2.md");

        let copied_dir = copy_entry(&dir, "guides", "archive/q1", false).unwrap();
        assert_eq!(copied_dir, "archive/q1/guides");
        assert_eq!(
            read(&dir, "archive/q1/guides/2026/spec.md").unwrap().text,
            "hello"
        );
        // Copying a directory into itself is rejected.
        assert!(copy_entry(&dir, "guides", "guides/2026", false).is_err());
    }
}
