//! Files explicitly handed to the app by the OS. Never accept a caller-supplied
//! absolute path or register the enclosing folder as a project.
use crate::text_file;
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{File, OpenOptions};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{State, WebviewWindow};
use uuid::Uuid;

const MAX_FILES: usize = 8;

#[derive(Default)]
pub(crate) struct PendingFiles(Mutex<Vec<PathBuf>>);

impl PendingFiles {
    fn enqueue(&self, paths: impl Iterator<Item = PathBuf>) {
        if let Ok(mut queue) = self.0.lock() {
            // Keep one overflow marker, even if multiple events precede startup.
            let remaining = (MAX_FILES + 1).saturating_sub(queue.len());
            queue.extend(paths.filter(|path| path.is_absolute()).take(remaining));
        }
    }

    #[cfg(target_os = "macos")]
    fn has_pending(&self) -> bool {
        self.0.lock().is_ok_and(|queue| !queue.is_empty())
    }

    fn drain(&self) -> Result<Vec<PathBuf>, String> {
        self.0
            .lock()
            .map(|mut queue| std::mem::take(&mut *queue))
            .map_err(|_| "access".into())
    }
}

pub(crate) fn startup_files() -> PendingFiles {
    let pending = PendingFiles::default();
    #[cfg(any(windows, target_os = "linux"))]
    pending.enqueue(std::env::args_os().skip(1).map(PathBuf::from));
    pending
}

#[cfg(target_os = "macos")]
pub(crate) fn opened(app: &tauri::AppHandle, urls: &[tauri::Url]) {
    use tauri::Manager;
    app.state::<PendingFiles>()
        .enqueue(urls.iter().filter_map(|url| url.to_file_path().ok()));
    notify_pending(app);
}

// The initial drain can be denied until StoreKit finishes verification.
#[cfg(target_os = "macos")]
pub(crate) fn notify_pending(app: &tauri::AppHandle) {
    use tauri::{Emitter, EventTarget, Manager};
    if app.state::<PendingFiles>().has_pending()
        && let Some(window) = app.get_webview_window("main")
    {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        let _ = window.emit_to(EventTarget::webview("main"), "code-review:open-files", ());
    }
}

#[derive(Serialize)]
pub(crate) struct SystemFile {
    path: String,
    text: Option<String>,
    bytes: Option<usize>,
    error: Option<String>,
}

fn read_selected(path: &Path) -> Result<(String, usize), String> {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| part.as_os_str().eq_ignore_ascii_case(".git"))
    {
        return Err("access".into());
    }
    // A sandboxed Open With grant need not allow opening the parent directory.
    if path.to_str().is_none() || !path.symlink_metadata().is_ok_and(|meta| meta.is_file()) {
        return Err("access".into());
    }
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NONBLOCK.bits().cast_signed());
    }
    let file = File::open_ambient_with(path, &options, cap_std::ambient_authority())
        .map_err(|_| "access")?;
    let meta = file.metadata().map_err(|_| "access")?;
    let bytes = text_file::read_open_bytes(file, &meta, text_file::MAX_TEXT)?;
    let raw = std::str::from_utf8(&bytes).map_err(|_| "encoding")?;
    Ok((text_file::normalize(raw), bytes.len()))
}

fn open_selected(paths: Vec<PathBuf>) -> Result<Vec<SystemFile>, String> {
    if paths.len() > MAX_FILES {
        return Err("limit".into());
    }
    Ok(paths
        .into_iter()
        .map(|path| {
            let (text, bytes, error) = match read_selected(&path) {
                Ok((value, size)) => (Some(value), Some(size), None),
                Err(reason) => (None, None, Some(reason)),
            };
            SystemFile {
                path: path.to_string_lossy().into_owned(),
                text,
                bytes,
                error,
            }
        })
        .collect())
}

#[tauri::command]
pub(crate) async fn take_system_files(
    window: WebviewWindow,
    pending: State<'_, PendingFiles>,
    token: Option<Uuid>,
) -> Result<Vec<SystemFile>, String> {
    if window.label() != "main" {
        return Err("access".into());
    }
    let paths = match token {
        None => pending.drain()?,
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        Some(token) => {
            use crate::terminal::remote_transfer::TransferState;
            use tauri::Manager;
            window
                .state::<TransferState>()
                .take_drop(token)
                .map_err(|_| "expired")?
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        Some(_) => return Err("access".into()),
    };
    tokio::task::spawn_blocking(move || open_selected(paths))
        .await
        .map_err(|_| "access")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn startup_and_later_opens_are_drained_once_and_bounded() {
        let pending = PendingFiles::default();
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("测试 file.ts");
        fs::write(&file, "\u{feff}const x = 1;\r\n").unwrap();
        pending.enqueue([PathBuf::from("--flag"), file.clone()].into_iter());
        pending.enqueue(std::iter::once(tmp.path().to_owned()));
        #[cfg(target_os = "macos")]
        assert!(pending.has_pending());
        let files = open_selected(pending.drain().unwrap()).unwrap();
        #[cfg(target_os = "macos")]
        assert!(!pending.has_pending());
        assert_eq!(files[0].text.as_deref(), Some("const x = 1;\n"));
        assert_eq!(files[0].bytes, Some("\u{feff}const x = 1;\r\n".len()));
        assert!(files[1].error.is_some());
        assert!(pending.drain().unwrap().is_empty());
        pending.enqueue(std::iter::repeat(file));
        assert!(matches!(open_selected(pending.drain().unwrap()), Err(e) if e == "limit"));
    }

    #[test]
    fn rejects_non_text_oversized_and_linked_files() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("script");
        fs::write(&path, b"a\0b").unwrap();
        assert_eq!(read_selected(&path).unwrap_err(), "encoding");
        fs::File::create(&path)
            .unwrap()
            .set_len(text_file::MAX_TEXT + 1)
            .unwrap();
        assert_eq!(read_selected(&path).unwrap_err(), "large");
        fs::write(&path, "hello").unwrap();
        #[cfg(unix)]
        {
            let link = tmp.path().join("link");
            std::os::unix::fs::symlink(&path, &link).unwrap();
            assert!(read_selected(&link).is_err());
        }
        fs::hard_link(&path, tmp.path().join("alias")).unwrap();
        assert_eq!(read_selected(&path).unwrap_err(), "access");
        assert!(read_selected(Path::new("relative")).is_err());
    }
}
