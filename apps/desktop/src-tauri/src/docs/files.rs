use super::{Deserialize, Path, PathBuf, Serialize, Value, json};
use crate::code_view::files::{
    compare_file_names, open_nested_directory, open_regular_file_nofollow, read_document_media,
    review_relative_path,
};
use crate::text_file::{self, Document, MAX_TEXT, publish_new};
use base64::{Engine, engine::general_purpose::STANDARD};
use cap_fs_ext::{DirExt, MetadataExt};
use cap_std::fs::{Dir, DirBuilder, OpenOptions};
use std::io;
use std::time::UNIX_EPOCH;

pub(super) mod images;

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
pub(super) fn internal_name(name: &str) -> bool {
    const PREFIX: &str = ".nodal-doc-";
    name.get(..PREFIX.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(PREFIX))
}

// Hidden names are a tree preference. Internal staging paths remain off limits
// for every operation, including access via a restored tab or a nested folder.
pub(super) fn valid(path: &str) -> Result<PathBuf, String> {
    let relative = review_relative_path(path, false).map_err(|_| "invalid")?;
    if path.split('/').any(internal_name) {
        return Err("invalid".into());
    }
    Ok(relative)
}

pub(super) fn valid_directory(path: &str) -> Result<PathBuf, String> {
    if path.is_empty() {
        Ok(PathBuf::new())
    } else {
        valid(path)
    }
}

pub(super) fn terminal_directory(dir: &Dir, root: &Path, path: &str) -> Result<PathBuf, String> {
    let relative = valid_directory(path)?;
    open_nested_directory(dir, &relative).map_err(|_| "missing")?;
    let full = root.join(relative);
    let canonical = full.canonicalize().map_err(|_| "missing")?;
    if canonical != full {
        return Err("invalid".into());
    }
    Ok(canonical)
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
                current = current.open_dir_nofollow(name).map_err(|_| "access")?;
            }
            Ok(_) => return Err("invalid".into()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                current.create_dir(name).map_err(|_| "write")?;
                current = current.open_dir_nofollow(name).map_err(|_| "access")?;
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

// Bounded by the copy budget. Even if another writer discovers the random
// stage, rollback must leave unrecognized files and replacement paths alone.
struct StagedItem {
    name: String,
    identity: (u64, u64),
    directory: bool,
    children: Vec<Self>,
}

impl StagedItem {
    fn new(name: &str, meta: &cap_std::fs::Metadata) -> Self {
        Self {
            name: name.to_owned(),
            identity: (meta.dev(), meta.ino()),
            directory: meta.is_dir(),
            children: Vec::new(),
        }
    }

    fn remove_owned(self, parent: &Dir) {
        if self.directory {
            let Ok(dir) = parent.open_dir_nofollow(&self.name) else {
                return;
            };
            if dir
                .dir_metadata()
                .is_ok_and(|meta| (meta.dev(), meta.ino()) == self.identity)
            {
                for child in self.children {
                    child.remove_owned(&dir);
                }
                // Only remove an empty directory, never sweep up new entries.
                let _ = dir.remove_open_dir();
            }
        } else if open_regular_file_nofollow(parent, Path::new(&self.name), u64::MAX)
            .is_ok_and(|(_, meta)| (meta.dev(), meta.ino()) == self.identity)
        {
            let _ = parent.remove_file(self.name);
        }
    }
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
    created: &mut Vec<StagedItem>,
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
        let child_src = src_dir.open_dir_nofollow(src_name).map_err(|_| "access")?;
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
        let child_dst = dst_dir.open_dir_nofollow(dst_name).map_err(|_| "write")?;
        let index = created.len();
        created.push(StagedItem::new(
            dst_name,
            &child_dst.dir_metadata().map_err(|_| "write")?,
        ));
        for entry in child_src.entries().map_err(|_| "access")? {
            let entry = entry.map_err(|_| "access")?;
            let Ok(child_name) = entry.file_name().into_string() else {
                continue;
            };
            if child_name.eq_ignore_ascii_case(".git") || internal_name(&child_name) {
                continue;
            }
            copy_recursive(
                &child_src,
                &child_name,
                &child_dst,
                &child_name,
                depth + 1,
                budget,
                &mut created[index].children,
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
        created.push(StagedItem::new(
            dst_name,
            &writer.metadata().map_err(|_| "write")?,
        ));
        let mut limited = io::Read::take(reader, budget.bytes.saturating_add(1));
        let copied = io::copy(&mut limited, &mut writer).map_err(|_| "write")?;
        if copied > budget.bytes {
            return Err("large".into());
        }
        budget.bytes -= copied;
        Ok(())
    } else {
        Err("invalid".into())
    }
}

// Copy into a private sibling so neither a partially populated directory nor
// rollback is ever visible at the public destination name.
fn with_copy_stage(
    parent: &Dir,
    work: impl FnOnce(&Dir, &str, &mut Vec<StagedItem>) -> Result<String, String>,
) -> Result<String, String> {
    let name = format!(".nodal-doc-copy-{}", uuid::Uuid::new_v4());
    let builder = DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use cap_std::fs::DirBuilderExt;
        let mut builder = builder;
        builder.mode(0o700);
        builder
    };
    parent
        .create_dir_with(&name, &builder)
        .map_err(|_| "write")?;
    let stage = parent.open_dir_nofollow(&name).map_err(|_| "write")?;
    let mut owned = StagedItem::new(&name, &stage.dir_metadata().map_err(|_| "write")?);
    let result = work(&stage, &name, &mut owned.children);
    drop(stage);
    if result.is_ok() {
        owned.children.clear();
    }
    owned.remove_owned(parent);
    result
}

#[cfg(windows)]
fn publish_copy_windows(
    stage: &Dir,
    destination: &Path,
    name: &str,
    candidate: &str,
) -> Result<(), String> {
    // The Windows implementation of std::fs::rename replaces an existing
    // destination. TempPath uses MoveFileExW with replacement disabled.
    let path = destination.join(name);
    let expected = stage.dir_metadata().map_err(|_| "access")?;
    let current = Dir::open_ambient_dir(&path, cap_std::ambient_authority())
        .and_then(|dir| dir.dir_metadata())
        .map_err(|_| "access")?;
    if (expected.dev(), expected.ino()) != (current.dev(), current.ino()) {
        return Err("conflict".into());
    }
    let mut temp = tempfile::TempPath::try_from_path(path.join("item")).map_err(|_| "write")?;
    temp.disable_cleanup(true);
    temp.persist_noclobber(destination.join(candidate))
        .map_err(|err| {
            if err.error.kind() == io::ErrorKind::AlreadyExists {
                "exists".to_owned()
            } else {
                "write".to_owned()
            }
        })
}

fn publish_item(
    stage: &Dir,
    stage_name: &str,
    destination: &Dir,
    path: &Path,
    candidate: &str,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let _ = destination;
        publish_copy_windows(stage, path, stage_name, candidate)
    }
    #[cfg(not(windows))]
    {
        let _ = (path, stage_name);
        publish_new(stage, "item", destination, candidate)
    }
}

pub(super) fn copy_entry(
    dir: &Dir,
    root: &Path,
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
    let dest_rel = valid_directory(target_dir)?;
    let dest_dir = open_nested_directory(dir, &dest_rel).map_err(|_| "missing")?;
    let same_dir = source_path.rsplit_once('/').map_or("", |p| p.0) == target_dir;
    let start_attempt = usize::from(duplicate || same_dir);
    with_copy_stage(&dest_dir, |stage, name, created| {
        let mut budget = CopyBudget {
            entries: MAX_COPY_ENTRIES,
            bytes: MAX_COPY_BYTES,
        };
        copy_recursive(
            &src_parent,
            &src_name,
            stage,
            "item",
            0,
            &mut budget,
            created,
        )?;
        let destination = root.join(&dest_rel);
        for attempt in start_attempt..1000 {
            let candidate = copy_candidate_name(&src_name, meta.is_dir(), attempt);
            if dest_dir.symlink_metadata(&candidate).is_ok() {
                continue;
            }
            match publish_item(stage, name, &dest_dir, &destination, &candidate) {
                Ok(()) => {
                    return Ok(if target_dir.is_empty() {
                        candidate
                    } else {
                        format!("{target_dir}/{candidate}")
                    });
                }
                Err(err) if err == "exists" => {}
                Err(err) => return Err(err),
            }
        }
        Err("exists".into())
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
    // The background search index never opts into hidden documents.
    list_with_options(dir, path, ListOptions::default(), cancelled)
}
pub(super) fn list_with_options(
    dir: &Dir,
    path: &str,
    options: ListOptions,
    cancelled: &impl Fn() -> bool,
) -> Result<Vec<Entry>, String> {
    let mut bytes = 0;
    let relative = valid_directory(path)?;
    if !options.show_hidden && path.split('/').any(|part| part.starts_with('.')) {
        return Ok(vec![]);
    }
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
        if !options.show_hidden && name.starts_with('.') {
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
    fn terminal_uses_only_existing_directories_in_the_docs_root() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let dir = open(&root);
        mkdir(&dir, "Folder").unwrap();
        save(&dir, "one.md", "one", None).unwrap();
        assert_eq!(terminal_directory(&dir, &root, "").unwrap(), root);
        assert_eq!(
            terminal_directory(&dir, &root, "Folder").unwrap(),
            root.join("Folder")
        );
        for path in [
            "one.md",
            "..",
            "Missing",
            "Folder/..",
            ".nodal-doc-stage",
            "/",
        ] {
            assert!(terminal_directory(&dir, &root, path).is_err());
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("Folder"), root.join("alias")).unwrap();
            assert!(terminal_directory(&dir, &root, "alias").is_err());
        }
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

        let dup1 = copy_entry(
            &dir,
            temp.path(),
            "guides/2026/spec.md",
            "guides/2026",
            true,
        )
        .unwrap();
        assert_eq!(dup1, "guides/2026/spec copy.md");
        let dup2 = copy_entry(
            &dir,
            temp.path(),
            "guides/2026/spec.md",
            "guides/2026",
            true,
        )
        .unwrap();
        assert_eq!(dup2, "guides/2026/spec copy 2.md");

        let copied_dir = copy_entry(&dir, temp.path(), "guides", "archive/q1", false).unwrap();
        assert_eq!(copied_dir, "archive/q1/guides");
        assert_eq!(
            read(&dir, "archive/q1/guides/2026/spec.md").unwrap().text,
            "hello"
        );
        // Copying a directory into itself is rejected.
        assert!(copy_entry(&dir, temp.path(), "guides", "guides/2026", false).is_err());
    }

    #[test]
    fn copy_never_replaces_an_existing_directory_or_file() {
        let temp = tempfile::tempdir().unwrap();
        let dir = open(temp.path());
        dir.create_dir_all("notes").unwrap();
        dir.write("notes/a.md", "source").unwrap();
        dir.create_dir_all("dest/notes").unwrap();
        dir.write("dest/notes/other.md", "unrelated").unwrap();
        dir.write("dest/a.md", "original").unwrap();
        assert_eq!(
            copy_entry(&dir, temp.path(), "notes", "dest", false).unwrap(),
            "dest/notes copy"
        );
        assert_eq!(
            copy_entry(&dir, temp.path(), "notes/a.md", "dest", false).unwrap(),
            "dest/a copy.md"
        );
        assert_eq!(
            dir.read_to_string("dest/notes/other.md").unwrap(),
            "unrelated"
        );
        assert_eq!(dir.read_to_string("dest/a.md").unwrap(), "original");
        assert_eq!(
            dir.read_to_string("dest/notes copy/a.md").unwrap(),
            "source"
        );
        assert_eq!(dir.read_to_string("dest/a copy.md").unwrap(), "source");
        assert_eq!(dir.read_dir("dest").unwrap().count(), 4);
    }

    #[cfg(unix)]
    #[test]
    fn failed_copy_cleans_only_private_stage_and_preserves_concurrent_destination() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let temp = tempfile::tempdir().unwrap();
        let dir = open(temp.path());
        dir.create_dir("notes").unwrap();
        dir.write("notes/a.md", "source").unwrap();
        symlink("a.md", temp.path().join("notes/link")).unwrap();
        let result = with_copy_stage(&dir, |stage, name, created| {
            let mode = std::fs::metadata(temp.path().join(name))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o077, 0);
            assert!(!dir.exists("notes copy"));
            // Synchronize a second writer after stage creation, before the copy fails.
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    dir.create_dir("notes copy").unwrap();
                    dir.write("notes copy/other-writer.md", "independent")
                        .unwrap();
                });
            });
            let mut budget = CopyBudget {
                entries: MAX_COPY_ENTRIES,
                bytes: MAX_COPY_BYTES,
            };
            copy_recursive(&dir, "notes", stage, "item", 0, &mut budget, created)?;
            unreachable!("a symlink is not a supported copy source")
        });
        assert_eq!(result, Err("invalid".into()));
        assert_eq!(
            dir.read_to_string("notes copy/other-writer.md").unwrap(),
            "independent"
        );
        assert_eq!(dir.read_to_string("notes/a.md").unwrap(), "source");
        assert_eq!(dir.entries().unwrap().count(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn failed_copy_preserves_replacement_at_the_stage_name() {
        let temp = tempfile::tempdir().unwrap();
        let dir = open(temp.path());
        let mut original_name = String::new();
        let result = with_copy_stage(&dir, |stage, name, _| {
            original_name = name.to_owned();
            stage.write("item", "staged").unwrap();
            dir.rename(name, &dir, "moved").unwrap();
            dir.create_dir(name).unwrap();
            dir.write(format!("{name}/other.md"), "independent")
                .unwrap();
            Err("write".into())
        });
        assert_eq!(result, Err("write".into()));
        assert_eq!(
            dir.read_to_string(format!("{original_name}/other.md"))
                .unwrap(),
            "independent"
        );
        assert_eq!(dir.read_to_string("moved/item").unwrap(), "staged");
    }

    #[test]
    fn rollback_preserves_unrelated_files_inside_the_stage() {
        let temp = tempfile::tempdir().unwrap();
        let dir = open(temp.path());
        dir.create_dir("notes").unwrap();
        dir.write("notes/a.md", "source").unwrap();
        dir.write("notes/b.md", "source").unwrap();
        let mut name = String::new();
        let result = with_copy_stage(&dir, |stage, stage_name, created| {
            name = stage_name.to_owned();
            let mut budget = CopyBudget {
                entries: MAX_COPY_ENTRIES,
                bytes: MAX_COPY_BYTES,
            };
            copy_recursive(&dir, "notes", stage, "item", 0, &mut budget, created)?;
            stage.rename("item/b.md", stage, "item/moved.md").unwrap();
            stage.write("item/b.md", "replacement").unwrap();
            stage.write("item/other.md", "independent").unwrap();
            Err("write".into())
        });
        assert_eq!(result, Err("write".into()));
        let item = dir.open_dir(format!("{name}/item")).unwrap();
        assert!(!item.exists("a.md"));
        assert_eq!(item.read_to_string("b.md").unwrap(), "replacement");
        assert_eq!(item.read_to_string("other.md").unwrap(), "independent");
        assert_eq!(dir.read_to_string("notes/a.md").unwrap(), "source");
    }
}
