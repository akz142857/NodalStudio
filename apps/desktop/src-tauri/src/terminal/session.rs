//! Single PTY session management with bounded watermark flow control and clean shutdown.
#[cfg(any(not(feature = "mac-app-store"), test))]
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Instant;

use portable_pty::{ChildKiller, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use uuid::Uuid;

use super::process::{
    SHUTDOWN_GRACE, force_kill_process_group, hangup_process_group, interrupt_process_group,
    query_process_cwd,
};
#[cfg(any(not(feature = "mac-app-store"), test))]
use super::shell::{build_command, resolve_shell};
use super::{TerminalCwdSource, TerminalInterruptMode, TerminalSessionKind};

pub(crate) const MAX_WRITE_BYTES: usize = 1024 * 1024;
const READ_CHUNK_BYTES: usize = 16 * 1024;
pub(crate) const HIGH_WATERMARK_BYTES: usize = 256 * 1024;
pub(crate) const LOW_WATERMARK_BYTES: usize = 64 * 1024;
const MIN_DIM: u16 = 2;
const MAX_COLS: u16 = 1000;
const MAX_ROWS: u16 = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub(crate) enum TerminalConnectionState {
    Connecting,
    Unverified,
    Active,
    LinkDown,
    Reconnecting,
    Disconnected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub(crate) enum TerminalDisconnectReason {
    Offline,
    Network,
    Auth,
    HostKey,
    ExitCode,
    Signal,
    User,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum TerminalStreamEvent {
    Data {
        bytes: Vec<u8>,
        seq: u64,
    },
    ConnectionState {
        state: TerminalConnectionState,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<TerminalDisconnectReason>,
    },
    Exit {
        #[serde(rename = "exitCode")]
        exit_code: Option<u32>,
        signal: Option<String>,
    },
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalSessionDiagnostics {
    pub unacked_bytes: usize,
    pub high_watermark_bytes: usize,
    pub low_watermark_bytes: usize,
    pub bytes_read: u64,
    pub bytes_written: u64,
    pub backpressure_waits: u64,
    pub backpressure_wait_ms: u64,
    pub closed: bool,
    pub reaped: bool,
}

/// Bounded watermark flow controller with a lock-free atomic fast path.
///
/// Invariant (No Lost Wakeup):
/// - `wait_for_capacity` only parks under `wait_mu` after storing `waiting = true` (`SeqCst`)
///   and re-checking `unacked >= HIGH_WATERMARK_BYTES && !closed` (`SeqCst`).
/// - `acknowledge` decrements `unacked` (`SeqCst`) before loading `waiting` (`SeqCst`), and
///   acquires `wait_mu` before `notify_all()` whenever `waiting == true` and `next <= LOW_WATERMARK_BYTES`.
/// - `close` sets `closed = true` (`SeqCst`) under `wait_mu` and calls `notify_all()`.
///
/// Hence normal uncontended reads and ACKs perform zero mutex acquisitions.
pub(crate) struct FlowControl {
    unacked: AtomicUsize,
    waiting: AtomicBool,
    wait_mu: Mutex<()>,
    ready: Condvar,
    closed: AtomicBool,
    bytes_read: AtomicU64,
    parsed_total: AtomicU64,
    bytes_written: AtomicU64,
    backpressure_waits: AtomicU64,
    backpressure_wait_ms: AtomicU64,
}

impl FlowControl {
    pub(crate) fn new() -> Self {
        Self {
            unacked: AtomicUsize::new(0),
            waiting: AtomicBool::new(false),
            wait_mu: Mutex::new(()),
            ready: Condvar::new(),
            closed: AtomicBool::new(false),
            bytes_read: AtomicU64::new(0),
            parsed_total: AtomicU64::new(0),
            bytes_written: AtomicU64::new(0),
            backpressure_waits: AtomicU64::new(0),
            backpressure_wait_ms: AtomicU64::new(0),
        }
    }

    pub(crate) fn wait_for_capacity(&self) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        // Lock-free fast path: below high watermark, return immediately.
        if self.unacked.load(Ordering::Acquire) < HIGH_WATERMARK_BYTES {
            return !self.closed.load(Ordering::Acquire);
        }

        let Ok(mut guard) = self.wait_mu.lock() else {
            return false;
        };
        let mut wait_started: Option<Instant> = None;
        loop {
            self.waiting.store(true, Ordering::SeqCst);
            if self.closed.load(Ordering::SeqCst)
                || self.unacked.load(Ordering::SeqCst) < HIGH_WATERMARK_BYTES
            {
                self.waiting.store(false, Ordering::Release);
                break;
            }
            if wait_started.is_none() {
                wait_started = Some(Instant::now());
                self.backpressure_waits.fetch_add(1, Ordering::Relaxed);
            }
            let Ok(next) = self.ready.wait(guard) else {
                self.waiting.store(false, Ordering::Release);
                return false;
            };
            guard = next;
        }
        drop(guard);

        if let Some(started) = wait_started {
            let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            self.backpressure_wait_ms
                .fetch_add(elapsed_ms, Ordering::Relaxed);
        }
        !self.closed.load(Ordering::Acquire)
    }

    pub(crate) fn record_sent(&self, bytes: usize) {
        self.bytes_read
            .fetch_add(u64::try_from(bytes).unwrap_or(u64::MAX), Ordering::Relaxed);
        let _ = self
            .unacked
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |cur| {
                Some(cur.saturating_add(bytes))
            });
    }

    pub(crate) fn record_written(&self, bytes: usize) {
        self.bytes_written
            .fetch_add(u64::try_from(bytes).unwrap_or(u64::MAX), Ordering::Relaxed);
    }

    // A lost IPC response can replay credit after the next PTY read. Count each
    // parsed byte at most once, even for overlapping or reordered ACKs.
    pub(crate) fn acknowledge_through(&self, total: u64) {
        if total > self.bytes_read.load(Ordering::Acquire) {
            return;
        }
        let previous = self.parsed_total.fetch_max(total, Ordering::AcqRel);
        if total > previous {
            self.acknowledge(usize::try_from(total - previous).unwrap_or(usize::MAX));
        }
    }

    pub(crate) fn acknowledge(&self, bytes: usize) {
        let mut next_val = 0_usize;
        let _ = self
            .unacked
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |cur| {
                next_val = cur.saturating_sub(bytes);
                Some(next_val)
            });
        // Lock-free fast path: only acquire wait_mu when reader is parked and watermark dropped.
        if next_val <= LOW_WATERMARK_BYTES && self.waiting.load(Ordering::SeqCst) {
            let _guard = self
                .wait_mu
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            self.ready.notify_all();
        }
    }

    pub(crate) fn close(&self) {
        let _guard = self
            .wait_mu
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.closed.store(true, Ordering::SeqCst);
        self.ready.notify_all();
    }

    pub(crate) fn unacked_bytes(&self) -> usize {
        self.unacked.load(Ordering::Acquire)
    }
}

pub(crate) fn clamp_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.clamp(MIN_DIM, MAX_COLS),
        rows: rows.clamp(MIN_DIM, MAX_ROWS),
        pixel_width: 0,
        pixel_height: 0,
    }
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn valid_macos_tty_path(path: Option<PathBuf>) -> Option<String> {
    let raw = path?.to_str()?.to_owned();
    let suffix = raw.strip_prefix("/dev/ttys")?;
    (!suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())).then_some(raw)
}

fn resolve_master_tty_name(master: &dyn MasterPty) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        master
            .as_raw_fd()
            .and_then(macos_fs::pty_slave_name)
            .or_else(|| valid_macos_tty_path(master.tty_name()))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = master;
        None
    }
}

pub(crate) struct PtySession {
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    pid: Option<u32>,
    session_kind: TerminalSessionKind,
    tty_name: Option<String>,
    initial_cwd: PathBuf,
    reported_cwd: Mutex<Option<PathBuf>>,
    terminal_home: Option<PathBuf>,
    authorized_roots: Vec<PathBuf>,
    access_guards: Mutex<Vec<crate::file_access::Access>>,
    flow: Arc<FlowControl>,
    closed: AtomicBool,
    reaped: Arc<AtomicBool>,
    ssh_resources: Option<super::SshTerminalResources>,
    pub(super) forwards: Arc<super::session_forwards::SessionForwards>,
    pub(super) screenshot_upload: super::screenshot::ScreenshotUploadSlot,
    #[cfg(any(all(unix, not(feature = "mac-app-store")), windows))]
    _shell_startup: Option<tempfile::TempDir>,
}

pub(crate) struct SessionMetadata {
    pub session_kind: TerminalSessionKind,
    pub cwd_source: TerminalCwdSource,
    pub interrupt_mode: TerminalInterruptMode,
    pub job_control: bool,
    pub terminal_home: Option<PathBuf>,
    pub authorized_roots: Vec<PathBuf>,
    pub access_guards: Vec<crate::file_access::Access>,
}

pub(crate) struct SpawnOutcome {
    pub session: Arc<PtySession>,
    pub shell_name: String,
    pub initial_cwd: String,
    pub pid: Option<u32>,
    pub session_kind: TerminalSessionKind,
    pub cwd_source: TerminalCwdSource,
    pub interrupt_mode: TerminalInterruptMode,
    pub job_control: bool,
}

impl PtySession {
    #[cfg(any(not(feature = "mac-app-store"), test))]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn spawn<F, C>(
        session_id: Uuid,
        cwd: PathBuf,
        requested_shell: Option<&str>,
        cols: u16,
        rows: u16,
        app_version: &str,
        extra_env: Option<&HashMap<String, String>>,
        trusted_env: Option<&HashMap<String, String>>,
        metadata: SessionMetadata,
        emit: F,
        on_finish: C,
    ) -> Result<SpawnOutcome, String>
    where
        F: Fn(TerminalStreamEvent) -> bool + Send + 'static,
        C: FnOnce(Uuid) + Send + 'static,
    {
        #[cfg_attr(feature = "mac-app-store", allow(unused_mut))]
        let (program, mut args, shell_name) = resolve_shell(requested_shell)?;
        #[cfg_attr(not(all(unix, not(feature = "mac-app-store"))), allow(unused_mut))]
        let mut effective_trusted = trusted_env.cloned().unwrap_or_default();
        #[cfg(all(unix, not(feature = "mac-app-store")))]
        let prepared_startup = (metadata.session_kind == TerminalSessionKind::Local
            && shell_name == "bash")
            .then(|| super::shell::prepare_bash_integration(&mut args, &mut effective_trusted).ok())
            .flatten()
            .flatten();
        #[cfg(windows)]
        let prepared_startup = (metadata.session_kind == TerminalSessionKind::Local
            && matches!(shell_name.as_str(), "pwsh" | "powershell"))
        .then(|| super::shell::prepare_powershell_integration(&mut args).ok())
        .flatten()
        .flatten();
        let command = build_command(
            &program,
            &args,
            &cwd,
            app_version,
            extra_env,
            (!effective_trusted.is_empty()).then_some(&effective_trusted),
        );
        Self::spawn_command_with_startup(
            session_id,
            cwd,
            shell_name,
            command,
            cols,
            rows,
            None,
            metadata,
            #[cfg(any(all(unix, not(feature = "mac-app-store")), windows))]
            prepared_startup,
            emit,
            on_finish,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn spawn_command<F, C>(
        session_id: Uuid,
        cwd: PathBuf,
        shell_name: String,
        command: portable_pty::CommandBuilder,
        cols: u16,
        rows: u16,
        ssh_resources: Option<super::SshTerminalResources>,
        metadata: SessionMetadata,
        emit: F,
        on_finish: C,
    ) -> Result<SpawnOutcome, String>
    where
        F: Fn(TerminalStreamEvent) -> bool + Send + 'static,
        C: FnOnce(Uuid) + Send + 'static,
    {
        Self::spawn_command_with_startup(
            session_id,
            cwd,
            shell_name,
            command,
            cols,
            rows,
            ssh_resources,
            metadata,
            #[cfg(any(all(unix, not(feature = "mac-app-store")), windows))]
            None,
            emit,
            on_finish,
        )
    }

    #[allow(clippy::too_many_arguments, clippy::too_many_lines)]
    fn spawn_command_with_startup<F, C>(
        session_id: Uuid,
        cwd: PathBuf,
        shell_name: String,
        command: portable_pty::CommandBuilder,
        cols: u16,
        rows: u16,
        ssh_resources: Option<super::SshTerminalResources>,
        metadata: SessionMetadata,
        #[cfg(any(all(unix, not(feature = "mac-app-store")), windows))] prepared_startup: Option<
            tempfile::TempDir,
        >,
        emit: F,
        on_finish: C,
    ) -> Result<SpawnOutcome, String>
    where
        F: Fn(TerminalStreamEvent) -> bool + Send + 'static,
        C: FnOnce(Uuid) + Send + 'static,
    {
        let size = clamp_size(cols, rows);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(size)
            .map_err(|error| format!("Failed to open PTY: {error}"))?;
        let tty_name = (metadata.session_kind == TerminalSessionKind::Local)
            .then(|| resolve_master_tty_name(pair.master.as_ref()))
            .flatten();

        #[cfg(all(unix, not(feature = "mac-app-store")))]
        let (command, shell_startup) = {
            let mut command = command;
            let startup = prepared_startup.or_else(|| {
                if metadata.session_kind != TerminalSessionKind::Local {
                    return None;
                }
                match shell_name.as_str() {
                    "zsh" => super::shell::install_zsh_integration(&mut command).ok(),
                    "fish" => super::shell::install_fish_integration(&mut command).ok(),
                    _ => None,
                }
            });
            (command, startup)
        };
        #[cfg(windows)]
        let shell_startup = prepared_startup;
        let mut child = pair
            .slave
            .spawn_command(command)
            .map_err(|error| format!("Failed to spawn process `{shell_name}`: {error}"))?;
        // Release the parent's slave handle so it cannot keep the console open.
        drop(pair.slave);

        let pid = child.process_id();
        let killer = child.clone_killer();
        let mut reader = match pair.master.try_clone_reader() {
            Ok(reader) => reader,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Failed to attach PTY reader: {error}"));
            }
        };
        let writer = match pair.master.take_writer() {
            Ok(writer) => writer,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Failed to attach PTY writer: {error}"));
            }
        };

        let flow = Arc::new(FlowControl::new());
        let flow_for_reader = Arc::clone(&flow);
        let reaped = Arc::new(AtomicBool::new(false));
        let reaped_for_reader = Arc::clone(&reaped);
        let initial_cwd_str = cwd.to_string_lossy().into_owned();
        let SessionMetadata {
            session_kind,
            cwd_source,
            interrupt_mode,
            job_control,
            terminal_home,
            authorized_roots,
            access_guards,
        } = metadata;

        let is_ssh = ssh_resources.is_some();
        let ssh_control_socket = ssh_resources
            .as_ref()
            .and_then(|ssh| ssh.control_dir.as_ref())
            .map(|dir| dir.path().join("s"));
        let session = Arc::new(Self {
            master: Mutex::new(Some(pair.master)),
            writer: Mutex::new(Some(writer)),
            killer: Mutex::new(killer),
            pid,
            session_kind,
            tty_name,
            initial_cwd: cwd,
            reported_cwd: Mutex::new(None),
            terminal_home,
            authorized_roots,
            access_guards: Mutex::new(access_guards),
            flow,
            closed: AtomicBool::new(false),
            reaped,
            ssh_resources,
            forwards: Arc::default(),
            screenshot_upload: super::screenshot::ScreenshotUploadSlot::default(),
            #[cfg(any(all(unix, not(feature = "mac-app-store")), windows))]
            _shell_startup: shell_startup,
        });
        let session_for_cleanup = Arc::downgrade(&session);

        #[cfg(windows)]
        let (exit_sender, exit_receiver) =
            std::sync::mpsc::channel::<Option<portable_pty::ExitStatus>>();
        let mut reader_killer = child.clone_killer();
        let thread_name = format!("nodal-pty-{}", &session_id.to_string()[..8]);
        let spawn_thread = std::thread::Builder::new()
            .name(thread_name)
            .spawn(move || {
                let mut buffer = vec![0_u8; READ_CHUNK_BYTES];
                let mut seq: u64 = 0;
                let mut consumer_dropped = false;
                let mut ssh_active = false;

                if is_ssh {
                    let _ = emit(TerminalStreamEvent::ConnectionState {
                        state: TerminalConnectionState::Connecting,
                        reason: None,
                    });
                }

                loop {
                    let forwarding = !consumer_dropped && flow_for_reader.wait_for_capacity();
                    if !forwarding && !cfg!(windows) {
                        break;
                    }
                    // ConPTY still needs a reader while the console is closing.
                    // Drain its output even after the consumer cancels.
                    match reader.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(_) if !forwarding => {}
                        Ok(count) => {
                            if is_ssh && !ssh_active {
                                let connected = ssh_control_socket
                                    .as_ref()
                                    .is_none_or(|socket| socket.exists());
                                if connected {
                                    ssh_active = true;
                                    let _ = emit(TerminalStreamEvent::ConnectionState {
                                        // A PTY can print a password prompt or error before
                                        // login. Without a private socket we cannot tell.
                                        state: if ssh_control_socket.is_some() {
                                            TerminalConnectionState::Active
                                        } else {
                                            TerminalConnectionState::Unverified
                                        },
                                        reason: None,
                                    });
                                }
                            }
                            seq = seq.saturating_add(1);
                            let chunk = buffer[..count].to_vec();
                            flow_for_reader.record_sent(count);
                            if !emit(TerminalStreamEvent::Data { bytes: chunk, seq }) {
                                consumer_dropped = true;
                                if !flow_for_reader.closed.load(Ordering::Acquire) {
                                    hangup_process_group(pid);
                                    std::thread::sleep(SHUTDOWN_GRACE);
                                    force_kill_process_group(pid, &mut reader_killer);
                                }
                            }
                        }
                        Err(error) => {
                            if forwarding && !flow_for_reader.closed.load(Ordering::Acquire) {
                                let _ = emit(TerminalStreamEvent::Error {
                                    message: error.to_string(),
                                });
                            }
                            break;
                        }
                    }
                }

                #[cfg(not(windows))]
                let status = child.wait().ok();
                #[cfg(windows)]
                let status = exit_receiver.recv().ok().flatten();
                let (exit_code, signal) = match status {
                    Some(status) => (
                        Some(status.exit_code()),
                        status.signal().map(ToOwned::to_owned),
                    ),
                    None => (None, None),
                };
                reaped_for_reader.store(true, Ordering::Release);
                if let Some(session) = session_for_cleanup.upgrade() {
                    session.cancel_ssh_channels();
                    session.release_access_guards();
                }

                if !consumer_dropped {
                    if is_ssh {
                        // OpenSSH also exits 255 for login/host-key errors and remote
                        // programs can return it deliberately. It cannot prove a drop.
                        let (conn_state, reason) = if signal.is_some() {
                            (
                                TerminalConnectionState::LinkDown,
                                Some(TerminalDisconnectReason::Signal),
                            )
                        } else if exit_code.is_some_and(|code| code != 0) {
                            (
                                TerminalConnectionState::LinkDown,
                                Some(TerminalDisconnectReason::ExitCode),
                            )
                        } else {
                            (
                                TerminalConnectionState::Disconnected,
                                Some(TerminalDisconnectReason::User),
                            )
                        };
                        let _ = emit(TerminalStreamEvent::ConnectionState {
                            state: conn_state,
                            reason,
                        });
                    }
                    let _ = emit(TerminalStreamEvent::Exit { exit_code, signal });
                }
                on_finish(session_id);
            });

        if let Err(error) = spawn_thread {
            session.kill();
            return Err(format!("Failed to start PTY reader thread: {error}"));
        }
        #[cfg(windows)]
        {
            // The Windows output pipe can stay open after the child exits until
            // the master is closed. Close it while the reader is still draining.
            let session_for_waiter = Arc::clone(&session);
            if let Err(error) = std::thread::Builder::new()
                .name(format!("nodal-pty-wait-{}", &session_id.to_string()[..8]))
                .spawn(move || {
                    let status = child.wait().ok();
                    session_for_waiter.close_console();
                    let _ = exit_sender.send(status);
                })
            {
                session.kill();
                session.close_console();
                return Err(format!("Failed to start PTY wait thread: {error}"));
            }
        }

        Ok(SpawnOutcome {
            session,
            shell_name,
            initial_cwd: initial_cwd_str,
            pid,
            session_kind,
            cwd_source,
            interrupt_mode,
            job_control,
        })
    }

    #[cfg(windows)]
    fn close_console(&self) {
        let writer = self.writer.lock().ok().and_then(|mut writer| writer.take());
        drop(writer);
        let master = self.master.lock().ok().and_then(|mut master| master.take());
        drop(master);
    }

    pub(crate) fn is_reaped(&self) -> bool {
        self.reaped.load(Ordering::Acquire)
    }

    pub(crate) fn is_active(&self) -> bool {
        !self.closed.load(Ordering::Acquire) && !self.is_reaped()
    }

    /// Returns `(tty, shell_pid)` for active local PTY sessions.
    /// SSH and sandboxed sessions intentionally omit local PTY metadata.
    pub(crate) fn focus_metadata(&self) -> (Option<String>, Option<u32>) {
        if self.session_kind != TerminalSessionKind::Local || !self.is_active() {
            return (None, None);
        }
        (self.tty_name.clone(), self.pid.filter(|&pid| pid > 1))
    }

    pub(crate) fn ssh_host_id(&self) -> Option<Uuid> {
        self.ssh_resources.as_ref().map(|ssh| ssh.host.profile.id)
    }

    pub(super) fn can_open_ssh_channel(&self) -> bool {
        self.ssh_resources
            .as_ref()
            .is_some_and(|ssh| ssh.control_dir.is_some())
    }

    pub(super) fn ssh_transport(&self) -> Result<super::ssh_channel::SshSessionTransport, String> {
        if self.closed.load(Ordering::Acquire) || self.is_reaped() {
            return Err("The SSH session has ended.".into());
        }
        let ssh = self
            .ssh_resources
            .as_ref()
            .ok_or("Open a managed SSH terminal first.")?;
        let dir = ssh
            .control_dir
            .as_ref()
            .ok_or("OpenSSH connection sharing is unavailable on this system.")?;
        Ok(super::ssh_channel::SshSessionTransport::open_ssh(
            dir.path().join("s"),
            ssh.cancellation.clone(),
        ))
    }

    fn cancel_ssh_channels(&self) {
        if let Some(ssh) = &self.ssh_resources {
            ssh.cancellation.cancel();
        }
    }

    pub(crate) fn write(&self, data: &[u8]) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) || self.is_reaped() {
            return Err("Terminal session is closed.".to_owned());
        }
        if data.len() > MAX_WRITE_BYTES {
            return Err("Terminal input exceeds maximum write size.".to_owned());
        }
        let mut writer = self
            .writer
            .lock()
            .map_err(|_| "Terminal writer lock was poisoned.".to_owned())?;
        let writer = writer
            .as_mut()
            .ok_or_else(|| "Terminal session is closed.".to_owned())?;
        writer
            .write_all(data)
            .map_err(|error| format!("Failed to write to terminal: {error}"))?;
        writer
            .flush()
            .map_err(|error| format!("Failed to flush terminal input: {error}"))?;
        self.flow.record_written(data.len());
        Ok(())
    }

    pub(crate) fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) || self.is_reaped() {
            return Ok(());
        }
        let master = self
            .master
            .lock()
            .map_err(|_| "Terminal PTY lock was poisoned.".to_owned())?;
        let Some(master) = master.as_ref() else {
            return Ok(());
        };
        master
            .resize(clamp_size(cols, rows))
            .map_err(|error| format!("Failed to resize terminal: {error}"))
    }

    pub(crate) fn ack(&self, bytes: usize, parsed_total: Option<u64>) {
        if let Some(total) = parsed_total {
            self.flow.acknowledge_through(total);
        } else {
            // Legacy clients use deltas for the lifetime of their session.
            self.flow.acknowledge(bytes);
        }
    }

    pub(crate) fn diagnostics(&self) -> TerminalSessionDiagnostics {
        TerminalSessionDiagnostics {
            unacked_bytes: self.flow.unacked_bytes(),
            high_watermark_bytes: HIGH_WATERMARK_BYTES,
            low_watermark_bytes: LOW_WATERMARK_BYTES,
            bytes_read: self.flow.bytes_read.load(Ordering::Relaxed),
            bytes_written: self.flow.bytes_written.load(Ordering::Relaxed),
            backpressure_waits: self.flow.backpressure_waits.load(Ordering::Relaxed),
            backpressure_wait_ms: self.flow.backpressure_wait_ms.load(Ordering::Relaxed),
            closed: self.closed.load(Ordering::Acquire),
            reaped: self.is_reaped(),
        }
    }

    pub(crate) fn interrupt(&self) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) || self.is_reaped() {
            return Err("Terminal session is closed.".to_owned());
        }
        interrupt_process_group(self.pid)
    }

    fn is_permitted_reported_dir(&self, path: &Path) -> bool {
        if !path.is_dir() {
            return false;
        }
        #[cfg(feature = "mac-app-store")]
        {
            if let Some(home) = &self.terminal_home
                && crate::file_access::is_same_or_descendant(path, home)
            {
                return true;
            }
            crate::file_access::is_authorized(path)
        }
        #[cfg(not(feature = "mac-app-store"))]
        {
            let _ = &self.terminal_home;
            true
        }
    }

    /// Validates an OSC 7 directory hint against native sandbox authorization before caching.
    pub(crate) fn report_cwd(&self, raw_path: &str) -> Option<String> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return None;
        }
        let candidate = Path::new(trimmed);
        if !candidate.is_absolute() {
            return None;
        }
        let normalized = crate::file_access::normalize_path(candidate);
        if !self.is_permitted_reported_dir(&normalized) {
            return None;
        }
        if let Ok(mut guard) = self.reported_cwd.lock() {
            *guard = Some(normalized.clone());
        }
        Some(normalized.to_string_lossy().into_owned())
    }

    pub(crate) fn holds_access_to(&self, target_root: &Path) -> bool {
        if self.closed.load(Ordering::Acquire) || self.is_reaped() {
            return false;
        }
        let normalized_target = crate::file_access::normalize_path(target_root);
        self.authorized_roots.iter().any(|root| {
            crate::file_access::is_same_or_descendant(root, &normalized_target)
                || crate::file_access::is_same_or_descendant(&normalized_target, root)
        })
    }

    pub(super) fn resolve_link_path(&self, raw: &str, cwd: Option<&Path>) -> Option<PathBuf> {
        if self.ssh_resources.is_some() || self.closed.load(Ordering::Acquire) || self.is_reaped() {
            return None;
        }
        #[cfg(feature = "mac-app-store")]
        let home = self.terminal_home.as_deref()?;
        #[cfg(not(feature = "mac-app-store"))]
        let home = &self
            .terminal_home
            .clone()
            .unwrap_or_else(super::shell::resolve_home_dir);
        let path = super::links::resolve_path(raw, cwd, home)?;
        #[cfg(feature = "mac-app-store")]
        if !crate::file_access::is_same_or_descendant(&path, home)
            && !self
                .authorized_roots
                .iter()
                .any(|root| crate::file_access::is_same_or_descendant(&path, root))
        {
            return None;
        }
        Some(path)
    }

    fn release_access_guards(&self) {
        if let Ok(mut guards) = self.access_guards.lock() {
            guards.clear();
        }
    }

    pub(crate) fn current_cwd(&self) -> Option<String> {
        let reported = self
            .reported_cwd
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
            .filter(|path| self.is_permitted_reported_dir(path));
        if self.is_reaped() {
            return reported
                .or_else(|| self.initial_cwd.is_dir().then(|| self.initial_cwd.clone()))
                .map(|path| path.to_string_lossy().into_owned());
        }
        #[cfg(feature = "mac-app-store")]
        {
            reported
                .or_else(|| {
                    self.pid
                        .and_then(query_process_cwd)
                        .map(|path| crate::file_access::normalize_path(&path))
                        .filter(|path| self.is_permitted_reported_dir(path))
                })
                .or_else(|| self.initial_cwd.is_dir().then(|| self.initial_cwd.clone()))
                .map(|path| path.to_string_lossy().into_owned())
        }
        #[cfg(not(feature = "mac-app-store"))]
        {
            self.pid
                .and_then(query_process_cwd)
                .or(reported)
                .or_else(|| self.initial_cwd.is_dir().then(|| self.initial_cwd.clone()))
                .map(|path| path.to_string_lossy().into_owned())
        }
    }

    /// Phase 1 of shutdown: mark closed, wake flow control, and send SIGHUP if still running.
    /// Returns `true` if the caller should wait [`SHUTDOWN_GRACE`] and call [`Self::force_kill`].
    pub(crate) fn begin_kill(&self) -> bool {
        if self.closed.swap(true, Ordering::AcqRel) {
            return false;
        }
        self.cancel_ssh_channels();
        self.flow.close();
        if self.is_reaped() {
            self.release_access_guards();
            return false;
        }
        hangup_process_group(self.pid);
        true
    }

    /// Phase 2 of shutdown: escalate to SIGTERM/SIGKILL if the child has not yet been reaped.
    pub(crate) fn finish_kill(&self) {
        if !self.is_reaped()
            && let Ok(mut killer) = self.killer.lock()
            && !self.is_reaped()
        {
            force_kill_process_group(self.pid, &mut killer);
        }
        self.release_access_guards();
    }

    pub(crate) fn kill(&self) {
        if !self.begin_kill() {
            return;
        }
        std::thread::sleep(SHUTDOWN_GRACE);
        self.finish_kill();
    }
}

impl Drop for PtySession {
    fn drop(&mut self) {
        self.kill();
    }
}
