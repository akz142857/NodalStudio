//! Native user selection, with operation-scoped and session-scoped persistent access for MAS.
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};
use tauri_plugin_dialog::DialogExt;

static SELECTED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);
static SELECTED_SYNC_PATHS: LazyLock<Mutex<HashSet<(SelectionKind, String)>>> =
    LazyLock::new(Default::default);

/// Normalizes a path to align with Swift's `canonicalizePath` (e.g. `/var` -> `/private/var`),
/// resolving symlinks for existing paths or for the deepest existing ancestor.
pub fn normalize_path(path: &Path) -> PathBuf {
    if let Ok(canonical) = std::fs::canonicalize(path) {
        return canonical;
    }
    let mut tail = Vec::new();
    let mut cursor = path;
    while !cursor.exists() {
        let Some(name) = cursor.file_name() else {
            break;
        };
        let Some(parent) = cursor.parent() else {
            break;
        };
        if parent == cursor {
            break;
        }
        tail.push(name.to_os_string());
        cursor = parent;
    }
    let mut resolved = std::fs::canonicalize(cursor).unwrap_or_else(|_| cursor.to_path_buf());
    for part in tail.into_iter().rev() {
        resolved.push(part);
    }
    resolved
}

/// Returns `true` when `path` equals `root` or is a strict descendant of `root`.
pub fn is_same_or_descendant(path: &Path, root: &Path) -> bool {
    path.starts_with(root)
}

#[cfg(feature = "mac-app-store")]
fn has_selected_ancestor(selected: &HashSet<String>, normalized: &Path) -> bool {
    selected
        .iter()
        .any(|entry| is_same_or_descendant(normalized, &normalize_path(Path::new(entry))))
}

pub struct Access {
    #[cfg(feature = "mac-app-store")]
    _scope: Option<storekit_bridge::FileAccess>,
}
// Keep the same fallible API as the security-scoped MAS implementation.
#[cfg_attr(not(feature = "mac-app-store"), allow(clippy::unnecessary_wraps))]
pub fn access(path: &Path) -> Result<Access, String> {
    #[cfg(feature = "mac-app-store")]
    {
        let normalized = normalize_path(path);
        let normalized_str = normalized.to_str().ok_or("Invalid local path")?;
        let selected = SELECTED
            .lock()
            .map_err(|_| "File permissions unavailable")?;
        if has_selected_ancestor(&selected, &normalized) {
            return Ok(Access { _scope: None });
        }
        drop(selected);
        let scope = storekit_bridge::access_file(normalized_str).map_err(str::to_owned)?;
        Ok(Access {
            _scope: Some(scope),
        })
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        let _ = path;
        Ok(Access {})
    }
}

pub fn is_authorized(path: &Path) -> bool {
    #[cfg(feature = "mac-app-store")]
    {
        access(path).is_ok()
    }
    #[cfg(not(feature = "mac-app-store"))]
    {
        path.exists()
    }
}

#[cfg_attr(not(feature = "mac-app-store"), allow(clippy::unnecessary_wraps))]
pub fn remember(path: &Path) -> Result<(), String> {
    #[cfg(feature = "mac-app-store")]
    {
        let normalized = normalize_path(path);
        storekit_bridge::remember_file(normalized.to_str().ok_or("Invalid local path")?)
            .map_err(str::to_owned)?;
    }
    #[cfg(not(feature = "mac-app-store"))]
    let _ = path;
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SelectionKind {
    OpenSettings,
    SaveSettings,
    OpenBackup,
    SaveBackup,
    Repository,
    CodeReviewFolder,
    DocsFolder,
    #[cfg(all(target_os = "macos", not(feature = "code-syntax-only")))]
    CodeExtensionVsix,
    OpenSqlite,
    SqliteDirectory,
    ConnectionSyncFolder,
    OpenConnectionSync,
    CodeGraphScip,
    TerminalFolder,
    TerminalHomeFolder,
}

pub fn code_graph_scip_access(path: &Path) -> Result<Access, String> {
    if !path.is_absolute()
        || !SELECTED_SYNC_PATHS
            .lock()
            .map_err(|_| "File permissions unavailable")?
            .contains(&(
                SelectionKind::CodeGraphScip,
                path.to_string_lossy().into_owned(),
            ))
    {
        return Err("Choose the SCIP index file in the system picker.".into());
    }
    access(path)
}

pub fn connection_sync_access(path: &Path, kind: SelectionKind) -> Result<Access, String> {
    if !path.is_absolute()
        || !SELECTED_SYNC_PATHS
            .lock()
            .map_err(|_| "File permissions unavailable")?
            .contains(&(kind, path.to_string_lossy().into_owned()))
    {
        return Err("Choose the connection sync file or folder in the system picker.".into());
    }
    access(path)
}

#[tauri::command]
pub async fn pick_workspace_path(
    app: tauri::AppHandle,
    kind: SelectionKind,
) -> Result<Option<String>, String> {
    pick_workspace_path_from(app, kind, None).await
}

fn run_file_picker(
    picker: tauri_plugin_dialog::FileDialogBuilder<tauri::Wry>,
    kind: SelectionKind,
) -> Option<tauri_plugin_dialog::FilePath> {
    match kind {
        SelectionKind::OpenSqlite => picker
            .set_title("Choose SQLite database / 选择 SQLite 数据库")
            .blocking_pick_file(),
        SelectionKind::SqliteDirectory => picker
            .set_title("Allow SQLite WAL folder access / 授权 SQLite 所在文件夹")
            .blocking_pick_folder(),
        SelectionKind::DocsFolder => picker
            .set_title("Open documents folder / 打开文档文件夹")
            .blocking_pick_folder(),
        SelectionKind::CodeReviewFolder => picker
            .set_title("Open project folder / 打开项目文件夹")
            .blocking_pick_folder(),
        #[cfg(all(target_os = "macos", not(feature = "code-syntax-only")))]
        SelectionKind::CodeExtensionVsix => picker
            .set_title("Install from VSIX / 从 VSIX 安装")
            .add_filter("VS Code Extension", &["vsix"])
            .blocking_pick_file(),
        SelectionKind::Repository => picker
            .set_title("Choose repository folder")
            .blocking_pick_folder(),
        SelectionKind::OpenSettings => picker
            .add_filter("Settings JSON", &["json"])
            .blocking_pick_file(),
        SelectionKind::SaveSettings => picker
            .add_filter("Settings JSON", &["json"])
            .set_file_name("nodal-settings.json")
            .blocking_save_file(),
        SelectionKind::OpenBackup => picker
            .add_filter("Nodal model", &["nodalmodel"])
            .blocking_pick_file(),
        SelectionKind::SaveBackup => picker
            .add_filter("Nodal model", &["nodalmodel"])
            .set_file_name("model.nodalmodel")
            .blocking_save_file(),
        SelectionKind::ConnectionSyncFolder => picker
            .set_title("Choose a sync folder / 选择同步文件夹")
            .blocking_pick_folder(),
        SelectionKind::OpenConnectionSync => picker
            .set_title("Choose an encrypted connection file / 选择加密连接文件")
            .add_filter("Nodal connections", &["nodalconnections"])
            .blocking_pick_file(),
        SelectionKind::CodeGraphScip => picker
            .set_title("Choose SCIP code index / 选择 SCIP 代码索引")
            .add_filter("SCIP Index", &["scip"])
            .blocking_pick_file(),
        SelectionKind::TerminalFolder => picker
            .set_title("Choose terminal folder / 选择终端工作目录")
            .blocking_pick_folder(),
        SelectionKind::TerminalHomeFolder => picker
            .set_title("Authorize home folder for terminal (optional) / 授权本机家目录（可选）")
            .blocking_pick_folder(),
    }
}

pub(crate) async fn pick_workspace_path_from(
    app: tauri::AppHandle,
    kind: SelectionKind,
    initial_directory: Option<std::path::PathBuf>,
) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        let picker = app.dialog().file();
        let picker = if let Some(directory) = initial_directory.filter(|path| path.is_absolute()) {
            picker.set_directory(directory)
        } else {
            picker
        };
        let result = run_file_picker(picker, kind);
        result
            .map(|file| {
                let path = file
                    .into_path()
                    .map_err(|_| "Choose a local file or folder")?;
                if matches!(
                    kind,
                    SelectionKind::ConnectionSyncFolder
                        | SelectionKind::OpenConnectionSync
                        | SelectionKind::CodeGraphScip
                ) {
                    SELECTED_SYNC_PATHS
                        .lock()
                        .map_err(|_| "File permissions unavailable")?
                        .insert((kind, path.to_string_lossy().into_owned()));
                }
                if matches!(
                    kind,
                    SelectionKind::Repository
                        | SelectionKind::DocsFolder
                        | SelectionKind::CodeReviewFolder
                        | SelectionKind::OpenSqlite
                        | SelectionKind::SqliteDirectory
                        | SelectionKind::TerminalFolder
                        | SelectionKind::TerminalHomeFolder
                ) {
                    remember(&path)?;
                } else {
                    SELECTED
                        .lock()
                        .map_err(|_| "File permissions unavailable")?
                        .insert(normalize_path(&path).to_string_lossy().into_owned());
                }
                Ok(path.to_string_lossy().into_owned())
            })
            .transpose()
    })
    .await
    .map_err(|_| "Unable to open the system file picker".to_owned())?
}

pub async fn export_directory(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    if !crate::purchase::IS_MAS {
        return app
            .path()
            .download_dir()
            .map_err(|_| "The Downloads directory is unavailable.".into());
    }
    let app = app.clone();
    tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("Choose export folder / 选择导出文件夹")
            .blocking_pick_folder()
            .ok_or_else(|| "Export cancelled; no file was written.".to_owned())?
            .into_path()
            .map_err(|_| "Choose a local export folder.".to_owned())
    })
    .await
    .map_err(|_| "Unable to open the export folder picker.".to_owned())?
}

pub fn forget(path: &Path) -> Result<(), String> {
    let raw = path.to_string_lossy().into_owned();
    let normalized = normalize_path(path);
    let normalized_str = normalized.to_string_lossy().into_owned();
    {
        let mut selected = SELECTED
            .lock()
            .map_err(|_| "File permissions unavailable")?;
        selected.remove(&raw);
        selected.remove(&normalized_str);
    }
    #[cfg(feature = "mac-app-store")]
    storekit_bridge::forget_file(normalized.to_str().ok_or("Invalid local path")?)
        .map_err(str::to_owned)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn arbitrary_paths_do_not_acquire_mas_permission() {
        let path = std::env::temp_dir().join(format!("nodal-unselected-{}", uuid::Uuid::new_v4()));
        assert_eq!(access(&path).is_err(), crate::purchase::IS_MAS);
    }
    #[test]
    fn picker_modes_are_closed_and_cannot_request_arbitrary_operations() {
        for kind in [
            "openSettings",
            "saveSettings",
            "openBackup",
            "saveBackup",
            "repository",
            "codeGraphScip",
            "terminalFolder",
            "terminalHomeFolder",
        ] {
            assert!(serde_json::from_value::<SelectionKind>(serde_json::json!(kind)).is_ok());
        }
        assert!(serde_json::from_value::<SelectionKind>(serde_json::json!("shell")).is_err());
        let unselected = std::env::temp_dir().join("unselected-index.scip");
        assert!(code_graph_scip_access(&unselected).is_err());
    }
    #[cfg(unix)]
    #[test]
    fn normalize_and_descendant_block_symlink_escape_and_prefix_confusion() {
        let fixture = tempfile::tempdir().expect("tempdir");
        let root = fixture.path().join("workspace");
        let sub = root.join("nested").join("deep");
        let sibling = fixture.path().join("workspace-other");
        let outside = fixture.path().join("outside");
        std::fs::create_dir_all(&sub).expect("sub");
        std::fs::create_dir_all(&sibling).expect("sibling");
        std::fs::create_dir_all(&outside).expect("outside");

        let escape_link = root.join("escape");
        std::os::unix::fs::symlink(&outside, &escape_link).expect("symlink");

        let norm_root = normalize_path(&root);
        let norm_sub = normalize_path(&sub);
        let norm_future_sub = normalize_path(&sub.join("future-dir"));
        let norm_sibling = normalize_path(&sibling);
        let norm_escape = normalize_path(&escape_link);

        assert!(is_same_or_descendant(&norm_sub, &norm_root));
        assert!(is_same_or_descendant(&norm_future_sub, &norm_root));
        assert!(!is_same_or_descendant(&norm_sibling, &norm_root));
        assert!(!is_same_or_descendant(&norm_escape, &norm_root));
    }
}
