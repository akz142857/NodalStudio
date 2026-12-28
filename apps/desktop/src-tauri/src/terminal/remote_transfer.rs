//! File transfers use the authenticated terminal's SFTP subsystem. Local paths
//! enter through the system picker or a single-use native drop, never IPC.
mod copy;

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{
    AppHandle, Context, DragDropEvent, Emitter, EventTarget, Manager, State, WebviewWindow, Window,
    WindowEvent, Wry,
};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{Semaphore, watch};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::TerminalState;
use super::remote_files::RemotePathKind;
use super::ssh_channel::while_online;

const MAX_SELECTION: usize = 64;
const DROP_LIFETIME: Duration = Duration::from_secs(20);
static TRANSFERS: Semaphore = Semaphore::const_new(2);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Issue {
    Busy,
    Cancelled,
    Connection,
    Offline,
    Subsystem,
    DropExpired,
    InvalidPath,
    UnsupportedItem,
    Exists,
    Limit,
    Changed,
    Permission,
    NoSpace,
    Timeout,
    LocalIo,
    RemoteIo,
}

type Result<T> = std::result::Result<T, Issue>;

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Outcome {
    completed: usize,
    issue: Option<Issue>,
    item: Option<String>,
    residue: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_directory: Option<String>,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Progress {
    bytes: u64,
    items: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_directory: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ConflictPolicy {
    #[default]
    Fail,
    Rename,
    Overwrite,
    Skip,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Request {
    UploadFiles {
        directory: String,
        #[serde(default)]
        conflict_policy: ConflictPolicy,
    },
    UploadFolders {
        directory: String,
        #[serde(default)]
        conflict_policy: ConflictPolicy,
    },
    UploadDrop {
        directory: String,
        token: Uuid,
        #[serde(default)]
        rename_on_conflict: bool,
        #[serde(default)]
        conflict_policy: Option<ConflictPolicy>,
    },
    Download {
        path: String,
        expected: RemotePathKind,
    },
}

struct DropSelection {
    token: Uuid,
    paths: Vec<PathBuf>,
    created: Instant,
}

#[derive(Default)]
pub(crate) struct TransferState {
    dragging_files: AtomicBool,
    drop_selections: Mutex<VecDeque<DropSelection>>,
    jobs: Mutex<HashMap<Uuid, ActiveTransfer>>,
}

struct ActiveTransfer {
    id: Uuid,
    cancel: CancellationToken,
    pause_tx: watch::Sender<bool>,
}

struct Job<'a> {
    state: &'a TransferState,
    session_id: Uuid,
    cancel: CancellationToken,
    paused: watch::Receiver<bool>,
}

impl Drop for Job<'_> {
    fn drop(&mut self) {
        if let Ok(mut jobs) = self.state.jobs.lock() {
            jobs.remove(&self.session_id);
        }
    }
}

impl TransferState {
    fn register(&self, session_id: Uuid, id: Uuid) -> Result<Job<'_>> {
        let mut jobs = self.jobs.lock().map_err(|_| Issue::Busy)?;
        let std::collections::hash_map::Entry::Vacant(slot) = jobs.entry(session_id) else {
            return Err(Issue::Busy);
        };
        let cancel = CancellationToken::new();
        let (pause_tx, paused) = watch::channel(false);
        slot.insert(ActiveTransfer {
            id,
            cancel: cancel.clone(),
            pause_tx,
        });
        Ok(Job {
            state: self,
            session_id,
            cancel,
            paused,
        })
    }

    // A second native drop can arrive before the first IPC has consumed its
    // token. Keep a small, expiring queue shared by Code, local PTY and SFTP.
    fn register_drop(&self, paths: &[PathBuf]) -> Option<Uuid> {
        const MAX_PENDING: usize = 16;
        if paths.is_empty() || paths.len() > MAX_SELECTION {
            return None;
        }
        let mut queue = self.drop_selections.lock().ok()?;
        queue.retain(|drop| drop.created.elapsed() < DROP_LIFETIME);
        if queue.len() == MAX_PENDING {
            queue.pop_front();
        }
        let token = Uuid::new_v4();
        queue.push_back(DropSelection {
            token,
            paths: paths.to_vec(),
            created: Instant::now(),
        });
        Some(token)
    }

    pub(crate) fn take_drop(&self, token: Uuid) -> Result<Vec<PathBuf>> {
        let mut queue = self
            .drop_selections
            .lock()
            .map_err(|_| Issue::DropExpired)?;
        let index = queue
            .iter()
            .position(|drop| drop.token == token)
            .ok_or(Issue::DropExpired)?;
        queue
            .remove(index)
            .filter(|drop| drop.created.elapsed() < DROP_LIFETIME)
            .map(|drop| drop.paths)
            .ok_or(Issue::DropExpired)
    }
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum DropEvent {
    Over { x: f64, y: f64 },
    Drop { x: f64, y: f64, token: Option<Uuid> },
    Leave,
}

// `tauri.conf.json` keeps `dragDropEnabled: false` for Windows (WebView2). On
// macOS and Linux we enable native file drops for SFTP uploads; in-app drags
// (such as SQL identifiers) use Pointer Events so Wry's macOS drop handler does
// not intercept them.
pub(crate) fn enable_file_drop(mut context: Context<Wry>) -> Context<Wry> {
    if let Some(window) = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")
    {
        window.drag_drop_enabled = true;
    }
    context
}

pub(crate) fn on_window_event(window: &Window, event: &WindowEvent) {
    if window.label() != "main" {
        return;
    }
    let WindowEvent::DragDrop(event) = event else {
        return;
    };
    let state = window.state::<TransferState>();
    // Wry forwards AppKit points and GTK widget coordinates for these events.
    // They already match the WebView's viewport coordinates, including Retina.
    let event = match event {
        DragDropEvent::Enter { paths, position } => {
            state
                .dragging_files
                .store(!paths.is_empty(), Ordering::Relaxed);
            if paths.is_empty() {
                return;
            }
            DropEvent::Over {
                x: position.x,
                y: position.y,
            }
        }
        DragDropEvent::Over { position } if state.dragging_files.load(Ordering::Relaxed) => {
            DropEvent::Over {
                x: position.x,
                y: position.y,
            }
        }
        DragDropEvent::Drop { paths, position } => {
            state.dragging_files.store(false, Ordering::Relaxed);
            if paths.is_empty() {
                return;
            }
            let token = state.register_drop(paths);
            DropEvent::Drop {
                x: position.x,
                y: position.y,
                token,
            }
        }
        DragDropEvent::Leave => {
            state.dragging_files.store(false, Ordering::Relaxed);
            DropEvent::Leave
        }
        _ => return,
    };
    let _ = window.emit_to(
        EventTarget::webview(window.label()),
        "terminal-remote-drop",
        &event,
    );
}

struct Stop {
    user: CancellationToken,
    session: CancellationToken,
    offline: watch::Receiver<bool>,
    paused: watch::Receiver<bool>,
}

impl Stop {
    async fn wait_if_paused(&self) -> Result<()> {
        let mut paused = self.paused.clone();
        while *paused.borrow() {
            self.online(async {
                tokio::select! {
                    biased;
                    () = self.user.cancelled() => Err(Issue::Cancelled),
                    changed = paused.changed() => {
                        if changed.is_err() {
                            return Ok(());
                        }
                        Ok(())
                    }
                }
            })
            .await?;
        }
        Ok(())
    }
    async fn online<T>(&self, action: impl Future<Output = Result<T>>) -> Result<T> {
        tokio::select! {
            biased;
            () = self.session.cancelled() => Err(Issue::Connection),
            result = while_online(self.offline.clone(), Issue::Offline, action) => result,
        }
    }

    async fn run<T>(&self, action: impl Future<Output = Result<T>>) -> Result<T> {
        self.online(async {
            tokio::select! {
                biased;
                () = self.user.cancelled() => Err(Issue::Cancelled),
                result = action => result,
            }
        })
        .await
    }
}

async fn choose(
    app: AppHandle,
    window: WebviewWindow,
    request: &Request,
) -> Result<Option<Vec<PathBuf>>> {
    let folders = matches!(request, Request::UploadFolders { .. });
    let download = matches!(request, Request::Download { .. });
    tokio::task::spawn_blocking(move || {
        let picker = app.dialog().file().set_parent(&window);
        let files = if download {
            picker
                .set_title("Choose a download folder / 选择下载位置")
                .blocking_pick_folder()
                .map(|path| vec![path])
        } else if folders {
            picker
                .set_title("Upload folders / 上传文件夹")
                .blocking_pick_folders()
        } else {
            picker
                .set_title("Upload files / 上传文件")
                .blocking_pick_files()
        };
        files
            .map(|paths| {
                paths
                    .into_iter()
                    .map(|path| path.into_path().map_err(|_| Issue::InvalidPath))
                    .collect()
            })
            .transpose()
    })
    .await
    .map_err(|_| Issue::LocalIo)?
}

#[tauri::command]
pub(crate) async fn terminal_transfer_remote_files(
    window: WebviewWindow,
    terminals: State<'_, TerminalState>,
    transfers: State<'_, TransferState>,
    session_id: Uuid,
    id: Uuid,
    request: Request,
    on_progress: Channel<Progress>,
) -> Result<Option<Outcome>> {
    if window.label() != "main" {
        return Err(Issue::Permission);
    }
    let app = window.app_handle().clone();
    match &request {
        Request::UploadFiles { directory, .. }
        | Request::UploadFolders { directory, .. }
        | Request::UploadDrop { directory, .. } => copy::absolute_path(directory)?,
        Request::Download { path, .. } => {
            copy::absolute_path(path)?;
            copy::base_name(path)?;
        }
    }
    let session = terminals.get(session_id).map_err(|_| Issue::Connection)?;
    let transport = session.ssh_transport().map_err(|_| Issue::Connection)?;
    let socket = transport.socket_path().to_path_buf();
    let cancelled = transport.cancellation();
    let offline = app.state::<crate::AppState>().subscribe_offline();
    if crate::ops::is_offline_mode(&app)
        .await
        .map_err(|_| Issue::Connection)?
    {
        return Err(Issue::Offline);
    }
    let job = transfers.register(session_id, id)?;
    let stop = Stop {
        user: job.cancel.clone(),
        session: cancelled,
        offline,
        paused: job.paused.clone(),
    };
    let paths = if let Request::UploadDrop { token, .. } = request {
        Some(transfers.take_drop(token)?)
    } else {
        // Pickers close through the system UI. Keep the job reserved while one is open.
        choose(app, window, &request).await?
    };
    let Some(paths) = paths else { return Ok(None) };
    if paths.is_empty() || paths.len() > MAX_SELECTION {
        return Err(Issue::Limit);
    }
    let _permit = TRANSFERS.try_acquire().map_err(|_| Issue::Busy)?;
    let local_directory = if matches!(&request, Request::Download { .. }) {
        paths[0].to_str().map(str::to_owned)
    } else {
        None
    };
    let _ = on_progress.send(Progress {
        local_directory: local_directory.clone(),
        ..Progress::default()
    });
    let sftp = stop.run(copy::open_sftp(&socket)).await?;
    let progress = move |event| {
        let _ = on_progress.send(event);
    };
    let mut outcome = match request {
        Request::UploadFiles {
            directory,
            conflict_policy,
        }
        | Request::UploadFolders {
            directory,
            conflict_policy,
        } => {
            copy::upload(
                &sftp.client,
                &stop,
                &directory,
                paths,
                conflict_policy,
                progress,
            )
            .await
        }
        Request::UploadDrop {
            directory,
            rename_on_conflict,
            conflict_policy,
            ..
        } => {
            let policy = conflict_policy.unwrap_or(if rename_on_conflict {
                ConflictPolicy::Rename
            } else {
                ConflictPolicy::Fail
            });
            copy::upload(&sftp.client, &stop, &directory, paths, policy, progress).await
        }
        Request::Download { path, expected } => {
            copy::download(&sftp.client, &stop, &path, expected, &paths[0], progress).await
        }
    };
    outcome.local_directory = local_directory;
    Ok(Some(outcome))
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_consume_local_drop(
    window: WebviewWindow,
    transfers: State<'_, TransferState>,
    token: Uuid,
) -> Result<Vec<String>> {
    if window.label() != "main" {
        return Err(Issue::Permission);
    }
    let paths = transfers.take_drop(token)?;
    if paths.is_empty() || paths.len() > MAX_SELECTION {
        return Err(Issue::Limit);
    }
    paths
        .into_iter()
        .map(|path| path.to_str().map(str::to_owned).ok_or(Issue::InvalidPath))
        .collect()
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_pause_remote_transfer(
    transfers: State<'_, TransferState>,
    session_id: Uuid,
    id: Uuid,
    paused: bool,
) -> bool {
    if let Ok(jobs) = transfers.jobs.lock()
        && let Some(active) = jobs.get(&session_id)
        && active.id == id
    {
        let _ = active.pause_tx.send(paused);
        return true;
    }
    false
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_cancel_remote_transfer(
    transfers: State<'_, TransferState>,
    session_id: Uuid,
    id: Uuid,
) {
    if let Ok(jobs) = transfers.jobs.lock()
        && let Some(active) = jobs.get(&session_id)
        && active.id == id
    {
        active.cancel.cancel();
    }
}

#[cfg(test)]
mod drop_tests {
    use super::*;

    #[test]
    fn overlapping_drops_are_independently_consumable_once() {
        let state = TransferState::default();
        let first = state.register_drop(&["first.ts".into()]).unwrap();
        let second = state.register_drop(&["second.sql".into()]).unwrap();
        assert_eq!(
            state.take_drop(second).unwrap(),
            [PathBuf::from("second.sql")]
        );
        assert_eq!(state.take_drop(second), Err(Issue::DropExpired));
        assert_eq!(state.take_drop(first).unwrap(), [PathBuf::from("first.ts")]);
        let expired = state.register_drop(&["expired.md".into()]).unwrap();
        state.drop_selections.lock().unwrap()[0].created -= DROP_LIFETIME;
        assert_eq!(state.take_drop(expired), Err(Issue::DropExpired));
    }
}
