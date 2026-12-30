use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
};

#[cfg(not(feature = "mac-app-store"))]
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
#[cfg(not(feature = "mac-app-store"))]
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions, OpenOptionsExt, PermissionsExt},
};
#[cfg(not(feature = "mac-app-store"))]
use objc2::runtime::ProtocolObject;
use objc2_app_kit::NSWorkspace;
#[cfg(not(feature = "mac-app-store"))]
use objc2_app_kit::{NSPasteboard, NSPasteboardItem};
#[cfg(not(feature = "mac-app-store"))]
use objc2_foundation::ns_string;
use objc2_foundation::{NSArray, NSString, NSURL};
use serde::{Deserialize, Serialize};
#[cfg(not(feature = "mac-app-store"))]
use std::{
    collections::HashSet,
    ffi::{OsStr, OsString},
    io,
};
use tauri::AppHandle;
use tokio::sync::oneshot;
use uuid::Uuid;

use super::files::{Repository, open_nested_directory, review_relative_path};

const UNAVAILABLE: &str = "codeReviewFileActionUnavailable";
#[cfg(not(feature = "mac-app-store"))]
pub(super) const CLIPBOARD_EMPTY: &str = "codeReviewClipboardEmpty";
#[cfg(not(feature = "mac-app-store"))]
const CLIPBOARD_CHANGED: &str = "codeReviewClipboardChanged";
#[cfg(not(feature = "mac-app-store"))]
const MAX_PASTE_ITEMS: usize = 64;

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum FinderTarget {
    Project { id: Uuid },
    Entry { project_id: Uuid, path: String },
    Worktree { project_id: Uuid, path: String },
    Dependency { project_id: Uuid, source_id: Uuid },
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum FinderAction {
    Reveal,
    #[cfg(not(feature = "mac-app-store"))]
    Copy,
    #[cfg(not(feature = "mac-app-store"))]
    Paste,
    #[cfg(not(feature = "mac-app-store"))]
    Drop {
        token: Uuid,
    },
}

#[derive(Default, Serialize)]
pub(crate) struct PasteResult {
    pub(super) added: usize,
    pub(super) skipped: usize,
}

#[cfg(not(feature = "mac-app-store"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PastePreview {
    change_count: isize,
    names: Vec<String>,
}

pub(crate) struct LocatedItem {
    root: PathBuf,
    directory: Repository,
    relative: PathBuf,
    is_directory: bool,
}

impl LocatedItem {
    // Docs names an exact destination directory. If it disappeared or became
    // a file, never redirect the import to its parent.
    #[cfg(not(feature = "mac-app-store"))]
    pub(crate) fn folder(
        root: PathBuf,
        directory: Repository,
        relative: PathBuf,
    ) -> Result<Self, String> {
        open_nested_directory(&directory.dir, &relative).map_err(|_| UNAVAILABLE)?;
        Ok(Self {
            root,
            directory,
            relative,
            is_directory: true,
        })
    }

    pub(super) fn locate(
        root: PathBuf,
        directory: Repository,
        relative: &str,
        action: FinderAction,
    ) -> Result<Self, String> {
        let mut relative = review_relative_path(relative, true).map_err(|_| UNAVAILABLE)?;
        let mut fallback = false;
        let is_directory = loop {
            let (Some(parent), Some(name)) = (relative.parent(), relative.file_name()) else {
                break true;
            };
            match open_nested_directory(&directory.dir, parent)
                .and_then(|folder| folder.symlink_metadata(name))
            {
                Ok(metadata) if metadata.is_dir() => break true,
                Ok(metadata) if metadata.is_file() && !fallback => break false,
                Err(error)
                    if matches!(action, FinderAction::Reveal)
                        && matches!(
                            error.kind(),
                            ErrorKind::NotFound | ErrorKind::NotADirectory
                        ) => {}
                Ok(_) if fallback => {}
                _ => return Err(UNAVAILABLE.into()),
            }
            relative.pop();
            fallback = true;
        };
        Ok(Self {
            root,
            directory,
            relative,
            is_directory,
        })
    }

    pub(crate) async fn act(
        self,
        app: &AppHandle,
        action: FinderAction,
        clipboard_change_count: Option<isize>,
    ) -> Result<PasteResult, String> {
        #[cfg(feature = "mac-app-store")]
        let _ = clipboard_change_count;
        match action {
            FinderAction::Reveal => {
                let result = reveal(app, &self.root.join(&self.relative), self.is_directory).await;
                drop(self.directory);
                result
            }
            #[cfg(not(feature = "mac-app-store"))]
            FinderAction::Copy => {
                copy_to_clipboard(app, &self.root.join(&self.relative), self.is_directory).await
            }
            #[cfg(not(feature = "mac-app-store"))]
            FinderAction::Paste | FinderAction::Drop { .. } => {
                let sources = if let FinderAction::Drop { token } = action {
                    use crate::terminal::remote_transfer::TransferState;
                    use tauri::Manager;
                    if !self.is_directory {
                        return Err(UNAVAILABLE.into());
                    }
                    let paths = app
                        .state::<TransferState>()
                        .take_drop(token)
                        .map_err(|_| UNAVAILABLE)?;
                    PasteSources::Files(paths)
                } else {
                    clipboard_snapshot(app, clipboard_change_count, |items| {
                        paste_sources(items, false)
                    })
                    .await?
                    .1
                };
                tokio::task::spawn_blocking(move || self.paste(sources))
                    .await
                    .map_err(|_| UNAVAILABLE)?
            }
        }
    }

    #[cfg(not(feature = "mac-app-store"))]
    fn paste(&self, sources: PasteSources) -> Result<PasteResult, String> {
        let relative = if self.is_directory {
            &self.relative
        } else {
            self.relative.parent().ok_or(UNAVAILABLE)?
        };
        let destination =
            open_nested_directory(&self.directory.dir, relative).map_err(|_| UNAVAILABLE)?;
        let sources = match sources {
            PasteSources::Images(images) => return paste_images(images, &destination),
            PasteSources::Files(paths) => paths,
        };
        let path = self
            .root
            .join(relative)
            .canonicalize()
            .map_err(|_| UNAVAILABLE)?;
        let mut result = PasteResult::default();
        for source in sources {
            if copy_into(&source, &destination, &path).is_ok() {
                result.added += 1;
            } else {
                result.skipped += 1;
            }
        }
        Ok(result)
    }
}

#[cfg(not(feature = "mac-app-store"))]
pub(crate) async fn copy_to_clipboard(
    app: &AppHandle,
    path: &Path,
    is_directory: bool,
) -> Result<PasteResult, String> {
    let path = path.to_str().ok_or(UNAVAILABLE)?.to_owned();
    on_main_thread(app, move || {
        let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&path), is_directory);
        let clipboard = NSPasteboard::generalPasteboard();
        clipboard.clearContents();
        let object = ProtocolObject::from_ref(&*url);
        if !clipboard.writeObjects(&NSArray::from_slice(&[object])) {
            return Err(UNAVAILABLE.into());
        }
        Ok(PasteResult::default())
    })
    .await
}

pub(crate) async fn reveal(
    app: &AppHandle,
    path: &Path,
    is_directory: bool,
) -> Result<PasteResult, String> {
    let path = path.to_str().ok_or(UNAVAILABLE)?.to_owned();
    on_main_thread(app, move || {
        let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&path), is_directory);
        NSWorkspace::sharedWorkspace()
            .activateFileViewerSelectingURLs(&NSArray::from_slice(&[&*url]));
        Ok(PasteResult::default())
    })
    .await
}

async fn on_main_thread<T: Send + 'static>(
    app: &AppHandle,
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (sender, result) = oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = sender.send(operation());
    })
    .map_err(|_| UNAVAILABLE)?;
    result.await.map_err(|_| UNAVAILABLE)?
}

#[cfg(not(feature = "mac-app-store"))]
pub(super) async fn clipboard_paths(app: &AppHandle) -> Result<Vec<PathBuf>, String> {
    clipboard_snapshot(app, None, |items| {
        let paths = file_urls(items)?;
        if paths.is_empty() {
            Err(CLIPBOARD_EMPTY.into())
        } else {
            Ok(paths)
        }
    })
    .await
    .map(|(_, paths)| paths)
}

#[cfg(not(feature = "mac-app-store"))]
pub(super) async fn preview_paste(app: &AppHandle) -> Result<PastePreview, String> {
    let (change_count, sources) =
        clipboard_snapshot(app, None, |items| paste_sources(items, true)).await?;
    let names = match sources {
        PasteSources::Files(paths) => paths
            .iter()
            .filter_map(|path| path.file_name())
            .map(|name| name.to_string_lossy().into_owned())
            .collect(),
        PasteSources::Images(images) => images.into_iter().map(|image| image.name).collect(),
    };
    Ok(PastePreview {
        change_count,
        names,
    })
}

#[cfg(not(feature = "mac-app-store"))]
async fn clipboard_snapshot<T: Send + 'static>(
    app: &AppHandle,
    expected_change_count: Option<isize>,
    read: impl FnOnce(&NSArray<NSPasteboardItem>) -> Result<T, String> + Send + 'static,
) -> Result<(isize, T), String> {
    on_main_thread(app, move || {
        let clipboard = NSPasteboard::generalPasteboard();
        let change_count = clipboard.changeCount();
        if expected_change_count.is_some_and(|expected| expected != change_count) {
            return Err(CLIPBOARD_CHANGED.into());
        }
        let items = clipboard.pasteboardItems().ok_or(CLIPBOARD_EMPTY)?;
        let result = read(&items);
        if clipboard.changeCount() != change_count {
            return Err(CLIPBOARD_CHANGED.into());
        }
        Ok((change_count, result?))
    })
    .await
}

#[cfg(not(feature = "mac-app-store"))]
fn file_urls(items: &NSArray<NSPasteboardItem>) -> Result<Vec<PathBuf>, String> {
    let mut seen = HashSet::new();
    let paths: Vec<_> = items
        .iter()
        .filter_map(|item| clipboard_path(&*item.stringForType(ns_string!("public.file-url"))?))
        .filter(|path| path.file_name().is_some() && seen.insert(path.clone()))
        .take(MAX_PASTE_ITEMS + 1)
        .collect();
    if paths.len() > MAX_PASTE_ITEMS {
        return Err("codeReviewClipboardLimit".into());
    }
    Ok(paths)
}

#[cfg(not(feature = "mac-app-store"))]
enum PasteSources {
    Files(Vec<PathBuf>),
    Images(Vec<ClipboardImage>),
}

#[cfg(not(feature = "mac-app-store"))]
struct ClipboardImage {
    name: String,
    tiff: bool,
    data: Vec<u8>,
}

#[cfg(not(feature = "mac-app-store"))]
const MAX_CLIPBOARD_BYTES: usize = 64 * 1024 * 1024;
#[cfg(not(feature = "mac-app-store"))]
const INVALID_IMAGE: &str = "codeReviewClipboardImageInvalid";

#[cfg(not(feature = "mac-app-store"))]
fn paste_sources(items: &NSArray<NSPasteboardItem>, preview: bool) -> Result<PasteSources, String> {
    // Finder can expose a file URL and a thumbnail of the same file.
    let paths = file_urls(items)?;
    if !paths.is_empty() {
        return Ok(PasteSources::Files(paths));
    }
    let types = [
        ns_string!("public.png"),
        ns_string!("public.jpeg"),
        ns_string!("public.tiff"),
    ];
    let mut images = Vec::new();
    let mut remaining = MAX_CLIPBOARD_BYTES;
    for item in items {
        let available = item.types();
        let Some(kind) = types.into_iter().find(|ty| available.containsObject(ty)) else {
            continue;
        };
        if images.len() == MAX_PASTE_ITEMS {
            return Err("codeReviewClipboardLimit".into());
        }
        let jpeg = kind == ns_string!("public.jpeg");
        let tiff = kind == ns_string!("public.tiff");
        let ext = if jpeg { "jpg" } else { "png" };
        let name = if images.is_empty() {
            format!("Pasted Image.{ext}")
        } else {
            format!("Pasted Image {}.{ext}", images.len() + 1)
        };
        // Don't ask a lazy pasteboard provider for image data until confirmed.
        let data = if preview {
            Vec::new()
        } else {
            let data = item.dataForType(kind).ok_or(INVALID_IMAGE)?;
            remaining = remaining
                .checked_sub(data.length())
                .ok_or("codeReviewClipboardImageLarge")?;
            let bytes = data.to_vec();
            let valid = if tiff {
                bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*")
            } else if jpeg {
                bytes.starts_with(b"\xff\xd8\xff")
            } else {
                bytes.starts_with(b"\x89PNG\r\n\x1a\n")
            };
            if !valid {
                return Err(INVALID_IMAGE.into());
            }
            bytes
        };
        images.push(ClipboardImage { name, tiff, data });
    }
    if images.is_empty() {
        return Err(CLIPBOARD_EMPTY.into());
    }
    Ok(PasteSources::Images(images))
}

#[cfg(not(feature = "mac-app-store"))]
fn paste_images(images: Vec<ClipboardImage>, destination: &Dir) -> Result<PasteResult, String> {
    use std::io::Write;
    let mut result = PasteResult::default();
    let mut invalid = false;
    for image in images {
        let bytes = if image.tiff {
            macos_window::clipboard_bitmap_png(&image.data, MAX_CLIPBOARD_BYTES)
        } else {
            Some(image.data)
        };
        let Some(bytes) = bytes.filter(|data| !data.is_empty()) else {
            result.skipped += 1;
            invalid = true;
            continue;
        };
        let name = OsStr::new(&image.name);
        if stage_copy(destination, name, false, |staging| {
            let mut options = OpenOptions::new();
            options.create_new(true).write(true);
            staging.open_with(name, &options)?.write_all(&bytes)
        })
        .is_ok()
        {
            result.added += 1;
        } else {
            result.skipped += 1;
        }
    }
    if result.added == 0 && invalid {
        return Err(INVALID_IMAGE.into());
    }
    Ok(result)
}

#[cfg(not(feature = "mac-app-store"))]
fn clipboard_path(value: &NSString) -> Option<PathBuf> {
    let url = NSURL::URLWithString(value)?;
    if !url.isFileURL() {
        return None;
    }
    // Finder can publish file reference URLs instead of paths.
    let path = PathBuf::from(url.filePathURL()?.path()?.to_string());
    path.is_absolute().then_some(path)
}

#[cfg(not(feature = "mac-app-store"))]
const MAX_PASTE_ENTRIES: usize = 10_000;
#[cfg(not(feature = "mac-app-store"))]
const MAX_PASTE_BYTES: u64 = 512 * 1024 * 1024;

#[cfg(not(feature = "mac-app-store"))]
struct CopyQuota {
    remaining_entries: usize,
    remaining_bytes: u64,
}

#[cfg(not(feature = "mac-app-store"))]
fn copy_into(source: &Path, destination: &Dir, destination_path: &Path) -> io::Result<()> {
    let name = source.file_name().ok_or(ErrorKind::InvalidInput)?;
    let parent = Dir::open_ambient_dir(
        source.parent().ok_or(ErrorKind::InvalidInput)?,
        ambient_authority(),
    )?;
    let metadata = parent.symlink_metadata(name)?;
    if name.eq_ignore_ascii_case(".git")
        || (metadata.is_dir() && destination_path.starts_with(source.canonicalize()?))
    {
        return Err(ErrorKind::InvalidInput.into());
    }
    stage_copy(destination, name, metadata.is_dir(), |staging| {
        let mut quota = CopyQuota {
            remaining_entries: MAX_PASTE_ENTRIES,
            remaining_bytes: MAX_PASTE_BYTES,
        };
        copy_entry(&parent, staging, name, 0, &mut quota)
    })
}

#[cfg(not(feature = "mac-app-store"))]
fn stage_copy(
    destination: &Dir,
    name: &OsStr,
    directory: bool,
    write: impl FnOnce(&Dir) -> io::Result<()>,
) -> io::Result<()> {
    let temporary = format!(".nodal-copy-{}", Uuid::new_v4());
    destination.create_dir(&temporary)?;
    let staging = destination.open_dir_nofollow(&temporary)?;
    let result = (|| {
        write(&staging)?;
        for attempt in 0..1000 {
            let candidate = copy_name(name, directory, attempt);
            match rustix::fs::renameat_with(
                &staging,
                name,
                destination,
                candidate,
                rustix::fs::RenameFlags::NOREPLACE,
            ) {
                Ok(()) => return Ok(()),
                Err(rustix::io::Errno::EXIST) => {}
                Err(error) => return Err(error.into()),
            }
        }
        Err(ErrorKind::AlreadyExists.into())
    })();
    let _ = staging.remove_open_dir_all();
    result
}

#[cfg(not(feature = "mac-app-store"))]
fn copy_entry(
    source: &Dir,
    destination: &Dir,
    name: &OsStr,
    depth: usize,
    quota: &mut CopyQuota,
) -> io::Result<()> {
    if depth > 128 || name.eq_ignore_ascii_case(".git") {
        return Err(ErrorKind::InvalidInput.into());
    }
    if quota.remaining_entries == 0 {
        return Err(ErrorKind::FileTooLarge.into());
    }
    quota.remaining_entries -= 1;
    let metadata = source.symlink_metadata(name)?;
    if metadata.is_dir() {
        let folder = source.open_dir_nofollow(name)?;
        destination.create_dir(name)?;
        let output = destination.open_dir_nofollow(name)?;
        for entry in folder.entries()? {
            copy_entry(&folder, &output, &entry?.file_name(), depth + 1, quota)?;
        }
    } else if metadata.is_file() {
        let reader = source.open_with(
            name,
            OpenOptions::new()
                .read(true)
                .follow(FollowSymlinks::No)
                .custom_flags(rustix::fs::OFlags::NONBLOCK.bits().cast_signed()),
        )?;
        let opened = reader.metadata()?;
        if !opened.is_file() {
            return Err(ErrorKind::InvalidInput.into());
        }
        if opened.len() > quota.remaining_bytes {
            return Err(ErrorKind::FileTooLarge.into());
        }
        let mut writer =
            destination.open_with(name, OpenOptions::new().write(true).create_new(true))?;
        let mut limited = io::Read::take(reader, quota.remaining_bytes.saturating_add(1));
        let copied = io::copy(&mut limited, &mut writer)?;
        if copied > quota.remaining_bytes {
            return Err(ErrorKind::FileTooLarge.into());
        }
        quota.remaining_bytes -= copied;
        writer.set_permissions(cap_std::fs::Permissions::from_mode(
            opened.permissions().mode() & 0o777,
        ))?;
    } else if metadata.is_symlink() {
        destination.symlink_contents(source.read_link_contents(name)?, name)?;
    } else {
        return Err(ErrorKind::InvalidInput.into());
    }
    Ok(())
}

#[cfg(not(feature = "mac-app-store"))]
fn copy_name(name: &OsStr, directory: bool, attempt: usize) -> OsString {
    if attempt == 0 {
        return name.to_owned();
    }
    let path = Path::new(name);
    let mut result = if directory {
        name
    } else {
        path.file_stem().unwrap_or(name)
    }
    .to_owned();
    if attempt == 1 {
        result.push(" copy");
    } else {
        result.push(format!(" copy {attempt}"));
    }
    if let Some(extension) = path.extension().filter(|_| !directory) {
        result.push(".");
        result.push(extension);
    }
    result
}

#[cfg(all(test, not(feature = "mac-app-store")))]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn reveals_local_entries_and_uses_the_containing_folder_for_missing_files() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().canonicalize().unwrap();
        fs::create_dir(root.join("src")).unwrap();
        fs::write(root.join("src/report.go"), "package report").unwrap();
        let locate = |path, action| {
            let (directory, _) = Repository::open_directory(&root, None).unwrap();
            LocatedItem::locate(root.clone(), directory, path, action)
        };
        let file = locate("src/report.go", FinderAction::Reveal).unwrap();
        assert_eq!(file.relative, Path::new("src/report.go"));
        assert!(!file.is_directory);
        let folder = locate("src/old/report.go", FinderAction::Reveal).unwrap();
        assert_eq!(folder.relative, Path::new("src"));
        assert!(folder.is_directory);
        assert!(locate("src/old/report.go", FinderAction::Copy).is_err());
        assert!(locate("../somewhere", FinderAction::Reveal).is_err());
    }

    #[test]
    fn docs_import_requires_an_exact_directory_and_keeps_the_source() {
        let sandbox = tempfile::tempdir().unwrap();
        let base = sandbox.path().canonicalize().unwrap();
        let root = base.join("文档");
        let folder = root.join("资料/图片");
        fs::create_dir_all(&folder).unwrap();
        fs::write(root.join("文件.md"), "original").unwrap();
        std::os::unix::fs::symlink(&base, root.join("link")).unwrap();
        let target = |relative: &str| {
            let (repo, _) = Repository::open_directory(&root, None).unwrap();
            LocatedItem::folder(root.clone(), repo, relative.into())
        };
        for bad in ["missing", "文件.md", "link"] {
            assert!(target(bad).is_err());
        }
        let source = base.join("外部.md");
        fs::write(&source, "keep").unwrap();
        let destination = target("资料/图片").unwrap();
        let result = destination
            .paste(PasteSources::Files(vec![source.clone(), root.clone()]))
            .unwrap();
        assert_eq!((result.added, result.skipped), (1, 1));
        assert_eq!(fs::read(folder.join("外部.md")).unwrap(), b"keep");
        assert_eq!(fs::read(&source).unwrap(), b"keep");
        let png = include_bytes!("../../icons/icon.png");
        let image = || ClipboardImage {
            name: "Pasted Image.png".into(),
            tiff: false,
            data: png.to_vec(),
        };
        let pasted = target("")
            .unwrap()
            .paste(PasteSources::Images(vec![image(), image()]))
            .unwrap();
        assert_eq!((pasted.added, pasted.skipped), (2, 0));
        for name in ["Pasted Image.png", "Pasted Image copy.png"] {
            assert_eq!(fs::read(root.join(name)).unwrap(), png);
        }
    }

    #[test]
    fn resolves_native_file_references_from_the_clipboard() {
        let sandbox = tempfile::tempdir().unwrap();
        let path = sandbox.path().canonicalize().unwrap();
        let file =
            NSURL::fileURLWithPath_isDirectory(&NSString::from_str(path.to_str().unwrap()), true);
        let reference = file.fileReferenceURL().unwrap();
        assert_eq!(
            clipboard_path(&reference.absoluteString().unwrap()),
            Some(path)
        );
        assert!(clipboard_path(ns_string!("https://example.invalid/file")).is_none());
    }

    #[test]
    fn saves_pasteboard_images_in_the_target_folder_without_overwriting() {
        use objc2_app_kit::NSBitmapImageRep;
        use objc2_foundation::NSData;
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().canonicalize().unwrap();
        let folder = root.join("assets");
        fs::create_dir(&folder).unwrap();
        let (directory, _) = Repository::open_directory(&root, None).unwrap();
        let target = LocatedItem::locate(root, directory, "assets", FinderAction::Paste).unwrap();
        let png = include_bytes!("../../icons/icon.png");
        let bitmap = NSBitmapImageRep::imageRepWithData(&NSData::with_bytes(png)).unwrap();
        let tiff = bitmap.TIFFRepresentation().unwrap();
        let first = NSPasteboardItem::new();
        assert!(first.setData_forType(&tiff, ns_string!("public.tiff")));
        assert!(first.setData_forType(&NSData::with_bytes(png), ns_string!("public.png")));
        let second = NSPasteboardItem::new();
        assert!(second.setData_forType(&tiff, ns_string!("public.tiff")));
        let items = NSArray::from_slice(&[&*first, &*second]);
        let PasteSources::Images(preview) = paste_sources(&items, true).unwrap() else {
            panic!()
        };
        assert_eq!(preview.len(), 2);
        assert_eq!(preview[0].name, "Pasted Image.png");
        assert!(preview[0].data.is_empty());
        assert!(file_urls(&items).unwrap().is_empty());
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);
        fs::write(folder.join("Pasted Image.png"), "existing").unwrap();
        let result = target.paste(paste_sources(&items, false).unwrap()).unwrap();
        assert_eq!((result.added, result.skipped), (2, 0));
        assert_eq!(
            fs::read(folder.join("Pasted Image.png")).unwrap(),
            b"existing"
        );
        assert_eq!(fs::read(folder.join("Pasted Image copy.png")).unwrap(), png);
        let converted = fs::read(folder.join("Pasted Image 2.png")).unwrap();
        assert!(converted.starts_with(b"\x89PNG\r\n\x1a\n"));
        let decoded = NSBitmapImageRep::imageRepWithData(&NSData::with_bytes(&converted)).unwrap();
        assert_eq!(decoded.pixelsWide(), bitmap.pixelsWide());
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 3);
    }

    #[test]
    fn prefers_file_urls_to_thumbnails_and_rejects_invalid_image_bytes() {
        use objc2_foundation::NSData;
        let item = NSPasteboardItem::new();
        let items = NSArray::from_slice(&[&*item]);
        assert!(item.setString_forType(ns_string!("text"), ns_string!("public.utf8-plain-text")));
        assert!(matches!(paste_sources(&items, false), Err(e) if e == CLIPBOARD_EMPTY));
        assert!(item.setData_forType(&NSData::with_bytes(b"invalid"), ns_string!("public.png")));
        assert!(matches!(paste_sources(&items, false), Err(e) if e == INVALID_IMAGE));
        assert!(item.setString_forType(
            ns_string!("file:///tmp/original.png"),
            ns_string!("public.file-url")
        ));
        assert!(
            matches!(paste_sources(&items, false), Ok(PasteSources::Files(paths)) if paths == [PathBuf::from("/tmp/original.png")])
        );
    }

    #[test]
    fn copies_native_drop_bytes_into_a_nested_folder_and_keeps_the_original() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().canonicalize().unwrap();
        let folder = root.join("src/assets");
        fs::create_dir_all(&folder).unwrap();
        let source = root.join("照片.png");
        let png = include_bytes!("../../icons/icon.png");
        fs::write(&source, png).unwrap();
        let action =
            serde_json::from_value(serde_json::json!({"drop": {"token": Uuid::new_v4()}})).unwrap();
        let (directory, _) = Repository::open_directory(&root, None).unwrap();
        let target = LocatedItem::locate(root, directory, "src/assets", action).unwrap();
        let result = target
            .paste(PasteSources::Files(vec![source.clone()]))
            .unwrap();
        assert_eq!(result.added, 1);
        assert_eq!(fs::read(folder.join("照片.png")).unwrap(), png);
        assert_eq!(fs::read(source).unwrap(), png);
    }

    #[test]
    fn pastes_without_overwriting_and_keeps_directory_symlinks_as_links() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().canonicalize().unwrap();
        let source = root.join("source");
        let destination = root.join("destination");
        fs::create_dir_all(source.join("nested")).unwrap();
        fs::create_dir(&destination).unwrap();
        let input = source.join("note.txt");
        fs::write(&input, "source note").unwrap();
        fs::write(destination.join("note.txt"), "existing note").unwrap();
        fs::write(source.join("nested").join("item.txt"), "nested item").unwrap();
        std::os::unix::fs::symlink(&input, source.join("note-link")).unwrap();
        let directory = Dir::open_ambient_dir(&destination, ambient_authority()).unwrap();

        copy_into(&input, &directory, &destination).unwrap();
        copy_into(&input, &directory, &destination).unwrap();
        copy_into(&source, &directory, &destination).unwrap();
        assert_eq!(
            fs::read_to_string(destination.join("note.txt")).unwrap(),
            "existing note"
        );
        assert_eq!(
            fs::read_to_string(destination.join("note copy.txt")).unwrap(),
            "source note"
        );
        assert_eq!(
            fs::read_to_string(destination.join("note copy 2.txt")).unwrap(),
            "source note"
        );
        assert_eq!(
            fs::read_to_string(destination.join("source/nested/item.txt")).unwrap(),
            "nested item"
        );
        assert_eq!(
            fs::read_link(destination.join("source/note-link")).unwrap(),
            input
        );
        let nested = source.join("nested");
        let inside = Dir::open_ambient_dir(&nested, ambient_authority()).unwrap();
        assert!(copy_into(&source, &inside, &nested).is_err());
        assert_eq!(fs::read_dir(destination).unwrap().count(), 4);
    }

    #[test]
    fn rejects_nested_git_directories_during_paste() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().canonicalize().unwrap();
        let source = root.join("repo-copy");
        let destination = root.join("destination");
        fs::create_dir_all(source.join("nested/.git")).unwrap();
        fs::write(source.join("nested/.git/HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::create_dir(&destination).unwrap();
        let directory = Dir::open_ambient_dir(&destination, ambient_authority()).unwrap();
        assert!(copy_into(&source, &directory, &destination).is_err());
    }
}
