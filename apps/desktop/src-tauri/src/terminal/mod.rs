//! Integrated PTY terminal manager and Tauri IPC commands.
pub(crate) mod command_policy;
pub(crate) mod focus;
pub(crate) mod inline_ai;
mod links;
mod process;
pub(crate) mod remote_files;
pub(crate) mod remote_ports;
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) mod remote_transfer;
pub(crate) mod screenshot;
mod session;
pub(crate) mod session_forwards;
pub(crate) mod shell;
mod ssh_channel;
pub(crate) mod ssh_pool;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

#[cfg(not(feature = "mac-app-store"))]
use crate::code_view::review::ReviewState;
use crate::ops::{
    OpsState,
    catalog::OpsSshAuth,
    credentials as ops_credentials, load_host_and_all,
    tunnel::{PreparedSshHost, build_ssh_base_args, prepare_ssh_host},
};
use process::SHUTDOWN_GRACE;
use session::{PtySession, SessionMetadata, TerminalStreamEvent};
use shell::{ShellProfile, build_command, list_profiles};
#[cfg(not(feature = "mac-app-store"))]
use shell::{resolve_home_dir, resolve_initial_cwd_with_source};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub(crate) enum TerminalSessionKind {
    Local,
    SandboxLocal,
    Ssh,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub(crate) enum TerminalCwdSource {
    AuthorizedFolder,
    ContainerFallback,
    Project,
    Home,
    Remote,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub(crate) enum TerminalInterruptMode {
    TtySignal,
    OutOfBand,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalRevokeFolderResult {
    pub revoked: bool,
    pub active_sessions: usize,
}

pub(crate) struct SshTerminalResources {
    control_dir: Option<tempfile::TempDir>,
    cancellation: tokio_util::sync::CancellationToken,
    host: PreparedSshHost,
    _askpass: Option<crate::connection_security::OpsAskpass>,
}

const MAX_SESSIONS: usize = 32;

#[derive(Default)]
pub(crate) struct TerminalState {
    sessions: Arc<Mutex<HashMap<Uuid, Arc<PtySession>>>>,
    focus: Arc<focus::TerminalFocusTracker>,
}

impl TerminalState {
    pub(crate) fn get(&self, session_id: Uuid) -> Result<Arc<PtySession>, String> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|_| "Terminal session registry lock was poisoned.".to_owned())?;
        sessions
            .get(&session_id)
            .cloned()
            .ok_or_else(|| format!("Terminal session not found: {session_id}"))
    }

    fn insert(&self, session_id: Uuid, session: Arc<PtySession>) -> Result<(), String> {
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "Terminal session registry lock was poisoned.".to_owned())?;
        // If the child exited and ran `on_finish` before we acquired the lock, do not leak it.
        if session.is_reaped() {
            return Ok(());
        }
        if sessions.len() >= MAX_SESSIONS {
            return Err(format!(
                "Maximum number of concurrent terminal sessions ({MAX_SESSIONS}) reached."
            ));
        }
        sessions.insert(session_id, session);
        Ok(())
    }

    fn remove(&self, session_id: Uuid) -> Option<Arc<PtySession>> {
        self.sessions
            .lock()
            .ok()
            .and_then(|mut sessions| sessions.remove(&session_id))
    }

    fn active_sessions_holding(&self, target_root: &std::path::Path) -> usize {
        self.sessions.lock().map_or(0, |sessions| {
            sessions
                .values()
                .filter(|session| session.holds_access_to(target_root))
                .count()
        })
    }

    #[cfg(not(feature = "mac-app-store"))]
    pub(crate) fn snapshot_active_sessions(&self) -> Vec<Arc<PtySession>> {
        self.sessions
            .lock()
            .map(|sessions| {
                sessions
                    .values()
                    .filter(|session| !session.is_reaped())
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    #[cfg(not(feature = "mac-app-store"))]
    pub(crate) fn resolve_session_cwds(sessions: &[Arc<PtySession>]) -> Vec<std::path::PathBuf> {
        sessions
            .iter()
            .filter(|session| !session.is_reaped())
            .filter_map(|session| session.current_cwd().map(std::path::PathBuf::from))
            .collect()
    }

    #[cfg(not(feature = "mac-app-store"))]
    #[allow(dead_code)]
    pub(crate) fn active_session_cwds(&self) -> Vec<std::path::PathBuf> {
        let snapshot = self.snapshot_active_sessions();
        Self::resolve_session_cwds(&snapshot)
    }

    pub(crate) fn close_all(&self) {
        let drained: Vec<Arc<PtySession>> = self
            .sessions
            .lock()
            .map(|mut sessions| sessions.drain().map(|(_, session)| session).collect())
            .unwrap_or_default();
        // Phase 1: send SIGHUP to all active sessions in parallel.
        let pending: Vec<Arc<PtySession>> = drained
            .into_iter()
            .filter(|session| session.begin_kill())
            .collect();
        if pending.is_empty() {
            return;
        }
        // Wait a single shared grace period instead of sleeping sequentially per session.
        std::thread::sleep(SHUTDOWN_GRACE);
        // Phase 2: force-kill any sessions that did not exit cleanly.
        for session in pending {
            session.finish_kill();
        }
    }
}

pub(crate) fn close_on_exit(app: &AppHandle) {
    if let Some(state) = app.try_state::<TerminalState>() {
        state.focus.clear_on_exit();
        state.close_all();
    }
}

fn send_stream_event(events: &Channel<InvokeResponseBody>, event: TerminalStreamEvent) -> bool {
    let body = match event {
        TerminalStreamEvent::Data { bytes, .. } => InvokeResponseBody::Raw(bytes),
        other => match serde_json::to_string(&other) {
            Ok(json) => InvokeResponseBody::Json(json),
            Err(_) => return false,
        },
    };
    events.send(body).is_ok()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalSpawnInput {
    pub cwd: Option<String>,
    pub agent: Option<TerminalAgentLaunch>,
    #[cfg(not(feature = "mac-app-store"))]
    pub relative_path: Option<String>,
    pub shell: Option<String>,
    pub ssh_host_id: Option<Uuid>,
    pub ssh_reconnect_key: Option<String>,
    pub cols: u16,
    pub rows: u16,
    #[cfg(not(feature = "mac-app-store"))]
    pub env: Option<HashMap<String, String>>,
    #[cfg(feature = "mac-app-store")]
    #[serde(default)]
    pub use_user_shell_config: bool,
    #[cfg(feature = "mac-app-store")]
    pub custom_home_dir: Option<String>,
    #[cfg(feature = "mac-app-store")]
    #[serde(default)]
    pub fallback_to_container: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalAgentLaunch {
    #[cfg(not(feature = "mac-app-store"))]
    #[serde(default)]
    runtime: crate::commands::agent_cli_driver::CliRuntimeLaunchOptions,
    #[cfg(not(feature = "mac-app-store"))]
    tool: crate::commands::agent_tools::AgentNativeToolKind,
    #[cfg(not(feature = "mac-app-store"))]
    provider_session_id: Option<String>,
    #[cfg(not(feature = "mac-app-store"))]
    local_session_id: Option<String>,
    #[cfg(not(feature = "mac-app-store"))]
    native_session: Option<crate::commands::agent_cli_driver::NativeSessionExecution>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalSpawnResult {
    pub agent_started: bool,
    pub session_id: Uuid,
    pub shell_name: String,
    pub initial_cwd: String,
    pub pid: Option<u32>,
    pub session_kind: TerminalSessionKind,
    pub cwd_source: TerminalCwdSource,
    pub interrupt_mode: TerminalInterruptMode,
    pub job_control: bool,
    pub ssh_channel_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_reconnect_key: Option<String>,
}

#[tauri::command]
pub(crate) async fn terminal_list_profiles() -> Result<Vec<ShellProfile>, String> {
    tauri::async_runtime::spawn_blocking(list_profiles)
        .await
        .map_err(|error| format!("Failed to list shell profiles: {error}"))
}

fn resolve_ssh_terminal_secret(
    auth: OpsSshAuth,
    lookup: ops_credentials::CredentialLookup,
) -> Result<Option<String>, String> {
    if let Some(message) = lookup.rebind_error(auth) {
        return Err(message);
    }
    match (auth, lookup) {
        (OpsSshAuth::Agent, _) => Ok(None),
        (
            OpsSshAuth::Password | OpsSshAuth::PrivateKey,
            ops_credentials::CredentialLookup::Bound(secret),
        ) => Ok(Some(secret)),
        #[cfg(feature = "sandboxed-ops-ssh")]
        (OpsSshAuth::Password, ops_credentials::CredentialLookup::Missing) => {
            Err("Save the SSH password before opening this host.".to_owned())
        }
        #[cfg(not(feature = "sandboxed-ops-ssh"))]
        (OpsSshAuth::Password, ops_credentials::CredentialLookup::Missing) => Ok(None),
        (OpsSshAuth::PrivateKey, ops_credentials::CredentialLookup::Missing) => Ok(None),
        (
            _,
            ops_credentials::CredentialLookup::LegacyUnbound
            | ops_credentials::CredentialLookup::BindingMismatch,
        ) => unreachable!("rebind_error handles unbound and mismatched secrets"),
    }
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value, clippy::too_many_lines)]
pub(crate) async fn terminal_spawn(
    app: AppHandle,
    state: State<'_, TerminalState>,
    input: TerminalSpawnInput,
    events: Channel<InvokeResponseBody>,
) -> Result<TerminalSpawnResult, String> {
    {
        let sessions = state
            .sessions
            .lock()
            .map_err(|_| "Terminal session registry lock was poisoned.".to_owned())?;
        if sessions.len() >= MAX_SESSIONS {
            return Err(format!(
                "Maximum number of concurrent terminal sessions ({MAX_SESSIONS}) reached."
            ));
        }
    }

    let session_id = Uuid::new_v4();
    #[cfg(feature = "mac-app-store")]
    if input.agent.is_some() {
        return Err(
            "sandbox_restricted::Agent CLI execution requires the direct desktop edition.".into(),
        );
    }
    #[cfg(not(feature = "mac-app-store"))]
    let (agent_cwd, agent_writer, verified_session, codex_args) = if let Some(agent) = &input.agent
    {
        if input.ssh_host_id.is_some() || input.relative_path.is_some() {
            return Err(
                "invalid_input::A local conversation requires its original directory.".into(),
            );
        }
        crate::commands::agent_cli_driver::ensure_remote_ai_allowed(
            &app.state::<crate::AppState>().store,
            None,
        )
        .await?;
        let cwd = input
            .cwd
            .as_deref()
            .ok_or("invalid_input::Missing agent directory.")?;
        let path = std::fs::canonicalize(cwd)
            .map_err(|_| "invalid_input::Agent directory is unavailable.")?;
        if !path.is_dir() {
            return Err("invalid_input::Agent directory is unavailable.".into());
        }
        let verified_session = if let Some(target) = &agent.native_session {
            Some(
                target
                    .validate(&app, agent.tool, cwd, agent.provider_session_id.as_deref())
                    .await?,
            )
        } else {
            None
        };
        if verified_session
            .as_ref()
            .is_some_and(|session| session.pipeline_read_only)
        {
            return Err("Use Chat for a read-only pipeline review.".into());
        }
        if let Some(session) = &verified_session
            && app
                .state::<crate::AppState>()
                .store
                .target_agent_handoff(&session.repository_id, &session.local_session_id)
                .await
                .map_err(crate::safe_store_error)?
                .is_some_and(|pack| {
                    pack.read_only
                        || pack.state != "acknowledged"
                        || session.provider_session_id.is_none()
                })
        {
            return Err("Use Chat for this restricted or pending handoff conversation.".into());
        }
        let writer = agent
            .provider_session_id
            .as_deref()
            .map(|id| {
                use crate::commands::agent_cli_driver::SessionWriter;
                match &verified_session {
                    Some(session) => {
                        SessionWriter::acquire_for_profile(agent.tool, &session.profile, id)
                    }
                    None => SessionWriter::acquire(agent.tool, id),
                }
            })
            .transpose()?;
        if verified_session.is_none()
            && let Some(id) = &agent.provider_session_id
        {
            let engine = crate::commands::agent_cli_driver::engine_name(agent.tool);
            let profile = crate::commands::local_agent_sessions::engine_profile(engine);
            crate::commands::agent_cli_driver::require_unbound_provider_session(
                &app.state::<crate::AppState>().store,
                agent.tool,
                &profile,
                id,
            )
            .await?;
        }
        let local_writer = verified_session
            .as_ref()
            .map(|session| session.local_session_id.as_str())
            .or(agent.local_session_id.as_deref())
            .map(|id| {
                crate::commands::agent_cli_driver::SessionWriter::acquire_local(agent.tool, id)
            })
            .transpose()?;
        let worktree_writer = (agent.runtime.cli_sandbox.as_deref() != Some("plan_readonly"))
            .then(|| {
                use crate::commands::agent_cli_driver::WorktreeWriter;
                let root = verified_session
                    .as_ref()
                    .and_then(|session| session.worktree_path.as_deref())
                    .map_or(path.as_path(), std::path::Path::new);
                WorktreeWriter::acquire(root, false)
            })
            .transpose()?;
        let codex_args = match (
            &verified_session,
            agent.tool,
            agent.provider_session_id.as_deref(),
        ) {
            (Some(session), crate::commands::agent_tools::AgentNativeToolKind::Codex, Some(id)) => {
                Some((
                    session.profile.clone(),
                    crate::commands::agent_cli_driver::codex_interactive_resume_args(
                        id,
                        &agent.runtime,
                    )?,
                ))
            }
            _ => None,
        };
        (
            Some(path),
            Some((local_writer, writer, worktree_writer)),
            verified_session,
            codex_args,
        )
    } else {
        (None, None, None, None)
    };
    #[cfg(not(feature = "mac-app-store"))]
    let agent_started = codex_args.is_some();
    #[cfg(feature = "mac-app-store")]
    let agent_started = false;
    #[cfg(not(feature = "mac-app-store"))]
    let _worktree_gate = if input.ssh_host_id.is_none() {
        Some(
            crate::code_view::managed_worktree::WORKTREE_ACTIVITY_GATE
                .lock()
                .await,
        )
    } else {
        None
    };
    let version = app.package_info().version.to_string();
    let sessions_ref = Arc::clone(&state.sessions);
    let focus_ref = Arc::clone(&state.focus);
    #[cfg(feature = "mac-app-store")]
    let terminal_home = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("terminal");

    let mut ssh_reconnect_key = None;
    let outcome = if let Some(ssh_host_id) = input.ssh_host_id {
        if let Some(app_state) = app.try_state::<crate::AppState>()
            && crate::effective_settings(&app_state.store, None)
                .await?
                .app
                .privacy
                .offline_mode
        {
            return Err(
                "Offline mode is enabled. Disable offline mode in Settings before opening SSH terminals."
                    .to_owned(),
            );
        }
        let ops = app.state::<OpsState>();
        let (host, all_hosts) = load_host_and_all(&app, &ops, ssh_host_id)?;
        // Use the very same catalog snapshot for authorization, credentials and argv.
        ssh_reconnect_key =
            crate::ops::shell_reconnect_key(&host, &all_hosts, input.ssh_reconnect_key.as_deref())?;
        let prepared = prepare_ssh_host(&host).await?;
        let mut args = build_ssh_base_args(&prepared.profile, &all_hosts, false);
        let control_dir = ssh_channel::configure_master(&mut args);

        let host_id = host.id;
        let auth = host.auth;
        let secret = match auth {
            OpsSshAuth::Agent => None,
            OpsSshAuth::PrivateKey | OpsSshAuth::Password => {
                let binding = ops_credentials::SshSecretBinding::from_profile(&host);
                let lookup = tauri::async_runtime::spawn_blocking(move || {
                    ops_credentials::inspect_secret(host_id, &binding)
                })
                .await
                .map_err(|error| format!("Failed to load SSH credential: {error}"))??;
                resolve_ssh_terminal_secret(auth, lookup)?
            }
        };
        let askpass = match secret.as_deref() {
            Some(value) => Some(crate::connection_security::start_ops_askpass(value)?),
            None => None,
        };

        #[cfg(feature = "sandboxed-ops-ssh")]
        if askpass.is_none() {
            args.extend(["-o".to_owned(), "BatchMode=yes".to_owned()]);
        }
        let remote_integration = host.remote_shell_integration
            == crate::ops::catalog::RemoteShellIntegration::SessionOnly;
        if remote_integration {
            args.push("-t".to_owned());
        }
        args.push("--".to_owned());
        args.push(format!("{}@{}", host.username, host.host));
        if remote_integration {
            args.push(shell::remote_ssh_integration_command());
        }
        let mut trusted_env = HashMap::new();
        if let Some(helper) = &askpass {
            trusted_env.insert(
                "SSH_ASKPASS".to_owned(),
                helper.executable.to_string_lossy().into_owned(),
            );
            trusted_env.insert("SSH_ASKPASS_REQUIRE".to_owned(), "force".to_owned());
            trusted_env.insert("DISPLAY".to_owned(), "nodalstudio:0".to_owned());
            trusted_env.insert("NODAL_SSH_ASKPASS".to_owned(), "1".to_owned());
            trusted_env.insert(
                "NODAL_SSH_ASKPASS_SOCKET".to_owned(),
                helper.socket.to_string_lossy().into_owned(),
            );
            trusted_env.insert("NODAL_SSH_ASKPASS_TOKEN".to_owned(), helper.token.clone());
        }

        let ssh_program = crate::ops::tunnel::ssh_binary();

        let host_name = host.name;
        let extra_env: Option<HashMap<String, String>> = None;
        let cols = input.cols;
        let rows = input.rows;

        tauri::async_runtime::spawn_blocking(move || {
            #[cfg(not(feature = "mac-app-store"))]
            let cwd = resolve_home_dir();
            #[cfg(feature = "mac-app-store")]
            let cwd = shell::sandbox_container_dir(&terminal_home)?;
            let command = build_command(
                ssh_program,
                &args,
                &cwd,
                &version,
                extra_env.as_ref(),
                Some(&trusted_env),
            );
            let metadata = SessionMetadata {
                session_kind: TerminalSessionKind::Ssh,
                cwd_source: TerminalCwdSource::Remote,
                interrupt_mode: TerminalInterruptMode::TtySignal,
                job_control: true,
                terminal_home: None,
                authorized_roots: Vec::new(),
                access_guards: Vec::new(),
            };
            PtySession::spawn_command(
                session_id,
                cwd,
                host_name,
                command,
                cols,
                rows,
                Some(SshTerminalResources {
                    control_dir,
                    cancellation: tokio_util::sync::CancellationToken::new(),
                    host: prepared,
                    _askpass: askpass,
                }),
                metadata,
                move |event| send_stream_event(&events, event),
                move |finished_id| {
                    if let Ok(mut guard) = sessions_ref.lock() {
                        guard.remove(&finished_id);
                    }
                    focus_ref.on_session_ended(finished_id);
                },
            )
        })
        .await
        .map_err(|error| format!("Failed to spawn SSH terminal: {error}"))??
    } else {
        #[cfg(not(feature = "mac-app-store"))]
        let active_project_root = app.state::<ReviewState>().active_project_root();
        tauri::async_runtime::spawn_blocking(move || {
            #[cfg(not(feature = "mac-app-store"))]
            {
                let (cwd, cwd_source) = resolve_initial_cwd_with_source(
                    input.cwd.as_deref(),
                    input.relative_path.as_deref(),
                    active_project_root,
                );
                if agent_cwd
                    .as_ref()
                    .is_some_and(|path| cwd.canonicalize().as_ref().ok() != Some(path))
                {
                    return Err(
                        "session_mismatch::The agent directory is no longer available.".into(),
                    );
                }
                if let Some(session) = &verified_session {
                    crate::commands::local_agent_sessions::recheck_execution_checkout(
                        session, &cwd,
                    )?;
                }
                let metadata = SessionMetadata {
                    session_kind: TerminalSessionKind::Local,
                    cwd_source,
                    interrupt_mode: TerminalInterruptMode::TtySignal,
                    job_control: true,
                    terminal_home: None,
                    authorized_roots: Vec::new(),
                    access_guards: Vec::new(),
                };
                let emit = move |event| send_stream_event(&events, event);
                let finished = move |finished_id| {
                    drop(agent_writer);
                    if let Ok(mut guard) = sessions_ref.lock() {
                        guard.remove(&finished_id);
                    }
                    focus_ref.on_session_ended(finished_id);
                };
                if let Some((profile, args)) = codex_args {
                    use crate::commands::agent_tools::{
                        AgentNativeToolKind, resolve_native_tool_binary,
                    };
                    let binary = resolve_native_tool_binary(AgentNativeToolKind::Codex)
                        .ok_or("tool_not_found::Codex was not found.")?;
                    let command = bound_codex_command(
                        &binary,
                        &args,
                        &cwd,
                        &version,
                        input.env.as_ref(),
                        &profile,
                    )?;
                    return PtySession::spawn_command(
                        session_id,
                        cwd,
                        "codex".into(),
                        command,
                        input.cols,
                        input.rows,
                        None,
                        metadata,
                        emit,
                        finished,
                    );
                }
                PtySession::spawn(
                    session_id,
                    cwd,
                    input.shell.as_deref(),
                    input.cols,
                    input.rows,
                    &version,
                    input.env.as_ref(),
                    None,
                    metadata,
                    emit,
                    finished,
                )
            }
            #[cfg(feature = "mac-app-store")]
            {
                let (program, args, shell_name) = shell::resolve_shell(input.shell.as_deref())?;
                let ctx = shell::resolve_sandbox_terminal_context(
                    &terminal_home,
                    input.cwd.as_deref(),
                    input.custom_home_dir.as_deref(),
                    input.use_user_shell_config,
                    input.fallback_to_container,
                    &shell_name,
                )?;
                let command = build_command(
                    &program,
                    &args,
                    &ctx.cwd,
                    &version,
                    None,
                    Some(&ctx.trusted_env),
                );
                let metadata = SessionMetadata {
                    session_kind: TerminalSessionKind::SandboxLocal,
                    cwd_source: ctx.cwd_source,
                    interrupt_mode: TerminalInterruptMode::OutOfBand,
                    job_control: false,
                    terminal_home: Some(ctx.terminal_home),
                    authorized_roots: ctx.authorized_roots,
                    access_guards: ctx.access_guards,
                };
                PtySession::spawn_command(
                    session_id,
                    ctx.cwd,
                    shell_name,
                    command,
                    input.cols,
                    input.rows,
                    None,
                    metadata,
                    move |event| send_stream_event(&events, event),
                    move |finished_id| {
                        if let Ok(mut guard) = sessions_ref.lock() {
                            guard.remove(&finished_id);
                        }
                        focus_ref.on_session_ended(finished_id);
                    },
                )
            }
        })
        .await
        .map_err(|error| format!("Failed to spawn terminal: {error}"))??
    };

    if let Err(error) = state.insert(session_id, Arc::clone(&outcome.session)) {
        let session = outcome.session;
        let _ = tauri::async_runtime::spawn_blocking(move || session.kill()).await;
        return Err(error);
    }

    Ok(TerminalSpawnResult {
        agent_started,
        session_id,
        shell_name: outcome.shell_name,
        initial_cwd: outcome.initial_cwd,
        pid: outcome.pid,
        session_kind: outcome.session_kind,
        cwd_source: outcome.cwd_source,
        interrupt_mode: outcome.interrupt_mode,
        job_control: outcome.job_control,
        ssh_channel_available: outcome.session.can_open_ssh_channel(),
        ssh_reconnect_key,
    })
}

#[cfg(not(feature = "mac-app-store"))]
fn bound_codex_command(
    binary: &std::path::Path,
    args: &[String],
    cwd: &std::path::Path,
    version: &str,
    extra_env: Option<&HashMap<String, String>>,
    profile: &str,
) -> Result<portable_pty::CommandBuilder, String> {
    let program = binary
        .to_str()
        .ok_or("tool_not_found::Unsupported Codex executable path.")?;
    let mut command = build_command(program, args, cwd, version, extra_env, None);
    // A login shell or a user-supplied environment must not redirect a verified thread to another profile.
    command.env("CODEX_HOME", profile);
    if let Some(path) = crate::commands::agent_tools::resolved_shell_path_env() {
        command.env("PATH", path);
    }
    Ok(command)
}

fn parse_terminal_write_request(
    body: &tauri::ipc::InvokeBody,
    headers: &tauri::http::HeaderMap,
) -> Result<(Uuid, Vec<u8>), String> {
    use tauri::ipc::InvokeBody;

    if let InvokeBody::Json(value) = body
        && value.is_object()
    {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct JsonWritePayload {
            session_id: Uuid,
            data: Vec<u8>,
        }
        let payload: JsonWritePayload = serde_json::from_value(value.clone())
            .map_err(|error| format!("Invalid terminal write payload: {error}"))?;
        return Ok((payload.session_id, payload.data));
    }

    let session_id = headers
        .get("x-nodal-session-id")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| "Missing terminal session header.".to_owned())?
        .parse::<Uuid>()
        .map_err(|_| "Invalid terminal session ID.".to_owned())?;
    let bytes = match body {
        InvokeBody::Raw(bytes) => bytes.clone(),
        // Tauri's postMessage fallback serializes a Uint8Array as a JSON array.
        InvokeBody::Json(value) => serde_json::from_value(value.clone())
            .map_err(|error| format!("Invalid terminal write payload: {error}"))?,
    };
    Ok((session_id, bytes))
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn terminal_write(
    state: State<'_, TerminalState>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let (session_id, data) = parse_terminal_write_request(request.body(), request.headers())?;
    let session = state.get(session_id)?;
    tauri::async_runtime::spawn_blocking(move || session.write(&data))
        .await
        .map_err(|error| format!("Failed to write to terminal: {error}"))?
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn terminal_resize(
    state: State<'_, TerminalState>,
    session_id: Uuid,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let session = state.get(session_id)?;
    tauri::async_runtime::spawn_blocking(move || session.resize(cols, rows))
        .await
        .map_err(|error| format!("Failed to resize terminal: {error}"))?
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_ack(
    state: State<'_, TerminalState>,
    session_id: Uuid,
    bytes: usize,
    parsed_total: Option<u64>,
) {
    if let Ok(session) = state.get(session_id) {
        session.ack(bytes, parsed_total);
    }
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_get_diagnostics(
    state: State<'_, TerminalState>,
    session_id: Uuid,
) -> Result<session::TerminalSessionDiagnostics, String> {
    let session = state.get(session_id)?;
    Ok(session.diagnostics())
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn terminal_classify_command(
    command: String,
    is_remote: bool,
    is_production: bool,
) -> command_policy::TerminalCommandRiskAssessment {
    command_policy::classify_terminal_command(&command, is_remote, is_production)
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn terminal_kill(
    state: State<'_, TerminalState>,
    session_id: Uuid,
) -> Result<(), String> {
    #[cfg(not(feature = "mac-app-store"))]
    let _worktree_gate = crate::code_view::managed_worktree::WORKTREE_ACTIVITY_GATE
        .lock()
        .await;
    let focus = Arc::clone(&state.focus);
    let removed = state.remove(session_id);
    let _ = tauri::async_runtime::spawn_blocking(move || {
        focus.on_session_ended(session_id);
        if let Some(session) = removed {
            session.kill();
        }
    })
    .await;
    Ok(())
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn terminal_report_focus(
    window: tauri::WebviewWindow,
    state: State<'_, TerminalState>,
    input: focus::TerminalFocusReport,
) -> Result<(), String> {
    let window_label = window.label().to_owned();
    let seq = state.focus.next_seq();
    let focus = Arc::clone(&state.focus);
    let sessions = Arc::clone(&state.sessions);
    tauri::async_runtime::spawn_blocking(move || {
        focus.apply_report(seq, &window_label, &input, &sessions)
    })
    .await
    .map_err(|error| format!("Failed to update terminal focus state: {error}"))?
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn terminal_interrupt(
    state: State<'_, TerminalState>,
    session_id: Uuid,
) -> Result<(), String> {
    let session = state.get(session_id)?;
    tauri::async_runtime::spawn_blocking(move || session.interrupt())
        .await
        .map_err(|error| format!("Failed to interrupt terminal session: {error}"))?
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn terminal_report_cwd(
    state: State<'_, TerminalState>,
    session_id: Uuid,
    cwd: String,
) -> Result<Option<String>, String> {
    let session = state.get(session_id)?;
    tauri::async_runtime::spawn_blocking(move || session.report_cwd(&cwd))
        .await
        .map_err(|error| format!("Failed to validate terminal directory: {error}"))
}

#[tauri::command]
pub(crate) async fn terminal_check_folder_access(path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return false;
        }
        let target = std::path::Path::new(trimmed);
        target.is_dir() && crate::file_access::is_authorized(target)
    })
    .await
    .map_err(|error| format!("Failed to check folder access: {error}"))
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn terminal_revoke_folder_access(
    state: State<'_, TerminalState>,
    path: String,
) -> Result<TerminalRevokeFolderResult, String> {
    let trimmed = path.trim().to_owned();
    if trimmed.is_empty() {
        return Ok(TerminalRevokeFolderResult {
            revoked: false,
            active_sessions: 0,
        });
    }
    let active_sessions = state.active_sessions_holding(std::path::Path::new(&trimmed));
    tauri::async_runtime::spawn_blocking(move || {
        crate::file_access::forget(std::path::Path::new(&trimmed))
    })
    .await
    .map_err(|error| format!("Failed to revoke folder access: {error}"))??;
    Ok(TerminalRevokeFolderResult {
        revoked: true,
        active_sessions,
    })
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn terminal_get_cwd(
    state: State<'_, TerminalState>,
    session_id: Uuid,
) -> Result<Option<String>, String> {
    let session = state.get(session_id)?;
    tauri::async_runtime::spawn_blocking(move || session.current_cwd())
        .await
        .map_err(|error| format!("Failed to query terminal directory: {error}"))
}

#[tauri::command]
pub(crate) async fn terminal_open_url(url: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || process::open_external_url(&url))
        .await
        .map_err(|error| format!("Could not open URL: {error}"))?
}

const MAX_CLIPBOARD_TEXT_BYTES: usize = 2 * 1024 * 1024;

#[cfg(target_os = "macos")]
async fn write_system_clipboard_text(app: &AppHandle, text: String) -> Result<(), String> {
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::NSPasteboard;
    use objc2_foundation::{NSArray, NSString};

    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let clipboard = NSPasteboard::generalPasteboard();
        clipboard.clearContents();
        let value = NSString::from_str(&text);
        let object = ProtocolObject::from_ref(&*value);
        let outcome = if clipboard.writeObjects(&NSArray::from_slice(&[object])) {
            Ok(())
        } else {
            Err("Failed to write text to macOS clipboard.".to_owned())
        };
        let _ = sender.send(outcome);
    })
    .map_err(|error| format!("Failed to schedule clipboard write: {error}"))?;
    receiver
        .await
        .map_err(|_| "Clipboard write task was cancelled.".to_owned())?
}

#[cfg(not(target_os = "macos"))]
fn write_system_clipboard_text(
    _app: &AppHandle,
    _text: String,
) -> std::future::Ready<Result<(), String>> {
    std::future::ready(Err(
        "Native clipboard write is not implemented on this platform.".to_owned(),
    ))
}

fn validate_clipboard_text(text: &str) -> Result<(), String> {
    if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
        return Err("Clipboard payload exceeds maximum allowed size.".to_owned());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn terminal_write_clipboard(app: AppHandle, text: String) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    validate_clipboard_text(&text)?;
    write_system_clipboard_text(&app, text).await
}

#[derive(Serialize)]
pub(crate) struct TerminalLocalPath {
    path: String,
    kind: links::LocalPathKind,
}

#[tauri::command]
pub(crate) async fn terminal_resolve_local_path(
    state: State<'_, TerminalState>,
    session_id: Uuid,
    path: String,
    cwd: Option<String>,
) -> Result<Option<TerminalLocalPath>, String> {
    let session = state.get(session_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = session.resolve_link_path(&path, cwd.as_deref().map(std::path::Path::new))?;
        Some(TerminalLocalPath {
            kind: links::path_kind(&path)?,
            path: path.to_str()?.to_owned(),
        })
    })
    .await
    .map_err(|error| format!("Could not resolve terminal path: {error}"))
}

#[tauri::command]
pub(crate) async fn terminal_open_local_path(
    state: State<'_, TerminalState>,
    session_id: Uuid,
    path: String,
) -> Result<(), String> {
    let session = state.get(session_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = session
            .resolve_link_path(&path, None)
            .ok_or("Terminal path is no longer accessible.")?;
        let kind = links::path_kind(&path).ok_or("Terminal path is no longer accessible.")?;
        links::open_path(&path, kind)
    })
    .await
    .map_err(|error| format!("Could not open terminal path: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::process::parse_external_url;
    use super::session::{FlowControl, HIGH_WATERMARK_BYTES, PtySession, TerminalStreamEvent};
    use super::shell::{
        expand_tilde, is_blocked_user_env_key, list_profiles, resolve_initial_cwd,
        shell_display_name,
    };
    use std::path::Path;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use uuid::Uuid;

    #[cfg(not(feature = "mac-app-store"))]
    #[test]
    fn bound_codex_terminal_uses_verified_profile_and_direct_runtime_argv() {
        use crate::commands::agent_cli_driver::{
            CliRuntimeLaunchOptions, codex_interactive_resume_args,
        };
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("worktree with spaces");
        let binary = dir.path().join("local codex");
        let profile = dir.path().join("verified profile");
        let runtime: CliRuntimeLaunchOptions = serde_json::from_value(serde_json::json!({
            "model": "fixture-model", "reasoningEffort": "max", "cliSandbox": "plan_readonly", "fastMode": true,
        })).unwrap();
        let args = codex_interactive_resume_args("native-123", &runtime).unwrap();
        let env = std::collections::HashMap::from([("CODEX_HOME".into(), "other-profile".into())]);
        let cmd = super::bound_codex_command(
            &binary,
            &args,
            &cwd,
            "test",
            Some(&env),
            profile.to_str().unwrap(),
        )
        .unwrap();
        let command_line: Vec<_> = cmd
            .get_argv()
            .iter()
            .map(|arg| arg.to_str().unwrap())
            .collect();
        assert_eq!(
            command_line,
            [
                binary.to_str().unwrap(),
                "resume",
                "native-123",
                "-c",
                "model=\"fixture-model\"",
                "-c",
                "model_reasoning_effort=\"xhigh\"",
                "-c",
                "service_tier=\"fast\"",
                "-c",
                "sandbox_mode=\"read-only\""
            ]
        );
        assert_eq!(
            cmd.get_cwd().map(std::ffi::OsString::as_os_str),
            Some(cwd.as_os_str())
        );
        assert_eq!(cmd.get_env("CODEX_HOME"), Some(profile.as_os_str()));
        assert!(codex_interactive_resume_args("--bad", &runtime).is_err());
    }

    #[test]
    fn terminal_input_accepts_binary_and_both_json_transports() {
        use tauri::{http::HeaderMap, ipc::InvokeBody};

        let session_id = Uuid::new_v4();
        let bytes = "任务\r".as_bytes().to_vec();
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-nodal-session-id",
            session_id.to_string().parse().unwrap(),
        );
        for body in [
            InvokeBody::Raw(bytes.clone()),
            InvokeBody::Json(serde_json::json!(bytes)),
            InvokeBody::Json(serde_json::json!({ "sessionId": session_id, "data": bytes })),
        ] {
            assert_eq!(
                super::parse_terminal_write_request(&body, &headers).unwrap(),
                (session_id, bytes.clone())
            );
        }
        let body = InvokeBody::Json(serde_json::json!([1, 2]));
        assert!(super::parse_terminal_write_request(&body, &HeaderMap::new()).is_err());
        let invalid = InvokeBody::Json(serde_json::json!([256]));
        assert!(super::parse_terminal_write_request(&invalid, &headers).is_err());
    }

    #[test]
    fn clipboard_write_validation_enforces_size_limit() {
        assert!(super::validate_clipboard_text("的设计").is_ok());
        assert!(
            super::validate_clipboard_text(&"a".repeat(super::MAX_CLIPBOARD_TEXT_BYTES)).is_ok()
        );
        assert!(
            super::validate_clipboard_text(&"a".repeat(super::MAX_CLIPBOARD_TEXT_BYTES + 1))
                .is_err()
        );
    }

    #[test]
    fn list_profiles_returns_at_least_one_default() {
        let profiles = list_profiles();
        assert!(!profiles.is_empty());
        assert_eq!(profiles.iter().filter(|p| p.is_default).count(), 1);
    }

    #[test]
    fn resolve_initial_cwd_prefers_requested_then_project_then_home() {
        let temp_a = tempfile::tempdir().expect("tempdir a");
        let temp_b = tempfile::tempdir().expect("tempdir b");
        let sub_dir = temp_b.path().join("Scripts");
        std::fs::create_dir(&sub_dir).expect("create Scripts subdir");
        let nested_file = sub_dir.join("build.sh");
        std::fs::write(&nested_file, "#!/bin/sh\n").expect("create nested file");

        let explicit = resolve_initial_cwd(
            Some(&temp_a.path().to_string_lossy()),
            None,
            Some(temp_b.path().to_path_buf()),
        );
        assert_eq!(explicit, temp_a.path());

        let from_project = resolve_initial_cwd(None, None, Some(temp_b.path().to_path_buf()));
        assert_eq!(from_project, temp_b.path());

        let from_subdir =
            resolve_initial_cwd(None, Some("Scripts"), Some(temp_b.path().to_path_buf()));
        assert_eq!(from_subdir, sub_dir);

        let from_file_uses_parent = resolve_initial_cwd(
            None,
            Some("Scripts/build.sh"),
            Some(temp_b.path().to_path_buf()),
        );
        assert_eq!(from_file_uses_parent, sub_dir);

        let traversal_rejected =
            resolve_initial_cwd(None, Some("../escape"), Some(temp_b.path().to_path_buf()));
        assert_eq!(traversal_rejected, temp_b.path());

        let invalid_falls_back_to_project = resolve_initial_cwd(
            Some("/nonexistent/nodalstudio-terminal-path-xyz"),
            None,
            Some(temp_b.path().to_path_buf()),
        );
        assert_eq!(invalid_falls_back_to_project, temp_b.path());
    }

    #[test]
    fn expand_tilde_handles_home_prefix() {
        let home = Path::new("/Users/tester");
        assert_eq!(expand_tilde("~", home), Path::new("/Users/tester"));
        assert_eq!(
            expand_tilde("~/projects/demo", home),
            Path::new("/Users/tester/projects/demo")
        );
        assert_eq!(expand_tilde("/tmp/demo", home), Path::new("/tmp/demo"));
    }

    #[test]
    fn shell_display_name_extracts_stem() {
        assert_eq!(shell_display_name("/bin/zsh"), "zsh");
        assert_eq!(shell_display_name("/usr/bin/bash"), "bash");
    }

    #[test]
    fn blocked_user_env_keys_reject_loader_and_askpass_injection() {
        assert!(is_blocked_user_env_key("LD_PRELOAD"));
        assert!(is_blocked_user_env_key("dyld_insert_libraries"));
        assert!(is_blocked_user_env_key("SSH_ASKPASS"));
        assert!(is_blocked_user_env_key("NODAL_SSH_ASKPASS_SOCKET"));
        assert!(is_blocked_user_env_key("BASH_ENV"));
        assert!(!is_blocked_user_env_key("TERM"));
        assert!(!is_blocked_user_env_key("MY_APP_FLAG"));
    }

    #[test]
    fn parse_external_url_allows_only_http_and_https_with_host() {
        assert!(parse_external_url("https://example.com/a?b=1&c=2").is_ok());
        assert!(parse_external_url("http://localhost:3000").is_ok());
        assert!(parse_external_url("file:///etc/passwd").is_err());
        assert!(parse_external_url("javascript:alert(1)").is_err());
        assert!(parse_external_url("https://").is_err());
        let huge = format!("https://example.com/{}", "a".repeat(9000));
        assert!(parse_external_url(&huge).is_err());
    }

    #[cfg(all(unix, feature = "mac-app-store"))]
    #[test]
    fn store_terminal_uses_controlled_zdotdir_and_blocks_unauthorized_and_symlink_escape() {
        let fixture = tempfile::tempdir().expect("fixture");
        let home = fixture.path().join("terminal");
        let project = home.join("project");
        let outside = fixture.path().join("outside");
        std::fs::create_dir_all(&project).expect("project");
        std::fs::create_dir_all(&outside).expect("outside");
        let link = home.join("external");
        std::os::unix::fs::symlink(&outside, &link).expect("symlink");

        // 1. Default zsh removes -f and injects controlled ZDOTDIR via trusted_env.
        let (program, args, shell_name) = super::shell::resolve_shell(None).expect("default shell");
        assert_eq!(program, "/bin/zsh");
        assert!(
            args.is_empty(),
            "MAS zsh should not pass -f so ZDOTDIR is loaded"
        );
        assert_eq!(shell_name, "zsh");
        assert!(super::shell::resolve_shell(outside.join("bash").to_str()).is_err());

        // 2. Container subdirectory succeeds without prompting and sets HOME to container.
        let ctx = super::shell::resolve_sandbox_terminal_context(
            &home,
            project.to_str(),
            None,
            false,
            false,
            &shell_name,
        )
        .expect("container project");
        assert_eq!(ctx.cwd, project.canonicalize().expect("project path"));
        assert_eq!(ctx.cwd_source, super::TerminalCwdSource::ContainerFallback);
        assert_eq!(
            ctx.trusted_env["HOME"],
            home.canonicalize().expect("workspace").to_string_lossy()
        );
        let zdotdir = std::path::PathBuf::from(&ctx.trusted_env["ZDOTDIR"]);
        let zshrc = std::fs::read_to_string(zdotdir.join(".zshrc")).expect("builtin zshrc");
        assert!(zshrc.contains("CLICOLOR=1"));
        assert!(zshrc.contains("alias ll='ls -lah'"));
        assert!(zshrc.contains("__nodal_report_directory"));
        assert!(!zshrc.contains("source \"$HOME/.zshrc\""));

        // 3. Optional user shell config hook is only appended when explicitly enabled.
        let ctx_user = super::shell::resolve_sandbox_terminal_context(
            &home,
            None,
            None,
            true,
            false,
            &shell_name,
        )
        .expect("user config hook");
        let zshrc_user = std::fs::read_to_string(
            std::path::PathBuf::from(&ctx_user.trusted_env["ZDOTDIR"]).join(".zshrc"),
        )
        .expect("user zshrc");
        assert!(zshrc_user.contains("source \"$HOME/.zshrc\""));

        // 4. Symlink escaping outside container/authorized scope is blocked with structured error.
        let symlink_err = super::shell::resolve_sandbox_terminal_context(
            &home,
            link.to_str(),
            None,
            false,
            false,
            &shell_name,
        )
        .err()
        .expect("symlink escape must fail");
        assert!(
            symlink_err.contains("[NODAL_TERM_ERR:SYMLINK_ESCAPE]"),
            "unexpected error: {symlink_err}"
        );

        // 5. Unauthorized external folder fails with FOLDER_PERMISSION_REQUIRED, and fallback_to_container recovers.
        let outside_err = super::shell::resolve_sandbox_terminal_context(
            &home,
            outside.to_str(),
            None,
            false,
            false,
            &shell_name,
        )
        .err()
        .expect("unauthorized folder must fail");
        assert!(
            outside_err.contains("[NODAL_TERM_ERR:FOLDER_PERMISSION_REQUIRED]"),
            "unexpected error: {outside_err}"
        );

        let fallback_ctx = super::shell::resolve_sandbox_terminal_context(
            &home,
            outside.to_str(),
            None,
            false,
            true,
            &shell_name,
        )
        .expect("fallback to container");
        assert_eq!(fallback_ctx.cwd, home.canonicalize().expect("workspace"));
        assert_eq!(
            fallback_ctx.cwd_source,
            super::TerminalCwdSource::ContainerFallback
        );
    }

    #[test]
    fn cumulative_credit_is_idempotent_under_every_short_delivery_order() {
        for a in 0..=5 {
            for b in 0..=5 {
                for c in 0..=5 {
                    let flow = FlowControl::new();
                    flow.record_sent(2);
                    flow.acknowledge_through(2);
                    flow.record_sent(2);
                    let mut accepted = 2;
                    for total in [a, b, c] {
                        flow.acknowledge_through(total);
                        if total <= 4 {
                            accepted = accepted.max(total);
                        }
                        assert_eq!(flow.unacked_bytes() as u64, 4 - accepted);
                    }
                }
            }
        }
    }

    #[test]
    fn flow_control_tracks_watermarks_and_wakes_on_ack() {
        let flow = Arc::new(FlowControl::new());
        flow.record_sent(HIGH_WATERMARK_BYTES);
        assert_eq!(flow.unacked_bytes(), HIGH_WATERMARK_BYTES);

        let flow_clone = Arc::clone(&flow);
        let waiter = std::thread::spawn(move || flow_clone.wait_for_capacity());
        std::thread::sleep(Duration::from_millis(20));
        flow.acknowledge(HIGH_WATERMARK_BYTES);

        assert!(waiter.join().expect("waiter thread"));
        assert_eq!(flow.unacked_bytes(), 0);
    }

    #[test]
    fn flow_control_close_releases_backpressure_without_an_ack() {
        let flow = Arc::new(FlowControl::new());
        flow.record_sent(HIGH_WATERMARK_BYTES);
        let reader = Arc::clone(&flow);
        let (tx, rx) = std::sync::mpsc::channel();
        let waiter = std::thread::spawn(move || tx.send(reader.wait_for_capacity()).unwrap());
        assert!(rx.recv_timeout(Duration::from_millis(20)).is_err());
        flow.close();
        assert!(!rx.recv_timeout(Duration::from_secs(2)).unwrap());
        waiter.join().unwrap();
        flow.acknowledge(usize::MAX);
        assert_eq!(flow.unacked_bytes(), 0);
        assert!(!flow.wait_for_capacity());
    }

    #[test]
    fn pty_session_spawns_echoes_resizes_and_exits() {
        let (progress, phases) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            check_native_shell_pty(|phase| {
                let _ = progress.send(phase);
            });
        });
        let mut phase = "starting the test";
        loop {
            match phases.recv_timeout(Duration::from_secs(15)) {
                Ok(next) => phase = next,
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    panic!("Native PTY test timed out while {phase}");
                }
            }
        }
        worker.join().expect("native PTY smoke test");
    }

    fn native_shell_test_context(
        workspace: &Path,
    ) -> (
        std::path::PathBuf,
        Option<super::HashMap<String, String>>,
        super::SessionMetadata,
    ) {
        #[cfg(not(feature = "mac-app-store"))]
        {
            (
                workspace.to_path_buf(),
                None,
                super::SessionMetadata {
                    session_kind: super::TerminalSessionKind::Local,
                    cwd_source: super::TerminalCwdSource::Project,
                    interrupt_mode: super::TerminalInterruptMode::TtySignal,
                    job_control: true,
                    terminal_home: None,
                    authorized_roots: Vec::new(),
                    access_guards: Vec::new(),
                },
            )
        }
        #[cfg(feature = "mac-app-store")]
        {
            let ctx = super::shell::resolve_sandbox_terminal_context(
                workspace, None, None, false, false, "sh",
            )
            .expect("terminal workspace");
            (
                ctx.cwd,
                Some(ctx.trusted_env),
                super::SessionMetadata {
                    session_kind: super::TerminalSessionKind::SandboxLocal,
                    cwd_source: ctx.cwd_source,
                    interrupt_mode: super::TerminalInterruptMode::OutOfBand,
                    job_control: false,
                    terminal_home: Some(ctx.terminal_home),
                    authorized_roots: ctx.authorized_roots,
                    access_guards: ctx.access_guards,
                },
            )
        }
    }

    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    #[test]
    fn managed_zsh_emits_command_marks_and_preserves_login_startup() {
        let temp = tempfile::tempdir().expect("isolated zsh configuration");
        let dotdir = temp.path().join("dotfiles");
        let directory = temp.path().join("A space#中文%");
        std::fs::create_dir(&dotdir).unwrap();
        std::fs::create_dir(&directory).unwrap();
        let output_directory = temp.path().join("B-fixture");
        std::fs::create_dir(&output_directory).unwrap();
        let report = output_directory.join("report.html");
        std::fs::write(&report, "<h1>Terminal fixture</h1>").unwrap();
        for (name, contents) in [
            (
                ".zshenv",
                "print -r -- NODAL_ENV; export NODAL_FIXTURE=preserved\n",
            ),
            (".zprofile", "print -r -- NODAL_PROFILE\n"),
            (
                ".zshrc",
                "print -r -- NODAL_RC; PS1='FIXTURE> '; unsetopt prompt_sp\n",
            ),
            (".zlogin", "print -r -- NODAL_LOGIN\n"),
            (".zlogout", "print -r -- NODAL_LOGOUT\n"),
        ] {
            std::fs::write(dotdir.join(name), contents).unwrap();
        }
        let vars = [("HOME", temp.path()), ("ZDOTDIR", dotdir.as_path())]
            .into_iter()
            .map(|(key, path)| (key.to_owned(), path.to_string_lossy().into_owned()))
            .collect();
        let (_, _, metadata) = native_shell_test_context(temp.path());
        let (tx, rx) = std::sync::mpsc::channel();
        let outcome = PtySession::spawn(
            Uuid::new_v4(),
            directory,
            Some("/bin/zsh"),
            80,
            24,
            "test",
            None,
            Some(&vars),
            metadata,
            move |event| tx.send(event).is_ok(),
            |_| {},
        )
        .expect("spawn isolated login zsh");

        let mut output = String::new();
        let mut read_through = |needle: &str| {
            let deadline = Instant::now() + Duration::from_secs(5);
            while !output.contains(needle) {
                match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                    Ok(TerminalStreamEvent::Data { bytes, .. }) => {
                        outcome.session.ack(bytes.len(), None);
                        output.push_str(&String::from_utf8_lossy(&bytes));
                    }
                    Ok(TerminalStreamEvent::Exit { .. }) | Err(_) => {
                        panic!("Missing {needle:?}: {output:?}")
                    }
                    Ok(TerminalStreamEvent::ConnectionState { .. }) => {}
                    Ok(TerminalStreamEvent::Error { message }) => panic!("PTY error: {message}"),
                }
            }
        };
        read_through("FIXTURE>");
        outcome
            .session
            .write(b"printf 'native-%s\\n' \"$NODAL_FIXTURE\"\n")
            .unwrap();
        read_through("\x1b]133;D;0\x07");
        outcome.session.write(b"false\n").unwrap();
        read_through("\x1b]133;D;1\x07");
        outcome
            .session
            .write(b"builtin cd -q ../B-fixture && print -r -- quiet-$NODAL_FIXTURE && (exit 7)\n")
            .unwrap();
        read_through("\x1b]133;D;7\x07");
        outcome
            .session
            .write(b"printf 'artifact: %s\\n' report.html; read -r fixture_ack; (exit 23)\n")
            .unwrap();
        read_through("artifact: report.html");
        assert!(!outcome.session.is_reaped());
        let linked = outcome
            .session
            .resolve_link_path("report.html", Some(&output_directory))
            .expect("resolve output while the command is waiting for input");
        assert_eq!(linked, report.canonicalize().unwrap());
        assert_eq!(
            super::links::path_kind(&linked),
            Some(super::links::LocalPathKind::Html)
        );
        outcome.session.write(b"done\n").unwrap();
        read_through("\x1b]133;D;23\x07");
        outcome.session.write(b"exit\n").unwrap();
        read_through("NODAL_LOGOUT");
        assert_managed_zsh_output(&output);
    }

    #[cfg(all(target_os = "macos", not(feature = "mac-app-store")))]
    fn assert_managed_zsh_output(output: &str) {
        let mut position = 0;
        for entry in [
            "NODAL_ENV",
            "NODAL_PROFILE",
            "NODAL_RC",
            "NODAL_LOGIN",
            "\x1b]133;A\x07",
            "\x1b]133;C;cmd=printf%20%27native-%25s%5Cn%27%20%22%24NODAL_FIXTURE%22\x07",
            "native-preserved",
            "\x1b]133;D;0\x07",
            "\x1b]133;C;cmd=false\x07",
            "\x1b]133;D;1\x07",
            "quiet-preserved",
            "/B-fixture\x07\x1b]133;D;7\x07",
            "artifact: report.html",
            "\x1b]133;D;23\x07",
            "NODAL_LOGOUT",
        ] {
            position += output[position..]
                .find(entry)
                .unwrap_or_else(|| panic!("Missing or out of order {entry:?}: {output:?}"))
                + entry.len();
            if entry.starts_with("NODAL_") {
                assert_eq!(output.matches(entry).count(), 1);
            }
        }
        assert!(
            output.contains("A%20space%23%E4%B8%AD%E6%96%87%25\x07"),
            "{output:?}"
        );
    }

    fn check_native_shell_pty(report: impl Fn(&'static str)) {
        #[cfg(windows)]
        let (shell, commands): (&str, &[u8]) = ("cmd", b"echo NODAL_PTY_^OK\rexit\r");
        #[cfg(unix)]
        let (shell, commands): (&str, &[u8]) = ("/bin/sh", b"printf 'NODAL_PTY_%s\\n' OK\nexit\n");
        let temp = tempfile::tempdir().expect("tempdir");
        let output = Arc::new(Mutex::new(Vec::<u8>::new()));
        let exited = Arc::new(Mutex::new(false));
        let output_sink = Arc::clone(&output);
        let exited_sink = Arc::clone(&exited);
        let (cwd, trusted_env, metadata) = native_shell_test_context(temp.path());

        report("spawning the shell");
        let outcome = PtySession::spawn(
            Uuid::new_v4(),
            cwd,
            Some(shell),
            80,
            24,
            env!("CARGO_PKG_VERSION"),
            None,
            trusted_env.as_ref(),
            metadata,
            move |event| {
                match event {
                    TerminalStreamEvent::Data { bytes, .. } => {
                        if let Ok(mut buf) = output_sink.lock() {
                            buf.extend_from_slice(&bytes);
                        }
                    }
                    TerminalStreamEvent::Exit { .. } => {
                        if let Ok(mut flag) = exited_sink.lock() {
                            *flag = true;
                        }
                    }
                    TerminalStreamEvent::ConnectionState { .. }
                    | TerminalStreamEvent::Error { .. } => {}
                }
                true
            },
            |_| {},
        )
        .expect("spawn native shell PTY");

        #[cfg(windows)]
        {
            // ConPTY can query the terminal's cursor before processing a resize.
            // The WebView terminal normally replies. Emulate that exchange here.
            report("handling the ConPTY cursor query");
            let cursor_query = b"\x1b[6n";
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let (requested, prompt_ready) = {
                    let output = output.lock().expect("output lock");
                    (
                        output
                            .windows(cursor_query.len())
                            .any(|bytes| bytes == cursor_query),
                        output.contains(&b'>'),
                    )
                };
                if requested {
                    outcome
                        .session
                        .write(b"\x1b[1;1R")
                        .expect("reply to ConPTY cursor query");
                    break;
                }
                if prompt_ready {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "ConPTY did not request a cursor position or show a prompt"
                );
                std::thread::sleep(Duration::from_millis(25));
            }
        }
        report("resizing the PTY");
        outcome.session.resize(100, 30).expect("resize PTY");
        report("writing to the shell");
        outcome.session.write(commands).expect("write to PTY");

        report("waiting for shell output and exit");
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let done = exited.lock().is_ok_and(|g| *g);
            if done {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }

        let captured = String::from_utf8_lossy(&output.lock().expect("output lock")).into_owned();
        assert!(
            captured.contains("NODAL_PTY_OK"),
            "expected echoed token in PTY output, got: {captured:?}"
        );
        assert!(
            *exited.lock().expect("exit lock"),
            "expected a PTY exit event"
        );
        assert!(outcome.session.is_reaped());
        report("releasing the PTY");
        outcome.session.kill();
    }

    #[cfg(unix)]
    #[test]
    fn pty_process_group_interrupt_and_cleanup_leave_no_orphan_children() {
        let temp = tempfile::tempdir().expect("tempdir");
        let pid_file = temp.path().join("child.pid");
        let cwd = temp.path().canonicalize().expect("cwd");
        let metadata = super::SessionMetadata {
            session_kind: super::TerminalSessionKind::SandboxLocal,
            cwd_source: super::TerminalCwdSource::ContainerFallback,
            interrupt_mode: super::TerminalInterruptMode::OutOfBand,
            job_control: false,
            terminal_home: Some(cwd.clone()),
            authorized_roots: Vec::new(),
            access_guards: Vec::new(),
        };
        let mut command = super::shell::build_command(
            "/bin/sh",
            &[
                "-c".to_owned(),
                format!("sleep 30 & echo $! > '{}'; wait", pid_file.display()),
            ],
            &cwd,
            env!("CARGO_PKG_VERSION"),
            None,
            None,
        );
        // Explicitly test set_controlling_tty(false) mode regardless of feature flags.
        command.set_controlling_tty(false);

        let outcome = PtySession::spawn_command(
            Uuid::new_v4(),
            cwd,
            "sh".to_owned(),
            command,
            80,
            24,
            None,
            metadata,
            |_| true,
            |_| {},
        )
        .expect("spawn sh without ctty");

        let deadline = Instant::now() + Duration::from_secs(5);
        let child_pid: i32 = loop {
            if let Ok(raw) = std::fs::read_to_string(&pid_file)
                && let Ok(parsed) = raw.trim().parse::<i32>()
            {
                break parsed;
            }
            assert!(Instant::now() < deadline, "timed out waiting for child pid");
            std::thread::sleep(Duration::from_millis(20));
        };

        // Verify out-of-band interrupt delivers SIGINT to the process group and kill cleans up all descendants.
        outcome
            .session
            .interrupt()
            .expect("interrupt process group");
        outcome.session.kill();

        let cleanup_deadline = Instant::now() + Duration::from_secs(3);
        let pid = rustix::process::Pid::from_raw(child_pid).expect("valid pid");
        loop {
            if rustix::process::test_kill_process(pid).is_err() {
                break;
            }
            assert!(
                Instant::now() < cleanup_deadline,
                "grandchild process {child_pid} leaked as an orphan after PtySession::kill"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    #[test]
    fn identifies_leaked_npm_launcher_env_keys() {
        assert!(super::shell::is_leaked_launcher_env_key(
            "npm_config_prefix"
        ));
        assert!(super::shell::is_leaked_launcher_env_key(
            "NPM_CONFIG_PREFIX"
        ));
        assert!(super::shell::is_leaked_launcher_env_key(
            "npm_config_local_prefix"
        ));
        assert!(super::shell::is_leaked_launcher_env_key(
            "npm_config_global_prefix"
        ));
        assert!(super::shell::is_leaked_launcher_env_key(
            "npm_config_user_agent"
        ));
        assert!(super::shell::is_leaked_launcher_env_key("npm_execpath"));
        assert!(super::shell::is_leaked_launcher_env_key(
            "npm_lifecycle_event"
        ));
        assert!(super::shell::is_leaked_launcher_env_key("npm_package_name"));
        assert!(super::shell::is_leaked_launcher_env_key(
            "pnpm_package_name"
        ));
        assert!(super::shell::is_leaked_launcher_env_key(
            "PNPM_SCRIPT_SRC_DIR"
        ));
        assert!(super::shell::is_leaked_launcher_env_key("BERRY_BIN_FOLDER"));
        assert!(super::shell::is_leaked_launcher_env_key("YARN_WRAP_OUTPUT"));
        assert!(super::shell::is_leaked_launcher_env_key("INIT_CWD"));
        assert!(!super::shell::is_leaked_launcher_env_key(
            "npm_config_registry"
        ));
        assert!(!super::shell::is_leaked_launcher_env_key("NVM_DIR"));
        assert!(!super::shell::is_leaked_launcher_env_key("PATH"));
    }

    #[test]
    fn ssh_terminal_secret_resolution_surfaces_rebind_errors_for_password_and_private_key() {
        use super::OpsSshAuth;
        use super::ops_credentials::CredentialLookup;
        use super::resolve_ssh_terminal_secret;

        assert_eq!(
            resolve_ssh_terminal_secret(OpsSshAuth::Password, CredentialLookup::Bound("pw".into())),
            Ok(Some("pw".into()))
        );
        assert_eq!(
            resolve_ssh_terminal_secret(
                OpsSshAuth::PrivateKey,
                CredentialLookup::Bound("kp".into())
            ),
            Ok(Some("kp".into()))
        );
        assert_eq!(
            resolve_ssh_terminal_secret(OpsSshAuth::PrivateKey, CredentialLookup::Missing),
            Ok(None)
        );

        for auth in [OpsSshAuth::Password, OpsSshAuth::PrivateKey] {
            let legacy_err =
                resolve_ssh_terminal_secret(auth, CredentialLookup::LegacyUnbound).unwrap_err();
            assert!(
                legacy_err.contains("earlier version") && legacy_err.contains("Edit Host"),
                "unexpected legacy error for {auth:?}: {legacy_err}"
            );
            let mismatch_err =
                resolve_ssh_terminal_secret(auth, CredentialLookup::BindingMismatch).unwrap_err();
            assert!(
                mismatch_err.contains("does not match") && mismatch_err.contains("Edit Host"),
                "unexpected mismatch error for {auth:?}: {mismatch_err}"
            );
        }
    }

    #[test]
    fn remote_ssh_integration_command_targets_bash_and_zsh_without_editing_dotfiles() {
        let cmd = super::shell::remote_ssh_integration_command();
        assert!(cmd.contains("bash)"));
        assert!(cmd.contains("zsh)"));
        assert!(cmd.contains("rm -rf -- \"$__NODAL_RC_DIR\""));
        assert!(cmd.contains("exec \"${SHELL:-/bin/sh}\" -l"));
        assert!(cmd.contains("__nodal_pstart"));
        assert!(cmd.contains("__nodal_pend"));
        assert!(cmd.contains("%3F"));
        assert!(cmd.contains("%23"));
        assert!(cmd.contains("133;A"));
        assert!(cmd.contains("133;D;"));
    }

    #[test]
    fn lock_free_flow_control_stress_never_loses_wakeup() {
        use super::session::{FlowControl, HIGH_WATERMARK_BYTES};
        use std::sync::Arc;

        let flow = Arc::new(FlowControl::new());
        let producer_flow = Arc::clone(&flow);
        let consumer_flow = Arc::clone(&flow);

        let chunks = 2_000_usize;
        let chunk_size = 4_096_usize;

        let producer = std::thread::spawn(move || {
            for _ in 0..chunks {
                assert!(producer_flow.wait_for_capacity());
                producer_flow.record_sent(chunk_size);
            }
        });

        let consumer = std::thread::spawn(move || {
            let mut acked = 0_usize;
            let total = chunks * chunk_size;
            while acked < total {
                let pending = consumer_flow.unacked_bytes();
                if pending > 0 {
                    let step = pending.min(HIGH_WATERMARK_BYTES);
                    consumer_flow.acknowledge(step);
                    acked += step;
                } else {
                    std::thread::yield_now();
                }
            }
        });

        producer.join().expect("producer must not deadlock");
        consumer.join().expect("consumer must drain all bytes");
        assert_eq!(flow.unacked_bytes(), 0);
    }

    #[cfg(all(unix, not(feature = "mac-app-store")))]
    #[test]
    fn prepares_bash_and_fish_local_shell_integration() {
        let mut args = vec!["-l".to_owned()];
        let mut trusted = std::collections::HashMap::new();
        let bash_dir = super::shell::prepare_bash_integration(&mut args, &mut trusted)
            .expect("bash integration preparation should succeed")
            .expect("expected bash integration tempdir");
        assert_eq!(args.first().map(String::as_str), Some("--rcfile"));
        assert_eq!(args.get(2).map(String::as_str), Some("-i"));
        assert_eq!(
            trusted.get("NODAL_BASH_LOGIN").map(String::as_str),
            Some("1")
        );
        assert!(bash_dir.path().join("init.bash").is_file());

        let mut fish_cmd = portable_pty::CommandBuilder::new("fish");
        let fish_dir = super::shell::install_fish_integration(&mut fish_cmd)
            .expect("fish integration should succeed");
        assert!(
            fish_dir
                .path()
                .join("fish")
                .join("vendor_conf.d")
                .join("nodalstudio.fish")
                .is_file()
        );
        let xdg = fish_cmd
            .get_env("XDG_DATA_DIRS")
            .and_then(|value| value.to_str())
            .expect("XDG_DATA_DIRS should be configured");
        assert!(xdg.starts_with(&fish_dir.path().to_string_lossy().to_string()));
    }

    #[test]
    fn ssh_transport_exposes_capabilities_and_cancellation() {
        let cancel = tokio_util::sync::CancellationToken::new();
        let transport = super::ssh_channel::SshSessionTransport::open_ssh(
            std::path::PathBuf::from("/tmp/ns-test-socket"),
            cancel.clone(),
        );
        assert!(transport.capabilities().exec_channel);
        assert!(!transport.capabilities().shared_node_pool);
        assert_eq!(
            transport.socket_path(),
            std::path::Path::new("/tmp/ns-test-socket")
        );
        cancel.cancel();
        assert!(transport.cancellation().is_cancelled());
    }
}
