//! Native document folders. IPC carries opaque grant ids, never a trusted absolute path.
mod cache;
mod files;
pub(crate) mod links;
pub(crate) mod search;
mod snapshot;
mod tree;

use crate::code_view::files::{Repository, RootIdentity};
use notify::Watcher;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

pub(crate) fn trash_entry(dir: &cap_std::fs::Dir, root: &Path, path: &str) -> Result<(), String> {
    files::change(dir, root, path, None)
}

#[derive(Clone, Serialize, Deserialize)]
struct Grant {
    id: Uuid,
    path: PathBuf,
    identity: RootIdentity,
}

struct Session {
    id: Uuid,
    grant: Grant,
    revision: Arc<AtomicU64>,
    search: Arc<search::Index>,
    tree: Arc<Mutex<tree::Tree>>,
    watcher: Option<notify::RecommendedWatcher>,
    _repository: Repository,
}
impl Session {
    fn new(app: &AppHandle, grant: Grant, repository: Repository) -> Self {
        let revision = Arc::new(AtomicU64::new(0));
        let search = Arc::new(search::Index::default());
        let watcher = watch_folder(&grant.path, search.clone(), revision.clone());
        if watcher.is_some()
            && let Ok(dir) = repository.dir.try_clone()
        {
            let cache_path = app
                .path()
                .app_cache_dir()
                .ok()
                .and_then(|root| cache::folder(&root, &grant));
            if let Some(root) = &cache_path
                && let Ok(store) = storage(app)
                && let Some(pages) = snapshot::Snapshot::open(root, grant.id, &store)
            {
                let _ = search.pages.set(pages);
            }
            search.start(dir, cache_path);
        }
        Self {
            id: Uuid::new_v4(),
            grant,
            revision,
            search,
            tree: Arc::default(),
            watcher,
            _repository: repository,
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.search.stop();
    }
}
#[derive(Default)]
pub(crate) struct Workspace {
    current: Mutex<Option<Session>>,
    pending: Mutex<Pending>,
}

#[derive(Default)]
struct Pending {
    opened: bool,
    prepared: Option<Session>,
}
impl Pending {
    fn take(&mut self, grant: &Grant) -> Option<Session> {
        self.opened = true;
        self.prepared.take().filter(|s| {
            s.grant.id == grant.id
                && s.grant.path == grant.path
                && s.grant.identity == grant.identity
                && s.watcher.is_some()
        })
    }
}

// Start the same watcher and verified scan while the webview is loading. A
// saved folder alone is not an opt-in: closing Docs clears the restart hint.
// No handles or paths are exposed until docs_open revalidates the grant.
pub(crate) fn prepare_restart(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(grant) = restart_grant(&app) else {
            return;
        };
        let Ok((repo, _)) = Repository::open_directory(&grant.path, Some(&grant.identity)) else {
            return;
        };
        let state = app.state::<Workspace>();
        let Ok(mut pending) = state.pending.lock() else {
            return;
        };
        if pending.opened {
            return;
        }
        pending.prepared = Some(Session::new(&app, grant, repo));
        drop(pending);
        // A deep link or a different renderer preference can supersede restoration.
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(15)).await;
            if let Ok(mut pending) = app.state::<Workspace>().pending.lock() {
                pending.prepared = None;
            }
        });
    });
}

fn restart_grant(app: &AppHandle) -> Option<Grant> {
    let dir = cap_std::fs::Dir::open_ambient_dir(storage(app).ok()?, cap_std::ambient_authority())
        .ok()?;
    let id: Uuid = serde_json::from_slice(&snapshot::read_file(&dir, "resume.json", 64)?).ok()?;
    catalog(app)
        .ok()?
        .into_iter()
        .next()
        .filter(|grant| grant.id == id && !protected_root(&grant.path))
}

fn protected_root(path: &Path) -> bool {
    path.components().any(|part| {
        let name = part.as_os_str();
        name.eq_ignore_ascii_case(".git") || name.to_str().is_some_and(files::internal_name)
    })
}

fn storage(app: &AppHandle) -> Result<PathBuf, String> {
    let path = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "access")?
        .join("docs");
    std::fs::create_dir_all(&path).map_err(|_| "access")?;
    Ok(path)
}

fn private_write(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let mut f =
        tempfile::NamedTempFile::new_in(path.parent().ok_or("write")?).map_err(|_| "write")?;
    serde_json::to_writer(&mut f, value).map_err(|_| "write")?;
    f.as_file().sync_all().map_err(|_| "write")?;
    f.persist(path).map_err(|_| "write")?;
    Ok(())
}

fn catalog(app: &AppHandle) -> Result<Vec<Grant>, String> {
    let path = storage(app)?.join("folders.json");
    match std::fs::read(path) {
        Ok(data) => serde_json::from_slice(&data).map_err(|_| "access".into()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(_) => Err("access".into()),
    }
}

fn git_info(path: &Path) -> Option<Value> {
    let repo = git2::Repository::discover(path).ok()?;
    let root = repo.workdir()?.canonicalize().ok()?;
    let relative = path.strip_prefix(&root).ok()?;
    let branch = repo
        .head()
        .ok()
        .and_then(|head| head.shorthand().ok().map(str::to_owned));
    Some(json!({"root":root,"relative":relative,"branch":branch}))
}
fn describe(grant: &Grant) -> Value {
    json!({"key":grant.id,"path":grant.path,"git":git_info(&grant.path)})
}

#[tauri::command]
pub(crate) async fn docs_folders(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(Value::Array(catalog(&app)?.iter().map(describe).collect()))
    })
    .await
    .map_err(|_| "access")?
}

fn watch_folder(
    path: &Path,
    index: Arc<search::Index>,
    event: Arc<AtomicU64>,
) -> Option<notify::RecommendedWatcher> {
    let base = path.to_path_buf();
    notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        match result {
            Ok(e) if e.kind.is_access() && !e.need_rescan() => return,
            Ok(e) if !e.need_rescan() && !e.paths.is_empty() => {
                for change in e.paths {
                    let relative = change
                        .strip_prefix(&base)
                        .ok()
                        .and_then(Path::to_str)
                        .map(|p| p.replace('\\', "/"));
                    if relative
                        .as_deref()
                        .is_some_and(|p| p.split('/').any(files::internal_name))
                    {
                        continue;
                    }
                    index.invalidate(relative.as_deref());
                }
            }
            _ => index.invalidate(None),
        }
        event.fetch_add(1, Ordering::Release);
    })
    .and_then(|mut w| {
        w.watch(path, notify::RecursiveMode::Recursive)?;
        Ok(w)
    })
    .ok()
}
#[tauri::command]
pub(crate) async fn docs_open(
    app: AppHandle,
    key: Option<Uuid>,
    new_document: bool,
) -> Result<Option<Value>, String> {
    let mut name = None;
    let selected = if key.is_some() {
        None
    } else {
        let mut initial = None;
        if new_document {
            use tauri_plugin_dialog::DialogExt;
            let picker = app.clone();
            let file = tauri::async_runtime::spawn_blocking(move || {
                picker
                    .dialog()
                    .file()
                    .set_title("New document / 新建文档")
                    .set_file_name("Untitled.md")
                    .blocking_save_file()
            })
            .await
            .map_err(|_| "access")?;
            let Some(file) = file else { return Ok(None) };
            let path = file.into_path().map_err(|_| "invalid")?;
            name = Some(
                path.file_name()
                    .and_then(|n| n.to_str())
                    .ok_or("invalid")?
                    .to_owned(),
            );
            initial = path.parent().map(Path::to_owned);
        }
        // A file picker grants one file, never its entire parent. Ask for the actual folder.
        let picked = crate::file_access::pick_workspace_path_from(
            app.clone(),
            crate::file_access::SelectionKind::DocsFolder,
            initial.clone(),
        )
        .await?;
        let Some(path) = picked else { return Ok(None) };
        let root = PathBuf::from(path).canonicalize().map_err(|_| "access")?;
        if initial.is_some_and(|p| p.canonicalize().ok().as_ref() != Some(&root)) {
            return Err("invalid".into());
        }
        Some(root)
    };
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Workspace>();
        let mut slot = state.current.lock().map_err(|_| "access")?;
        let mut all = catalog(&app)?;
        let saved = all.iter().find(|g| Some(g.id) == key);
        let path = selected
            .or_else(|| saved.map(|g| g.path.clone()))
            .ok_or("access")?;
        if protected_root(&path) {
            return Err("invalid".into());
        }
        let (repository, identity) =
            Repository::open_directory(&path, saved.map(|g| &g.identity)).map_err(|_| "access")?;
        let grant = all
            .iter()
            .find(|g| g.path == path && g.identity == identity)
            .cloned()
            .unwrap_or_else(|| Grant {
                id: Uuid::new_v4(),
                path: path.clone(),
                identity,
            });
        all.retain(|g| g.path != path);
        all.insert(0, grant.clone());

        private_write(&storage(&app)?.join("folders.json"), &all)?;
        let _ = private_write(&storage(&app)?.join("resume.json"), &grant.id);
        let prepared = state.pending.lock().map_err(|_| "access")?.take(&grant);
        let session = prepared.unwrap_or_else(|| Session::new(&app, grant, repository));
        let mut result = describe(&session.grant);
        result["id"] = json!(session.id);
        result["name"] = json!(name);
        result["watching"] = json!(session.watcher.is_some());
        *slot = Some(session);
        Ok(Some(result))
    })
    .await
    .map_err(|_| "access")?
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Action {
    List {
        offset: usize,
        #[serde(default, rename = "selectionEnd")]
        selection_end: Option<usize>,
        expanded: Vec<String>,
        #[serde(default = "default_true", rename = "compactFolders")]
        compact_folders: bool,
        #[serde(default, rename = "showHidden")]
        show_hidden: bool,
        #[serde(default, rename = "sortOrder")]
        sort_order: files::SortOrder,
    },
    Read,
    PreviewText,
    Media,
    OpenPdf,
    OpenExternal,
    Reveal,
    CopyFinder,
    TerminalDirectory,
    Revision,
    Close,
    Mkdir,
    CreateFile {
        text: String,
    },
    CopyEntry {
        #[serde(rename = "targetDir")]
        target_dir: String,
        #[serde(default)]
        duplicate: bool,
    },
    PasteFinder {
        #[serde(rename = "clipboardChangeCount")]
        clipboard_change_count: Option<isize>,
    },
    DropFinder {
        token: Uuid,
    },
    Trash,
    Move {
        target: String,
    },
    Save {
        text: String,
        version: Option<String>,
    },
    Drafts,
    Draft {
        text: Option<String>,
        version: String,
    },
    #[cfg(not(feature = "mac-app-store"))]
    ProposalBaseline {
        project: String,
    },
    CopyTo {
        key: Uuid,
        text: String,
        repository: Option<String>,
    },
}

fn drafts(app: &AppHandle, grant: Uuid, path: &str, action: Action) -> Result<Value, String> {
    let folder = storage(app)?.join(grant.to_string());
    std::fs::create_dir_all(&folder).map_err(|_| "write")?;
    if let Action::Draft { text, version } = action {
        use sha2::{Digest, Sha256};
        let p = folder.join(format!("{:x}.json", Sha256::digest(path.as_bytes())));
        if let Some(text) = text {
            private_write(&p, &json!({"path":path,"text":text,"version":version}))?;
        } else if p.exists() {
            std::fs::remove_file(p).map_err(|_| "write")?;
        }
        return Ok(Value::Null);
    }
    let mut drafts = vec![];
    for entry in std::fs::read_dir(folder).map_err(|_| "access")?.flatten() {
        if entry.path().extension().is_some_and(|e| e == "json")
            && entry.file_type().is_ok_and(|f| f.is_file())
        {
            let bytes = std::fs::read(entry.path()).map_err(|_| "access")?;
            drafts.push(serde_json::from_slice::<Value>(&bytes).map_err(|_| "access")?);
        }
    }
    Ok(Value::Array(drafts))
}
#[cfg(not(feature = "mac-app-store"))]
pub(crate) fn lead_document(
    app: &AppHandle,
    folder: &str,
    path: &str,
) -> Result<(PathBuf, String, String), String> {
    let state = app.state::<Workspace>();
    let slot = state.current.lock().map_err(|_| "access")?;
    let grant = &slot
        .as_ref()
        .filter(|s| s.grant.id.to_string() == folder)
        .ok_or("access")?
        .grant;
    let (repo, _) =
        Repository::open_directory(&grant.path, Some(&grant.identity)).map_err(|_| "access")?;
    let doc = files::read(&repo.dir, path)?;
    Ok((grant.path.join(files::valid(path)?), doc.text, doc.version))
}

fn open_pdf(dir: &cap_std::fs::Dir, root: &std::path::Path, path: &str) -> Result<(), String> {
    if !path.to_ascii_lowercase().ends_with(".pdf") {
        return Err("invalid".into());
    }
    files::media(dir, path)?;
    crate::code_view::files::open_in_default_editor(&root.join(path)).map_err(|_| "media".into())
}

async fn finder_action(
    app: &AppHandle,
    id: Uuid,
    path: &str,
    action: Action,
) -> Result<Value, String> {
    let (full, is_dir) = {
        let state = app.state::<Workspace>();
        let slot = state.current.lock().map_err(|_| "access")?;
        let s = slot.as_ref().filter(|s| s.id == id).ok_or("access")?;
        let (repo, _) = Repository::open_directory(&s.grant.path, Some(&s.grant.identity))
            .map_err(|_| "access")?;
        if path.is_empty() {
            (s.grant.path.clone(), true)
        } else {
            let rel = files::valid(path)?;
            let meta = repo.dir.symlink_metadata(&rel).map_err(|_| "missing")?;
            let full = s.grant.path.join(&rel);
            if full.canonicalize().map_err(|_| "missing")? != full {
                return Err("invalid".into());
            }
            (full, meta.is_dir())
        }
    };
    if matches!(action, Action::CopyFinder) {
        #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
        {
            crate::code_view::finder::copy_to_clipboard(app, &full, is_dir).await?;
            return Ok(Value::Null);
        }
        #[cfg(not(all(target_os = "macos", not(feature = "mac-app-store"))))]
        return Err("access".into());
    }
    #[cfg(target_os = "macos")]
    {
        crate::code_view::finder::reveal(app, &full, is_dir).await?;
        Ok(Value::Null)
    }
    #[cfg(target_os = "windows")]
    {
        let target = full;
        tauri::async_runtime::spawn_blocking(move || {
            let mut cmd = std::process::Command::new("explorer.exe");
            if is_dir {
                cmd.arg(&target);
            } else {
                cmd.arg("/select,").arg(&target);
            }
            cmd.spawn().map_err(|_| "access".to_owned())?;
            Ok::<(), String>(())
        })
        .await
        .map_err(|_| "access")??;
        Ok(Value::Null)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let target = if is_dir {
            full
        } else {
            full.parent().unwrap_or(&full).to_path_buf()
        };
        crate::code_view::files::open_in_default_editor(&target).map_err(|_| "access")?;
        Ok(Value::Null)
    }
}

#[cfg_attr(
    not(all(target_os = "macos", not(feature = "mac-app-store"))),
    allow(clippy::unused_async)
)]
async fn paste_finder_action(
    app: &AppHandle,
    id: Uuid,
    path: &str,
    token: Option<Uuid>,
    change_count: Option<isize>,
) -> Result<Value, String> {
    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    {
        use crate::code_view::finder::{FinderAction, LocatedItem};
        let (item, search, revision) = {
            let state = app.state::<Workspace>();
            let slot = state.current.lock().map_err(|_| "access")?;
            let s = slot.as_ref().filter(|s| s.id == id).ok_or("access")?;
            let (repo, _) = Repository::open_directory(&s.grant.path, Some(&s.grant.identity))
                .map_err(|_| "access")?;
            let rel = files::valid_directory(path)?;
            let item =
                LocatedItem::folder(s.grant.path.clone(), repo, rel).map_err(|_| "missing")?;
            (item, s.search.clone(), s.revision.clone())
        };
        let action = token.map_or(FinderAction::Paste, |token| FinderAction::Drop { token });
        let result = item.act(app, action, change_count).await?;
        search.invalidate(None);
        revision.fetch_add(1, Ordering::Release);
        Ok(json!(result))
    }
    #[cfg(not(all(target_os = "macos", not(feature = "mac-app-store"))))]
    {
        let _ = (app, id, path, token, change_count);
        Err("unavailable".into())
    }
}

fn open_external_file(dir: &cap_std::fs::Dir, root: &Path, path: &str) -> Result<(), String> {
    let rel = files::valid(path)?;
    let meta = dir.symlink_metadata(&rel).map_err(|_| "missing")?;
    if !meta.is_file() {
        return Err("invalid".into());
    }
    let full = root.join(&rel);
    if full.canonicalize().map_err(|_| "missing")? != full {
        return Err("invalid".into());
    }
    crate::code_view::files::open_in_default_editor(&full).map_err(|_| "access".to_owned())
}

// Receive only the bitmap captured by the paste gesture. The renderer supplies
// the document path, never an absolute destination or an attachment filename.
#[tauri::command]
pub(crate) async fn docs_save_image(
    window: tauri::WebviewWindow,
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    if window.label() != "main" {
        return Err("access".into());
    }
    let (id, path, bytes) = files::images::request(request.headers(), request.body())?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Workspace>();
        let slot = state.current.lock().map_err(|_| "access")?;
        let s = slot.as_ref().filter(|s| s.id == id).ok_or("access")?;
        let (repo, _) = Repository::open_directory(&s.grant.path, Some(&s.grant.identity))
            .map_err(|_| "access")?;
        let image = files::images::save(&repo.dir, &s.grant.path, &path, &bytes)?;
        s.revision.fetch_add(1, Ordering::Release);
        Ok(image)
    })
    .await
    .map_err(|_| "write")?
}

#[allow(clippy::too_many_lines)]
#[tauri::command]
pub(crate) async fn docs_action(
    window: tauri::WebviewWindow,
    app: AppHandle,
    id: Uuid,
    path: String,
    action: Action,
) -> Result<Value, String> {
    if matches!(action, Action::Reveal | Action::CopyFinder) {
        return finder_action(&app, id, &path, action).await;
    }
    let import = match action {
        Action::PasteFinder {
            clipboard_change_count,
        } => Some((None, clipboard_change_count)),
        Action::DropFinder { token } => Some((Some(token), None)),
        _ => None,
    };
    if let Some((token, count)) = import {
        if window.label() != "main" {
            return Err("access".into());
        }
        return paste_finder_action(&app, id, &path, token, count).await;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Workspace>();
        let mut slot = state.current.lock().map_err(|_| "access")?;
        let s = slot.as_ref().filter(|s| s.id == id).ok_or("access")?;
        if matches!(action, Action::Close) {
            private_write(&storage(&app)?.join("resume.json"), &Value::Null)?;
            *slot = None;
            return Ok(Value::Null);
        }
        if matches!(action, Action::Revision) {
            return Ok(json!(s.revision.load(Ordering::Relaxed)));
        }
        if matches!(action, Action::Drafts | Action::Draft { .. }) {
            return drafts(&app, s.grant.id, &path, action);
        }
        if let Action::List {
            offset,
            selection_end,
            expanded,
            compact_folders,
            show_hidden,
            sort_order,
        } = action
        {
            let grant = s.grant.clone();
            let tree = s.tree.clone();
            let clock = s.revision.clone();
            let watching = s.watcher.is_some();
            drop(slot);
            let (repo, _) = Repository::open_directory(&grant.path, Some(&grant.identity))
                .map_err(|_| "access")?;
            let mut cache = tree.lock().map_err(|_| "access")?;
            let revision = clock.load(Ordering::Acquire);
            let result = cache.page(
                &repo.dir,
                revision,
                tree::Page {
                    offset,
                    selection_end,
                    unwatched: !watching,
                },
                &expanded,
                &path,
                files::ListOptions {
                    show_hidden,
                    compact_folders,
                    sort_order,
                },
            )?;
            if selection_end.is_some() && revision != clock.load(Ordering::Acquire) {
                return Err("selectionChanged".into());
            }
            return Ok(result);
        }
        let root = &s.grant.path;
        let (repo, _) =
            Repository::open_directory(root, Some(&s.grant.identity)).map_err(|_| "access")?;
        let dir = &repo.dir;
        match action {
            Action::TerminalDirectory => {
                let full = files::terminal_directory(dir, root, &path)?;
                return Ok(json!(full.to_str().ok_or("invalid")?));
            }
            Action::Read => return Ok(json!(files::read(dir, &path)?)),
            Action::PreviewText => return Ok(json!(files::preview_text(dir, &path)?)),
            Action::Media => return files::media(dir, &path),
            Action::OpenPdf => {
                open_pdf(dir, root, &path)?;
            }
            Action::OpenExternal => {
                open_external_file(dir, root, &path)?;
                return Ok(Value::Null);
            }
            #[cfg(not(feature = "mac-app-store"))]
            Action::ProposalBaseline { project } => {
                let relative = files::valid(&path)?;
                if !path.starts_with("Nodal-Plans/")
                    || relative.extension().is_none_or(|ext| ext != "md")
                {
                    return Err("invalid".into());
                }
                let absolute = root.join(relative);
                files::read(dir, &path)?;
                drop(slot);
                return Ok(json!(
                    crate::commands::agent_orchestrator_mcp::proposal_baseline(&project, &absolute)
                ));
            }
            Action::Mkdir => files::mkdir(dir, &path)?,
            Action::CreateFile { text } => files::create_file(dir, &path, &text)?,
            Action::CopyEntry {
                target_dir,
                duplicate,
            } => {
                let created = files::copy_entry(dir, root, &path, &target_dir, duplicate)?;
                s.search.invalidate(None);
                s.revision.fetch_add(1, Ordering::Release);
                return Ok(json!(created));
            }
            Action::Move { target } => {
                files::change(dir, root, &path, Some(&target))?;
                let _ = links::moved(&app, s.grant.id, &path, &target);
            }
            Action::Trash => files::change(dir, root, &path, None)?,
            Action::Save { text, version } => {
                let doc = files::save(dir, &path, &text, version.as_deref())?;
                s.search.invalidate(Some(&path));
                s.revision.fetch_add(1, Ordering::Release);
                return Ok(json!(doc));
            }
            Action::CopyTo {
                key,
                text,
                repository,
            } => {
                let target = catalog(&app)?
                    .into_iter()
                    .find(|g| g.id == key)
                    .ok_or("access")?;
                let (dest, _) = Repository::open_directory(&target.path, Some(&target.identity))
                    .map_err(|_| "access")?;
                let parent = files::valid(&path)?;
                let parent = parent.parent().ok_or("invalid")?;
                crate::code_view::files::open_nested_directory(&dest.dir, parent)
                    .map_err(|_| "invalid")?;
                let location = target.path.join(parent);
                if git_info(&location).and_then(|v| v["root"].as_str().map(str::to_owned))
                    != repository
                {
                    return Err("conflict".into());
                }
                files::save(&dest.dir, &path, &text, None)?;
            }
            _ => return Err("invalid".into()),
        }
        s.search.invalidate(None);
        s.revision.fetch_add(1, Ordering::Release);
        Ok(Value::Null)
    })
    .await
    .map_err(|_| "access")?
}

#[tauri::command]
pub(crate) async fn docs_review(
    app: AppHandle,
    id: Uuid,
) -> Result<crate::code_view::review::ProjectInfo, String> {
    let root = {
        let state = app.state::<Workspace>();
        let slot = state.current.lock().map_err(|_| "access")?;
        let s = slot.as_ref().filter(|s| s.id == id).ok_or("access")?;
        Repository::open_directory(&s.grant.path, Some(&s.grant.identity)).map_err(|_| "access")?;
        git_info(&s.grant.path)
            .and_then(|g| g["root"].as_str().map(PathBuf::from))
            .ok_or("access")?
    };
    let picked = crate::file_access::pick_workspace_path_from(
        app.clone(),
        crate::file_access::SelectionKind::CodeReviewFolder,
        Some(root.clone()),
    )
    .await?
    .ok_or("cancel")?;
    if Path::new(&picked).canonicalize().ok() != Some(root) {
        return Err("invalid".into());
    }
    crate::code_view::review::register_chosen_project(app, picked, None).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn finder_import_distinguishes_confirmed_paste_and_native_drop() {
        let decode = |args| serde_json::from_value::<Action>(args);
        assert!(matches!(
            decode(json!({"kind":"pasteFinder","clipboardChangeCount":42})),
            Ok(Action::PasteFinder {
                clipboard_change_count: Some(42)
            })
        ));
        assert!(matches!(
            decode(json!({"kind":"pasteFinder"})),
            Ok(Action::PasteFinder {
                clipboard_change_count: None
            })
        ));
        let expected = Uuid::new_v4();
        assert!(matches!(
            decode(json!({"kind":"dropFinder","token":expected})),
            Ok(Action::DropFinder { token }) if token == expected
        ));
        assert!(decode(json!({"kind":"dropFinder","token":null})).is_err());
        assert!(decode(json!({"kind":"dropFinder","paths":["note.md"]})).is_err());
    }

    #[test]
    fn repository_subfolder_save_leaves_index_and_originals_alone() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let repository = git2::Repository::init(root.join("work")).unwrap();
        let bare = git2::Repository::init_bare(root.join("remote.git")).unwrap();
        let mut remote = repository
            .remote("origin", bare.path().to_str().unwrap())
            .unwrap();
        std::fs::write(root.join("work/unrelated.txt"), "already staged").unwrap();
        let mut index = repository.index().unwrap();
        index.add_path(Path::new("unrelated.txt")).unwrap();
        index.write().unwrap();
        let folder = root.join("work/docs");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(root.join("personal.md"), "source").unwrap();
        let info = git_info(&folder).unwrap();
        assert_eq!(info["relative"], "docs");
        assert_eq!(info["root"], json!(root.join("work")));
        assert!(git_info(&root).is_none());
        let (granted, identity) = Repository::open_directory(&folder, None).unwrap();
        files::save(&granted.dir, "summary.md", "reviewed", None).unwrap();
        assert!(files::save(&granted.dir, "../out.md", "no", None).is_err());
        assert_eq!(
            repository
                .status_file(Path::new("docs/summary.md"))
                .unwrap(),
            git2::Status::WT_NEW
        );
        let staged = repository.index().unwrap();
        assert_eq!(staged.len(), 1);
        assert!(staged.get_path(Path::new("unrelated.txt"), 0).is_some());
        assert!(repository.head().is_err());
        assert!(bare.is_empty().unwrap());

        // Exercise a separate, explicit Git client. Docs never runs these commands.
        let mut selected = repository.index().unwrap();
        selected.clear().unwrap();
        selected.add_path(Path::new("docs/summary.md")).unwrap();
        let blob = repository.blob(b"reviewed").unwrap();
        let tree = repository
            .find_tree(selected.write_tree_to(&repository).unwrap())
            .unwrap();
        let author = git2::Signature::now("Docs fixture", "docs@example.invalid").unwrap();
        let commit = repository
            .commit(
                Some("refs/heads/docs"),
                &author,
                &author,
                "selected document",
                &tree,
                &[],
            )
            .unwrap();
        assert!(bare.is_empty().unwrap());
        remote
            .push(&["refs/heads/docs:refs/heads/docs"], None)
            .unwrap();
        let published = bare
            .find_reference("refs/heads/docs")
            .unwrap()
            .peel_to_commit()
            .unwrap();
        assert_eq!(published.id(), commit);
        let published_tree = published.tree().unwrap();
        assert_eq!(published_tree.len(), 1);
        assert_eq!(
            published_tree
                .get_path(Path::new("docs/summary.md"))
                .unwrap()
                .id(),
            blob
        );
        assert_eq!(
            std::fs::read_to_string(root.join("personal.md")).unwrap(),
            "source"
        );
        drop(granted);
        std::fs::rename(&folder, root.join("old")).unwrap();
        std::fs::create_dir(&folder).unwrap();
        assert!(Repository::open_directory(&folder, Some(&identity)).is_err());
    }
    #[test]
    #[cfg(not(feature = "mac-app-store"))]
    fn prepared_session_is_single_use_and_bound_to_the_restored_grant() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().canonicalize().unwrap();
        let (_, identity) = Repository::open_directory(&path, None).unwrap();
        let grant = Grant {
            id: Uuid::new_v4(),
            path,
            identity,
        };
        let make = || Pending {
            opened: false,
            prepared: Some(Session {
                id: Uuid::new_v4(),
                grant: grant.clone(),
                revision: Arc::default(),
                search: Arc::default(),
                tree: Arc::default(),
                watcher: Some(notify::recommended_watcher(|_| {}).unwrap()),
                _repository: Repository::open_directory(&grant.path, Some(&grant.identity))
                    .unwrap()
                    .0,
            }),
        };
        let mut pending = make();
        assert!(pending.take(&grant).is_some());
        assert!(pending.opened);
        assert!(pending.take(&grant).is_none());
        let mut another = grant.clone();
        another.id = Uuid::new_v4();
        let mut pending = make();
        assert!(pending.take(&another).is_none());
        assert!(pending.take(&grant).is_none());
        another = grant.clone();
        another.path.push("other");
        assert!(make().take(&another).is_none());
        let mut pending = make();
        pending.prepared.as_mut().unwrap().watcher = None;
        assert!(pending.take(&grant).is_none());
    }
}
