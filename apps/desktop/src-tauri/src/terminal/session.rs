//! Single PTY session management with bounded watermark flow control and clean shutdown.
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};

use portable_pty::{ChildKiller, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use uuid::Uuid;

use super::process::{query_process_cwd, terminate_process_tree};
use super::shell::{build_command, resolve_shell};

pub(crate) const MAX_WRITE_BYTES: usize = 1024 * 1024;
const READ_CHUNK_BYTES: usize = 16 * 1024;
pub(crate) const HIGH_WATERMARK_BYTES: usize = 256 * 1024;
pub(crate) const LOW_WATERMARK_BYTES: usize = 64 * 1024;
const MIN_DIM: u16 = 2;
const MAX_COLS: u16 = 1000;
const MAX_ROWS: u16 = 500;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum TerminalStreamEvent {
    Data {
        bytes: Vec<u8>,
        seq: u64,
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

pub(crate) struct FlowControl {
    unacked: Mutex<usize>,
    ready: Condvar,
    closed: AtomicBool,
}

impl FlowControl {
    pub(crate) fn new() -> Self {
        Self {
            unacked: Mutex::new(0),
            ready: Condvar::new(),
            closed: AtomicBool::new(false),
        }
    }

    pub(crate) fn wait_for_capacity(&self) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        let Ok(mut guard) = self.unacked.lock() else {
            return false;
        };
        while *guard >= HIGH_WATERMARK_BYTES && !self.closed.load(Ordering::Acquire) {
            let Ok(next) = self.ready.wait(guard) else {
                return false;
            };
            guard = next;
        }
        !self.closed.load(Ordering::Acquire)
    }

    pub(crate) fn record_sent(&self, bytes: usize) {
        if let Ok(mut guard) = self.unacked.lock() {
            *guard = guard.saturating_add(bytes);
        }
    }

    pub(crate) fn acknowledge(&self, bytes: usize) {
        if let Ok(mut guard) = self.unacked.lock() {
            *guard = guard.saturating_sub(bytes);
            if *guard <= LOW_WATERMARK_BYTES {
                self.ready.notify_all();
            }
        }
    }

    pub(crate) fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.ready.notify_all();
    }

    #[cfg(test)]
    pub(crate) fn unacked_bytes(&self) -> usize {
        self.unacked.lock().map_or(0, |guard| *guard)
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

pub(crate) struct PtySession {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    pid: Option<u32>,
    initial_cwd: PathBuf,
    flow: Arc<FlowControl>,
    closed: AtomicBool,
    _askpass: Option<crate::connection_security::OpsAskpass>,
}

pub(crate) struct SpawnOutcome {
    pub session: Arc<PtySession>,
    pub shell_name: String,
    pub initial_cwd: String,
    pub pid: Option<u32>,
}

impl PtySession {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn spawn<F, C>(
        session_id: Uuid,
        cwd: PathBuf,
        requested_shell: Option<&str>,
        cols: u16,
        rows: u16,
        app_version: &str,
        extra_env: Option<&HashMap<String, String>>,
        emit: F,
        on_finish: C,
    ) -> Result<SpawnOutcome, String>
    where
        F: Fn(TerminalStreamEvent) -> bool + Send + 'static,
        C: FnOnce(Uuid) + Send + 'static,
    {
        let (program, args, shell_name) = resolve_shell(requested_shell)?;
        let command = build_command(&program, &args, &cwd, app_version, extra_env);
        Self::spawn_command(
            session_id, cwd, shell_name, command, cols, rows, None, emit, on_finish,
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
        askpass: Option<crate::connection_security::OpsAskpass>,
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

        let mut child = pair
            .slave
            .spawn_command(command)
            .map_err(|error| format!("Failed to spawn process `{shell_name}`: {error}"))?;
        // Release the slave fd in the parent process so EOF is delivered when the process exits.
        drop(pair.slave);

        let pid = child.process_id();
        let killer = child.clone_killer();
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|error| format!("Failed to attach PTY reader: {error}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|error| format!("Failed to attach PTY writer: {error}"))?;

        let flow = Arc::new(FlowControl::new());
        let flow_for_reader = Arc::clone(&flow);
        let initial_cwd_str = cwd.to_string_lossy().into_owned();

        let session = Arc::new(Self {
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            killer: Mutex::new(killer),
            pid,
            initial_cwd: cwd,
            flow,
            closed: AtomicBool::new(false),
            _askpass: askpass,
        });

        let thread_name = format!("nodal-pty-{}", &session_id.to_string()[..8]);
        std::thread::Builder::new()
            .name(thread_name)
            .spawn(move || {
                let mut buffer = vec![0_u8; READ_CHUNK_BYTES];
                let mut seq: u64 = 0;

                loop {
                    if !flow_for_reader.wait_for_capacity() {
                        break;
                    }
                    match reader.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(count) => {
                            seq = seq.saturating_add(1);
                            let chunk = buffer[..count].to_vec();
                            flow_for_reader.record_sent(count);
                            if !emit(TerminalStreamEvent::Data { bytes: chunk, seq }) {
                                break;
                            }
                        }
                        Err(error) => {
                            if !flow_for_reader.closed.load(Ordering::Acquire) {
                                let _ = emit(TerminalStreamEvent::Error {
                                    message: error.to_string(),
                                });
                            }
                            break;
                        }
                    }
                }

                let (exit_code, signal) = match child.wait() {
                    Ok(status) => (
                        Some(status.exit_code()),
                        status.signal().map(ToOwned::to_owned),
                    ),
                    Err(_) => (None, None),
                };

                let _ = emit(TerminalStreamEvent::Exit { exit_code, signal });
                on_finish(session_id);
            })
            .map_err(|error| format!("Failed to start PTY reader thread: {error}"))?;

        Ok(SpawnOutcome {
            session,
            shell_name,
            initial_cwd: initial_cwd_str,
            pid,
        })
    }

    pub(crate) fn write(&self, data: &[u8]) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("Terminal session is closed.".to_owned());
        }
        if data.len() > MAX_WRITE_BYTES {
            return Err("Terminal input exceeds maximum write size.".to_owned());
        }
        let mut writer = self
            .writer
            .lock()
            .map_err(|_| "Terminal writer lock was poisoned.".to_owned())?;
        writer
            .write_all(data)
            .map_err(|error| format!("Failed to write to terminal: {error}"))?;
        writer
            .flush()
            .map_err(|error| format!("Failed to flush terminal input: {error}"))
    }

    pub(crate) fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Ok(());
        }
        let master = self
            .master
            .lock()
            .map_err(|_| "Terminal PTY lock was poisoned.".to_owned())?;
        master
            .resize(clamp_size(cols, rows))
            .map_err(|error| format!("Failed to resize terminal: {error}"))
    }

    pub(crate) fn ack(&self, bytes: usize) {
        self.flow.acknowledge(bytes);
    }

    pub(crate) fn current_cwd(&self) -> Option<String> {
        self.pid
            .and_then(query_process_cwd)
            .or_else(|| self.initial_cwd.is_dir().then(|| self.initial_cwd.clone()))
            .map(|path| path.to_string_lossy().into_owned())
    }

    pub(crate) fn kill(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        self.flow.close();
        if let Ok(mut killer) = self.killer.lock() {
            terminate_process_tree(self.pid, &mut killer);
        }
    }
}

impl Drop for PtySession {
    fn drop(&mut self) {
        self.kill();
    }
}
