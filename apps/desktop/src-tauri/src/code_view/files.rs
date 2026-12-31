use std::{
    io::{self, ErrorKind, Read, Write},
    path::{Component, Path, PathBuf},
};

use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, Metadata, OpenOptions};
use glob::{MatchOptions, Pattern};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub(super) const MAX_FILE_BYTES: u64 = 512 * 1024;
pub(super) const MAX_DIRECTORY_DEPTH: usize = 24;
const MAX_ENTRIES: usize = 8_000;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Hash, Serialize)]
pub(crate) struct RootIdentity(u64, u64);

impl RootIdentity {
    pub(super) fn inode(&self) -> u64 {
        self.1
    }

    pub(super) fn has_same_inode(&self, other: &Self) -> bool {
        self.1 == other.1
    }
}

fn root_identity(metadata: &Metadata) -> RootIdentity {
    use cap_fs_ext::MetadataExt;
    RootIdentity(metadata.dev(), metadata.ino())
}

pub(crate) struct Repository {
    pub(crate) dir: Dir,
    _access: crate::file_access::Access,
}

#[derive(Clone, Default, PartialEq, Eq, Serialize)]
pub(crate) struct GitVersion {
    pub(super) branch: Option<String>,
    pub(super) commit: Option<String>,
}

fn denied() -> io::Error {
    io::Error::new(ErrorKind::PermissionDenied, "Repository access denied")
}

#[cfg(unix)]
fn open_directory_nofollow(path: &Path) -> io::Result<Dir> {
    let fd = rustix::fs::open(
        path,
        rustix::fs::OFlags::RDONLY
            | rustix::fs::OFlags::DIRECTORY
            | rustix::fs::OFlags::NOFOLLOW
            | rustix::fs::OFlags::CLOEXEC,
        rustix::fs::Mode::empty(),
    )
    .map_err(io::Error::from)?;
    Ok(Dir::from_std_file(std::fs::File::from(fd)))
}

#[cfg(windows)]
fn open_directory_nofollow(path: &Path) -> io::Result<Dir> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(denied());
    }
    Ok(Dir::from_std_file(file))
}

impl Repository {
    pub(super) fn open(
        path: &Path,
        expected: Option<&RootIdentity>,
    ) -> Result<(Self, RootIdentity), String> {
        let (repository, identity) = Self::open_directory(path, expected)?;
        let git_marker = repository
            .dir
            .symlink_metadata(".git")
            .map_err(|_| "Choose the root of a Git working tree.")?;
        if !git_marker.is_file() && !git_marker.is_dir() {
            return Err("Choose the root of a Git working tree.".into());
        }
        Ok((repository, identity))
    }

    pub(crate) fn open_directory(
        path: &Path,
        expected: Option<&RootIdentity>,
    ) -> Result<(Self, RootIdentity), String> {
        let access = crate::file_access::access(path)?;
        let dir = open_directory_nofollow(path)
            .map_err(|_| "Open the repository folder again to restore access.")?;
        let identity = dir
            .dir_metadata()
            .map(|meta| root_identity(&meta))
            .map_err(|_| "Unable to identify the repository folder.")?;
        if expected.is_some_and(|expected| expected != &identity) {
            return Err("The repository folder changed. Choose it again.".into());
        }
        Ok((
            Self {
                dir,
                _access: access,
            },
            identity,
        ))
    }

    pub(super) fn volume_uuid(&self) -> Option<Uuid> {
        #[cfg(target_os = "macos")]
        {
            use std::os::fd::AsFd;
            macos_fs::volume_uuid(self.dir.as_fd()).map(Uuid::from_bytes)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = self;
            None
        }
    }

    pub(super) fn git_version(&self) -> GitVersion {
        let Ok(git) = self.dir.open_dir_nofollow(".git") else {
            return GitVersion::default();
        };
        let Ok(head) = read_file(&git, Path::new("HEAD"), 4096) else {
            return GitVersion::default();
        };
        if let Some(reference) = head.trim().strip_prefix("ref: refs/heads/") {
            let name = format!("refs/heads/{reference}");
            let commit = relative_path(&name, false)
                .ok()
                .and_then(|path| read_nested(&git, &path, 4096).ok())
                .and_then(|content| commit_value(content.trim()))
                .or_else(|| {
                    read_file(&git, Path::new("packed-refs"), MAX_FILE_BYTES)
                        .ok()?
                        .lines()
                        .filter_map(|line| line.split_once(' '))
                        .find(|(_, current)| *current == name)
                        .and_then(|(commit, _)| commit_value(commit))
                });
            GitVersion {
                branch: Some(reference.into()),
                commit,
            }
        } else {
            GitVersion {
                branch: None,
                commit: commit_value(head.trim()),
            }
        }
    }

    pub(super) fn read(&self, relative: &str, roots: &[String]) -> io::Result<String> {
        let path = sql_path(relative, roots)?;
        let (parent, filename) = self.open_allowed_parent(&path)?;
        read_file(&parent, Path::new(&filename), MAX_FILE_BYTES)
    }

    pub(super) fn write(&self, relative: &str, roots: &[String], contents: &str) -> io::Result<()> {
        if contents.len() as u64 > MAX_FILE_BYTES {
            return Err(io::Error::other("SQL file too large"));
        }
        let path = sql_path(relative, roots)?;
        let (parent, filename) = self.open_allowed_parent(&path)?;
        let temporary = format!(".nodal-code-{}", Uuid::new_v4());
        let mut file =
            parent.open_with(&temporary, OpenOptions::new().write(true).create_new(true))?;
        let result = (|| {
            file.write_all(contents.as_bytes())?;
            file.sync_all()?;
            drop(file);
            // The target is installed atomically only if no directory entry already exists.
            parent.hard_link(&temporary, &parent, filename)
        })();
        let _ = parent.remove_file(&temporary);
        result
    }

    pub(super) fn validate_roots(&self, roots: &[String]) -> io::Result<()> {
        for root in roots {
            let path = relative_path(root, true)?;
            if !path.as_os_str().is_empty() {
                let (parent, name) = self.open_allowed_parent(&path)?;
                parent.open_dir_nofollow(name)?;
            }
        }
        Ok(())
    }

    pub(super) fn walk(&self, roots: &[String], mut visit: impl FnMut(String) -> bool) -> usize {
        let mut entries_seen = 0;
        let mut skipped = 0;
        let Ok(rules) = self.root_rules() else {
            return 1;
        };
        let Ok(root) = self.dir.try_clone() else {
            return 1;
        };
        let scope: Vec<_> = roots.iter().map(PathBuf::from).collect();
        let mut stack = vec![(root, PathBuf::new(), rules, 0)];
        while let Some((directory, prefix, rules, depth)) = stack.pop() {
            let Ok(iter) = directory.entries() else {
                skipped += 1;
                continue;
            };
            for entry in iter {
                entries_seen += 1;
                if entries_seen > MAX_ENTRIES {
                    return skipped + 1;
                }
                let Ok(entry) = entry else {
                    skipped += 1;
                    continue;
                };
                let name = entry.file_name();
                if !allowed_component(Path::new(&name), false) {
                    continue;
                }
                let relative = prefix.join(&name);
                if !scope
                    .iter()
                    .any(|root| relative.starts_with(root) || root.starts_with(&relative))
                {
                    continue;
                }
                let Ok(kind) = entry.file_type() else {
                    skipped += 1;
                    continue;
                };
                if is_ignored(&rules, &relative, kind.is_dir()) {
                    continue;
                }
                if kind.is_dir() {
                    if depth >= MAX_DIRECTORY_DEPTH {
                        skipped += 1;
                        continue;
                    }
                    match directory.open_dir_nofollow(&name).and_then(|child| {
                        nested_rules(&child, &relative, &rules).map(|rules| (child, rules))
                    }) {
                        Ok((child, rules)) => stack.push((child, relative, rules, depth + 1)),
                        Err(_) => skipped += 1,
                    }
                } else if is_sql(&relative) {
                    if !kind.is_file() {
                        skipped += 1;
                        continue;
                    }
                    let Some(relative) = relative.to_str() else {
                        skipped += 1;
                        continue;
                    };
                    if !visit(relative.replace(std::path::MAIN_SEPARATOR, "/")) {
                        return skipped + 1;
                    }
                }
            }
        }
        skipped
    }

    fn root_rules(&self) -> io::Result<Vec<IgnoreRule>> {
        let mut rules = Vec::new();
        if let Ok(git) = self.dir.open_dir_nofollow(".git")
            && let Ok(info) = git.open_dir_nofollow("info")
        {
            load_rules(&info, "exclude", Path::new(""), &mut rules)?;
        }
        load_rules(&self.dir, ".gitignore", Path::new(""), &mut rules)?;
        Ok(rules)
    }

    fn open_allowed_parent(&self, path: &Path) -> io::Result<(Dir, std::ffi::OsString)> {
        let mut rules = self.root_rules()?;
        let mut parent = self.dir.try_clone()?;
        let mut prefix = PathBuf::new();
        let mut components = path.iter().peekable();
        while let Some(name) = components.next() {
            prefix.push(name);
            let directory = components.peek().is_some();
            if is_ignored(&rules, &prefix, directory)
                || (!directory && is_ignored(&rules, &prefix, true))
            {
                return Err(denied());
            }
            if !directory {
                return Ok((parent, name.to_owned()));
            }
            parent = parent.open_dir_nofollow(name)?;
            load_rules(&parent, ".gitignore", &prefix, &mut rules)?;
        }
        Err(denied())
    }
}

fn commit_value(value: &str) -> Option<String> {
    (matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| value.to_owned())
}

pub(crate) fn open_nested_directory(root: &Dir, path: &Path) -> io::Result<Dir> {
    let mut directory = root.try_clone()?;
    for component in path {
        directory = directory.open_dir_nofollow(component)?;
    }
    Ok(directory)
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum NewEntryKind {
    File,
    Folder,
}

pub(super) fn create_review_entry(
    root: &Dir,
    directory: &str,
    name: &str,
    kind: NewEntryKind,
) -> Result<String, String> {
    const INVALID_NAME: &str = "codeReviewEntryInvalidName";
    if name.contains('/') || name.trim().is_empty() || name.len() > 255 {
        return Err(INVALID_NAME.into());
    }
    let relative = if directory.is_empty() {
        name.to_owned()
    } else {
        format!("{directory}/{name}")
    };
    let path = review_relative_path(&relative, false).map_err(|_| INVALID_NAME)?;
    let parent = open_nested_directory(root, path.parent().ok_or(INVALID_NAME)?)
        .map_err(|_| "codeReviewEntryCreateFailed")?;
    let result = match kind {
        NewEntryKind::File => parent
            .open_with(
                name,
                OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .follow(FollowSymlinks::No),
            )
            .map(drop),
        NewEntryKind::Folder => parent.create_dir(name),
    };
    result.map_err(|error| match error.kind() {
        ErrorKind::AlreadyExists => "codeReviewEntryExists",
        _ => "codeReviewEntryCreateFailed",
    })?;
    Ok(relative)
}

pub(super) fn rename_review_entry(
    root: &Dir,
    path: &str,
    new_name: &str,
) -> Result<String, String> {
    const INVALID_NAME: &str = "codeReviewEntryInvalidName";
    const FAILED: &str = "codeReviewEntryRenameFailed";
    if new_name.contains('/') || new_name.trim().is_empty() || new_name.len() > 255 {
        return Err(INVALID_NAME.into());
    }
    let source = review_relative_path(path, false).map_err(|_| FAILED)?;
    let old_name = source.file_name().and_then(|n| n.to_str()).ok_or(FAILED)?;
    if old_name == new_name {
        return Ok(path.to_owned());
    }
    let parent_rel = source.parent().ok_or(FAILED)?;
    let next_relative = if parent_rel.as_os_str().is_empty() {
        new_name.to_owned()
    } else {
        format!(
            "{}/{new_name}",
            parent_rel.to_string_lossy().replace('\\', "/")
        )
    };
    review_relative_path(&next_relative, false).map_err(|_| INVALID_NAME)?;
    let parent = open_nested_directory(root, parent_rel).map_err(|_| FAILED)?;
    let source_meta = parent.symlink_metadata(old_name).map_err(|_| FAILED)?;
    if let Ok(target_meta) = parent.symlink_metadata(new_name) {
        let same_entry = root_identity(&source_meta) == root_identity(&target_meta)
            && !parent
                .entries()
                .map_err(|_| FAILED)?
                .flatten()
                .any(|entry| entry.file_name().to_str() == Some(new_name));
        if !same_entry {
            return Err("codeReviewEntryExists".into());
        }
        // Case-only rename on a case-insensitive volume. The existing target
        // must be the source itself and not a second name for a hard link.
        parent
            .rename(old_name, &parent, new_name)
            .map_err(|_| FAILED)?;
    } else {
        // A concurrent writer can claim an unused name after the lookup.
        // Never retry an exclusive rename with a replacing rename.
        crate::text_file::publish_new(&parent, old_name, &parent, new_name).map_err(|error| {
            match error.as_str() {
                "exists" => "codeReviewEntryExists",
                _ => FAILED,
            }
        })?;
    }
    Ok(next_relative)
}

pub(super) fn move_review_entry(
    root: &Dir,
    source_path: &str,
    target_directory: &str,
) -> Result<String, String> {
    const FAILED: &str = "codeReviewEntryMoveFailed";
    let source = review_relative_path(source_path, false).map_err(|_| FAILED)?;
    let target_dir_rel = review_relative_path(target_directory, true).map_err(|_| FAILED)?;
    let name = source.file_name().and_then(|n| n.to_str()).ok_or(FAILED)?;
    if target_directory == source_path || target_directory.starts_with(&format!("{source_path}/")) {
        return Err(FAILED.into());
    }
    let next_relative = if target_directory.is_empty() {
        name.to_owned()
    } else {
        format!("{target_directory}/{name}")
    };
    if next_relative == source_path {
        return Ok(next_relative);
    }
    review_relative_path(&next_relative, false).map_err(|_| FAILED)?;
    let src_parent =
        open_nested_directory(root, source.parent().ok_or(FAILED)?).map_err(|_| FAILED)?;
    let dst_dir = open_nested_directory(root, &target_dir_rel).map_err(|_| FAILED)?;
    // Never replace a destination created between the drag and the drop.
    crate::text_file::publish_new(&src_parent, name, &dst_dir, name).map_err(
        |error| match error.as_str() {
            "exists" => "codeReviewEntryExists".to_owned(),
            _ => FAILED.to_owned(),
        },
    )?;
    Ok(next_relative)
}

pub(super) fn read_nested(root: &Dir, path: &Path, limit: u64) -> io::Result<String> {
    let parent = path.parent().ok_or_else(denied)?;
    let dir = open_nested_directory(root, parent)?;
    read_file(&dir, Path::new(path.file_name().ok_or_else(denied)?), limit)
}

#[derive(Debug)]
pub(crate) struct ReviewMedia {
    pub(crate) kind: &'static str,
    pub(crate) mime: &'static str,
    pub(crate) size: u64,
    pub(crate) bytes: Vec<u8>,
}

pub(crate) const MAX_IMAGE_BYTES: u64 = 25 * 1024 * 1024;

fn review_media_spec(path: &Path) -> Option<(&'static str, &'static str, u64)> {
    const MAX_VIDEO_BYTES: u64 = 50 * 1024 * 1024;
    const MAX_AUDIO_BYTES: u64 = 25 * 1024 * 1024;
    const MAX_PDF_BYTES: u64 = 30 * 1024 * 1024;
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some(("image", "image/png", MAX_IMAGE_BYTES)),
        "jpg" | "jpeg" => Some(("image", "image/jpeg", MAX_IMAGE_BYTES)),
        "gif" => Some(("image", "image/gif", MAX_IMAGE_BYTES)),
        "webp" => Some(("image", "image/webp", MAX_IMAGE_BYTES)),
        "bmp" => Some(("image", "image/bmp", MAX_IMAGE_BYTES)),
        "ico" => Some(("image", "image/x-icon", MAX_IMAGE_BYTES)),
        "avif" => Some(("image", "image/avif", MAX_IMAGE_BYTES)),
        "svg" => Some(("image", "image/svg+xml", MAX_IMAGE_BYTES)),
        "mp4" | "m4v" => Some(("video", "video/mp4", MAX_VIDEO_BYTES)),
        "webm" => Some(("video", "video/webm", MAX_VIDEO_BYTES)),
        "mov" => Some(("video", "video/quicktime", MAX_VIDEO_BYTES)),
        "ogv" => Some(("video", "video/ogg", MAX_VIDEO_BYTES)),
        "mp3" => Some(("audio", "audio/mpeg", MAX_AUDIO_BYTES)),
        "wav" => Some(("audio", "audio/wav", MAX_AUDIO_BYTES)),
        "ogg" => Some(("audio", "audio/ogg", MAX_AUDIO_BYTES)),
        "m4a" => Some(("audio", "audio/mp4", MAX_AUDIO_BYTES)),
        "flac" => Some(("audio", "audio/flac", MAX_AUDIO_BYTES)),
        "aac" => Some(("audio", "audio/aac", MAX_AUDIO_BYTES)),
        "pdf" => Some(("pdf", "application/pdf", MAX_PDF_BYTES)),
        _ => None,
    }
}

pub(super) fn read_review_media(root: &Dir, path: &str) -> Result<ReviewMedia, String> {
    read_media(root, path, false)
}

pub(crate) fn read_document_media(root: &Dir, path: &str) -> Result<ReviewMedia, String> {
    read_media(root, path, true)
}

fn read_media(root: &Dir, path: &str, document: bool) -> Result<ReviewMedia, String> {
    const UNAVAILABLE: &str = "codeReviewUnavailable";
    let relative = review_relative_path(path, false).map_err(|_| UNAVAILABLE)?;
    let (kind, mime, max_bytes) =
        review_media_spec(&relative).ok_or_else(|| "codeReviewMediaUnsupported".to_owned())?;
    let parent_rel = relative.parent().ok_or(UNAVAILABLE)?;
    let filename = Path::new(relative.file_name().ok_or(UNAVAILABLE)?);
    let directory = open_nested_directory(root, parent_rel).map_err(|_| UNAVAILABLE)?;
    if document && (!matches!(kind, "image" | "pdf" | "video") || mime == "image/svg+xml") {
        return Err(UNAVAILABLE.into());
    }
    let (file, meta) =
        open_regular_file_nofollow(&directory, filename, max_bytes).map_err(|e| {
            if e.kind() == ErrorKind::FileTooLarge {
                "codeReviewMediaTooLarge"
            } else {
                UNAVAILABLE
            }
        })?;
    if document && cap_fs_ext::MetadataExt::nlink(&meta) != 1 {
        return Err(UNAVAILABLE.into());
    }
    let mut bytes = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0));
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| UNAVAILABLE)?;
    if bytes.len() as u64 > max_bytes {
        return Err("codeReviewMediaTooLarge".into());
    }
    let size = bytes.len() as u64;
    Ok(ReviewMedia {
        kind,
        mime,
        size,
        bytes,
    })
}

pub(crate) fn open_regular_file_nofollow(
    directory: &Dir,
    filename: &Path,
    max_size: u64,
) -> io::Result<(cap_std::fs::File, Metadata)> {
    let before = directory.symlink_metadata(filename)?;
    if !before.is_file() {
        return Err(denied());
    }
    if before.len() > max_size {
        return Err(ErrorKind::FileTooLarge.into());
    }
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NONBLOCK.bits().cast_signed());
    }
    let file = directory.open_with(filename, &options)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(denied());
    }
    if meta.len() > max_size {
        return Err(ErrorKind::FileTooLarge.into());
    }
    Ok((file, meta))
}

pub(super) fn read_file(directory: &Dir, filename: &Path, max_size: u64) -> io::Result<String> {
    let before = directory.symlink_metadata(filename)?;
    if !before.is_file() {
        return Err(denied());
    }
    if before.len() > max_size {
        return Err(ErrorKind::FileTooLarge.into());
    }
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NONBLOCK.bits().cast_signed());
    }
    let file = directory.open_with(filename, &options)?;
    if !file.metadata()?.is_file() {
        return Err(denied());
    }
    let mut content = String::new();
    file.take(max_size + 1).read_to_string(&mut content)?;
    if content.len() as u64 > max_size {
        return Err(ErrorKind::FileTooLarge.into());
    }
    Ok(content)
}

fn is_sql(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("sql"))
}

pub(crate) fn relative_path(value: &str, allow_empty: bool) -> io::Result<PathBuf> {
    checked_relative_path(value, allow_empty, false)
}

pub(crate) fn review_relative_path(value: &str, allow_empty: bool) -> io::Result<PathBuf> {
    checked_relative_path(value, allow_empty, true)
}

fn checked_relative_path(value: &str, allow_empty: bool, hidden: bool) -> io::Result<PathBuf> {
    if value.is_empty() && allow_empty {
        return Ok(PathBuf::new());
    }
    let path = Path::new(value);
    if value.is_empty()
        || value.len() > 2048
        || path.components().count() > MAX_DIRECTORY_DEPTH
        || value.split('/').any(|component| {
            component.eq_ignore_ascii_case(".git")
                || !allowed_component(Path::new(component), hidden)
        })
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(denied());
    }
    Ok(path.to_owned())
}

fn allowed_component(component: &Path, hidden: bool) -> bool {
    let Some(name) = component.to_str() else {
        return false;
    };
    if name.is_empty()
        || (!hidden && name.starts_with('.'))
        || name.ends_with(['.', ' '])
        || name.contains(['/', '\\', '<', '>', ':', '"', '|', '?', '*'])
        || name.chars().any(char::is_control)
    {
        return false;
    }
    let first = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    !matches!(first.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !first
            .strip_prefix("COM")
            .or_else(|| first.strip_prefix("LPT"))
            .is_some_and(|suffix| suffix.len() == 1 && suffix.as_bytes()[0].is_ascii_digit())
}

fn sql_path(value: &str, roots: &[String]) -> io::Result<PathBuf> {
    let path = relative_path(value, false)?;
    if !is_sql(&path) || !roots.iter().any(|root| path.starts_with(root)) {
        return Err(denied());
    }
    Ok(path)
}

#[derive(Clone)]
struct IgnoreRule {
    base: PathBuf,
    pattern: Pattern,
    filename_only: bool,
    directory_only: bool,
    include: bool,
}

fn nested_rules(
    directory: &Dir,
    base: &Path,
    inherited: &[IgnoreRule],
) -> io::Result<Vec<IgnoreRule>> {
    let mut rules = inherited.to_vec();
    load_rules(directory, ".gitignore", base, &mut rules)?;
    Ok(rules)
}

fn load_rules(
    directory: &Dir,
    filename: &str,
    base: &Path,
    rules: &mut Vec<IgnoreRule>,
) -> io::Result<()> {
    let contents = match read_file(directory, Path::new(filename), MAX_FILE_BYTES) {
        Ok(contents) => contents,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    for line in contents.lines() {
        let line = line.trim_end_matches(' ');
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (include, pattern) = line
            .strip_prefix('!')
            .map_or((false, line), |value| (true, value));
        let directory_only = pattern.ends_with('/');
        let pattern = pattern.trim_end_matches('/');
        let filename_only = !pattern.contains('/');
        let pattern = pattern.trim_start_matches('/');
        // Unsupported escape or wildcard syntax is a coverage gap, so it cannot grant access.
        if pattern.contains('\\') {
            return Err(denied());
        }
        let pattern = Pattern::new(pattern).map_err(|_| denied())?;
        rules.push(IgnoreRule {
            base: base.to_owned(),
            pattern,
            filename_only,
            directory_only,
            include,
        });
    }
    Ok(())
}

fn is_ignored(rules: &[IgnoreRule], path: &Path, directory: bool) -> bool {
    let mut ignored = false;
    let options = MatchOptions {
        case_sensitive: !cfg!(windows),
        require_literal_separator: true,
        require_literal_leading_dot: false,
    };
    for rule in rules {
        if rule.directory_only && !directory {
            continue;
        }
        if let Ok(relative) = path.strip_prefix(&rule.base) {
            let candidate = if rule.filename_only {
                relative.file_name().map(Path::new)
            } else {
                Some(relative)
            };
            if candidate.is_some_and(|candidate| rule.pattern.matches_path_with(candidate, options))
            {
                ignored = !rule.include;
            }
        }
    }
    ignored
}

pub(crate) fn open_in_default_editor(path: &Path) -> Result<(), String> {
    const ERROR: &str = "Unable to open the SQL file in its default application.";
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/open")
            .arg("--")
            .arg(path)
            .status()
            .map_err(|_| ERROR.to_owned())?;
        if status.success() {
            Ok(())
        } else {
            Err(ERROR.into())
        }
    }
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot").ok_or(ERROR)?;
        let _process = std::process::Command::new(Path::new(&root).join("explorer.exe"))
            .arg(path)
            .spawn()
            .map_err(|_| ERROR.to_owned())?;
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let status = std::process::Command::new("xdg-open")
            .arg(path)
            .status()
            .map_err(|_| ERROR.to_owned())?;
        if status.success() {
            Ok(())
        } else {
            Err(ERROR.into())
        }
    }
}

#[derive(Clone, Copy)]
enum NameToken<'a> {
    Number(&'a str),
    Char(char),
}

struct NameTokens<'a> {
    rest: &'a str,
    pending_lower: Option<std::char::ToLowercase>,
}

impl<'a> NameTokens<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            rest: input,
            pending_lower: None,
        }
    }
}

impl<'a> Iterator for NameTokens<'a> {
    type Item = NameToken<'a>;

    fn next(&mut self) -> Option<Self::Item> {
        if let Some(lower) = &mut self.pending_lower {
            if let Some(ch) = lower.next() {
                return Some(NameToken::Char(ch));
            }
            self.pending_lower = None;
        }
        let first = self.rest.chars().next()?;
        if first.is_ascii_digit() {
            let digits_end = self
                .rest
                .find(|ch: char| !ch.is_ascii_digit())
                .unwrap_or(self.rest.len());
            let run = &self.rest[..digits_end];
            self.rest = &self.rest[digits_end..];
            return Some(NameToken::Number(run.trim_start_matches('0')));
        }
        self.rest = &self.rest[first.len_utf8()..];
        let mut lower = first.to_lowercase();
        let ch = lower.next()?;
        self.pending_lower = Some(lower);
        Some(NameToken::Char(ch))
    }
}

/// VS Code-style natural, case-insensitive filename comparison with deterministic tie-breaking.
pub(crate) fn compare_file_names(left: &str, right: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;

    let mut left_tokens = NameTokens::new(left);
    let mut right_tokens = NameTokens::new(right);
    loop {
        match (left_tokens.next(), right_tokens.next()) {
            (Some(a), Some(b)) => {
                let ord = match (a, b) {
                    (NameToken::Number(na), NameToken::Number(nb)) => {
                        na.len().cmp(&nb.len()).then_with(|| na.cmp(nb))
                    }
                    (NameToken::Char(ca), NameToken::Char(cb)) => ca.cmp(&cb),
                    (NameToken::Number(_), NameToken::Char(cb)) => {
                        if cb < '0' {
                            Ordering::Greater
                        } else {
                            Ordering::Less
                        }
                    }
                    (NameToken::Char(ca), NameToken::Number(_)) => {
                        if ca < '0' {
                            Ordering::Less
                        } else {
                            Ordering::Greater
                        }
                    }
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (None, None) => return left.cmp(right),
        }
    }
}

/// VS Code-style relative path comparison: folders before files at each directory level,
/// with natural case-insensitive comparison on each path segment.
pub(crate) fn compare_relative_paths(left: &str, right: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;

    let mut left_parts = left.split('/').peekable();
    let mut right_parts = right.split('/').peekable();
    loop {
        match (left_parts.next(), right_parts.next()) {
            (Some(a), Some(b)) => {
                let a_is_dir = left_parts.peek().is_some();
                let b_is_dir = right_parts.peek().is_some();
                let ord = b_is_dir
                    .cmp(&a_is_dir)
                    .then_with(|| compare_file_names(a, b));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (None, None) => return left.cmp(right),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_directory_opens_folder_without_parent_traversal_and_rejects_symlinks() {
        let sandbox = tempfile::tempdir().unwrap();
        let target = sandbox.path().join("project");
        std::fs::create_dir(&target).unwrap();
        assert!(open_directory_nofollow(&target).is_ok());
        #[cfg(not(feature = "mac-app-store"))]
        {
            let (_, identity) = Repository::open_directory(&target, None).unwrap();
            assert!(Repository::open_directory(&target, Some(&identity)).is_ok());
        }
        // The App Store test binary cannot obtain a bookmark through the system picker.
        #[cfg(feature = "mac-app-store")]
        assert!(Repository::open_directory(&target, None).is_err());
        #[cfg(unix)]
        {
            let link = sandbox.path().join("project-link");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(open_directory_nofollow(&link).is_err());
        }
    }
}

#[cfg(test)]
mod creation_tests {
    use super::*;

    #[test]
    fn creates_entries_without_overwriting_or_accepting_nested_names() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        assert_eq!(
            create_review_entry(&dir, "", "src", NewEntryKind::Folder).unwrap(),
            "src"
        );
        assert_eq!(
            create_review_entry(&dir, "src", "main.py", NewEntryKind::File).unwrap(),
            "src/main.py"
        );
        std::fs::write(root.path().join("src/main.py"), "keep").unwrap();
        assert_eq!(
            create_review_entry(&dir, "src", "main.py", NewEntryKind::File).unwrap_err(),
            "codeReviewEntryExists"
        );
        assert_eq!(
            std::fs::read_to_string(root.path().join("src/main.py")).unwrap(),
            "keep"
        );
        for (directory, name) in [
            ("", "src/other.py"),
            ("..", "outside"),
            (".git", "config"),
            ("", ".git"),
        ] {
            assert_eq!(
                create_review_entry(&dir, directory, name, NewEntryKind::File).unwrap_err(),
                "codeReviewEntryInvalidName"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlink_directories() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("link")).unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        assert!(create_review_entry(&dir, "link", "outside", NewEntryKind::Folder).is_err());
        assert!(!outside.path().join("outside").exists());
    }

    #[test]
    fn concurrent_renames_keep_both_sources_when_the_target_is_shared() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        for attempt in 0..16 {
            let first = format!("left-{attempt}");
            let second = format!("right-{attempt}");
            let target = format!("shared-{attempt}");
            dir.write(&first, "left").unwrap();
            dir.write(&second, "right").unwrap();
            let barrier = std::sync::Barrier::new(2);
            let rename = |name: &str| {
                barrier.wait();
                rename_review_entry(&dir, name, &target)
            };
            let (left, right) = std::thread::scope(|scope| {
                let a = scope.spawn(|| rename(&first));
                let b = rename(&second);
                (a.join().unwrap(), b)
            });
            let (loser, saved, survivor, original) = if left.is_ok() {
                (right, "left", &second, "right")
            } else {
                (left, "right", &first, "left")
            };
            assert_eq!(loser.unwrap_err(), "codeReviewEntryExists");
            assert_eq!(dir.read_to_string(&target).unwrap(), saved);
            assert_eq!(dir.read_to_string(survivor).unwrap(), original);
        }
    }

    #[test]
    fn case_only_rename_keeps_contents_and_updates_directory_spelling() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        dir.write("readme.md", "text").unwrap();
        rename_review_entry(&dir, "readme.md", "README.md").unwrap();
        assert_eq!(dir.read_to_string("README.md").unwrap(), "text");
        assert_eq!(
            dir.entries().unwrap().next().unwrap().unwrap().file_name(),
            "README.md"
        );
    }

    #[test]
    fn renames_moves_and_refuses_to_trash_a_repository() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        create_review_entry(&dir, "", "src", NewEntryKind::Folder).unwrap();
        create_review_entry(&dir, "", "dest", NewEntryKind::Folder).unwrap();
        create_review_entry(&dir, "src", "old.ts", NewEntryKind::File).unwrap();
        std::fs::write(root.path().join("src/old.ts"), "export const x = 1;").unwrap();

        assert_eq!(
            rename_review_entry(&dir, "src/old.ts", "renamed.ts").unwrap(),
            "src/renamed.ts"
        );
        assert!(root.path().join("src/renamed.ts").exists());
        assert!(!root.path().join("src/old.ts").exists());

        assert_eq!(
            rename_review_entry(&dir, "src/renamed.ts", "../escape.ts").unwrap_err(),
            "codeReviewEntryInvalidName"
        );
        assert_eq!(
            rename_review_entry(&dir, "src/renamed.ts", ".git").unwrap_err(),
            "codeReviewEntryInvalidName"
        );

        assert_eq!(
            move_review_entry(&dir, "src/renamed.ts", "dest").unwrap(),
            "dest/renamed.ts"
        );
        assert!(root.path().join("dest/renamed.ts").exists());
        assert!(!root.path().join("src/renamed.ts").exists());

        // Refuses moving a folder into itself or a descendant.
        assert_eq!(
            move_review_entry(&dir, "dest", "dest").unwrap_err(),
            "codeReviewEntryMoveFailed"
        );
        create_review_entry(&dir, "dest", "nested", NewEntryKind::Folder).unwrap();
        assert_eq!(
            move_review_entry(&dir, "dest", "dest/nested").unwrap_err(),
            "codeReviewEntryMoveFailed"
        );

        dir.create_dir("dest/.git").unwrap();
        assert!(crate::docs::trash_entry(&dir, root.path(), "dest").is_err());
        assert!(root.path().join("dest/renamed.ts").exists());
        assert!(root.path().join("dest/.git").exists());
    }

    #[test]
    fn moves_subtrees_to_nested_directories_and_root_without_overwriting() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        dir.create_dir_all("src/nested").unwrap();
        dir.create_dir_all("docs/archive/src").unwrap();
        dir.write("src/nested/a.js", "source").unwrap();
        dir.write("docs/archive/a.js", "existing").unwrap();
        for source in ["src/nested/a.js", "src"] {
            assert_eq!(
                move_review_entry(&dir, source, "docs/archive").unwrap_err(),
                "codeReviewEntryExists"
            );
        }
        assert_eq!(dir.read_to_string("docs/archive/a.js").unwrap(), "existing");
        dir.remove_dir("docs/archive/src").unwrap();
        assert_eq!(
            move_review_entry(&dir, "src", "docs/archive").unwrap(),
            "docs/archive/src"
        );
        assert!(!dir.exists("src"));
        assert_eq!(
            move_review_entry(&dir, "docs/archive/src/nested/a.js", "").unwrap(),
            "a.js"
        );
        assert_eq!(dir.read_to_string("a.js").unwrap(), "source");
        assert!(move_review_entry(&dir, "a.js", "../outside").is_err());
        assert!(move_review_entry(&dir, "a.js", ".git").is_err());
    }

    #[test]
    fn compares_file_names_and_paths_in_vscode_natural_order() {
        let mut migrations = [
            "V100__admin_identity_and_reset_invariants.sql",
            "V10__scheduler_lock.sql",
            "V2__drop_unused_api_keys_table.sql",
            "V10__create_password_reset_tokens.sql",
            "V1__initial_schema.sql",
            "V25__create_blog.sql",
            "V11__create_notification_tables.sql",
            "V9__create_faq_tables.sql",
        ];
        migrations.sort_by(|a, b| compare_file_names(a, b));
        assert_eq!(
            migrations,
            [
                "V1__initial_schema.sql",
                "V2__drop_unused_api_keys_table.sql",
                "V9__create_faq_tables.sql",
                "V10__create_password_reset_tokens.sql",
                "V10__scheduler_lock.sql",
                "V11__create_notification_tables.sql",
                "V25__create_blog.sql",
                "V100__admin_identity_and_reset_invariants.sql",
            ]
        );

        let mut mixed = ["README.md", "package.json", ".env", "App.tsx", "beta.tsx"];
        mixed.sort_by(|a, b| compare_file_names(a, b));
        assert_eq!(
            mixed,
            [".env", "App.tsx", "beta.tsx", "package.json", "README.md"]
        );

        let mut paths = [
            "migration/V10__lock.sql",
            "migration/V2__drop.sql",
            "migration/V1__init.sql",
            "migration/sub/a.sql",
            "README.md",
        ];
        paths.sort_by(|a, b| compare_relative_paths(a, b));
        assert_eq!(
            paths,
            [
                "migration/sub/a.sql",
                "migration/V1__init.sql",
                "migration/V2__drop.sql",
                "migration/V10__lock.sql",
                "README.md",
            ]
        );
    }

    #[test]
    fn reads_supported_media_files_and_rejects_unsupported_or_escape_paths() {
        let root = tempfile::tempdir().unwrap();
        let dir = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
        let png_bytes = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        std::fs::write(root.path().join("icon.png"), png_bytes).unwrap();
        std::fs::write(root.path().join("doc.pdf"), b"%PDF-1.7\n").unwrap();
        std::fs::write(root.path().join("raw.bin"), [0u8, 1, 2, 3]).unwrap();

        let png = read_review_media(&dir, "icon.png").unwrap();
        assert_eq!(png.kind, "image");
        assert_eq!(png.mime, "image/png");
        assert_eq!(png.size, png_bytes.len() as u64);
        assert_eq!(png.bytes, png_bytes);

        let pdf = read_review_media(&dir, "doc.pdf").unwrap();
        assert_eq!(pdf.kind, "pdf");
        assert_eq!(pdf.mime, "application/pdf");

        assert_eq!(
            read_review_media(&dir, "raw.bin").unwrap_err(),
            "codeReviewMediaUnsupported"
        );
        assert_eq!(
            read_review_media(&dir, "../icon.png").unwrap_err(),
            "codeReviewUnavailable"
        );
    }
}
