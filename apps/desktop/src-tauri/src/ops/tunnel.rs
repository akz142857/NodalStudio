//! Multi-tunnel OpenSSH manager with port conflict preflight, live status events, and auto-reconnect.
use std::collections::{HashMap, VecDeque};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::catalog::{
    OpsSshAuth, PortForwardKind, PortForwardRule, SshHostProfile, valid_hostname, valid_proxy_jump,
    valid_username,
};
use super::credentials;

pub(crate) struct PreparedSshHost {
    pub(crate) profile: SshHostProfile,
    #[cfg(feature = "sandboxed-ops-ssh")]
    _files: tempfile::TempDir,
}

impl PreparedSshHost {
    #[cfg_attr(not(feature = "sandboxed-ops-ssh"), allow(clippy::unnecessary_wraps))]
    pub(crate) fn new(host: &SshHostProfile) -> Result<Self, String> {
        #[cfg(feature = "sandboxed-ops-ssh")]
        {
            validate_sandbox_host(host)?;
            let files = tempfile::Builder::new()
                .prefix("ns")
                .tempdir()
                .map_err(|e| format!("Could not create the private SSH directory: {e}"))?;
            let mut profile = host.clone();
            profile.known_hosts_path = copy_authorized_file(
                host.known_hosts_path.as_deref(),
                &files.path().join("known_hosts"),
            )?;
            if host.auth == OpsSshAuth::PrivateKey {
                profile.private_key_path = copy_authorized_file(
                    host.private_key_path.as_deref(),
                    &files.path().join("identity"),
                )?;
            }
            Ok(Self {
                profile,
                _files: files,
            })
        }
        #[cfg(not(feature = "sandboxed-ops-ssh"))]
        Ok(Self {
            profile: host.clone(),
        })
    }
}

pub(crate) async fn prepare_ssh_host(host: &SshHostProfile) -> Result<PreparedSshHost, String> {
    let host = host.clone();
    tauri::async_runtime::spawn_blocking(move || PreparedSshHost::new(&host))
        .await
        .map_err(|error| format!("Could not prepare SSH authentication: {error}"))?
}

#[cfg(feature = "sandboxed-ops-ssh")]
pub(crate) fn validate_sandbox_host(host: &SshHostProfile) -> Result<(), String> {
    use std::path::Path;

    if host.auth == OpsSshAuth::Agent {
        return Err("Select an SSH private key or password in the App Store edition.".to_owned());
    }
    if host.proxy_jump_host_id.is_some()
        || host
            .proxy_jump_raw
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
    {
        return Err("ProxyJump is unavailable in the App Store edition.".to_owned());
    }
    let absolute_file = |path: Option<&str>| path.is_some_and(|path| Path::new(path).is_absolute());
    if !absolute_file(host.known_hosts_path.as_deref()) {
        return Err(crate::connection_security::MAS_KNOWN_HOSTS_REQUIRED.to_owned());
    }
    if host.auth == OpsSshAuth::PrivateKey && !absolute_file(host.private_key_path.as_deref()) {
        return Err("Choose and authorize an SSH private key file.".to_owned());
    }
    Ok(())
}

#[cfg(feature = "sandboxed-ops-ssh")]
fn copy_authorized_file(
    source: Option<&str>,
    destination: &std::path::Path,
) -> Result<Option<String>, String> {
    use std::{
        fs::{File, OpenOptions},
        io,
        os::unix::fs::OpenOptionsExt,
        path::Path,
    };

    let Some(source) = source else {
        return Ok(None);
    };
    let source = Path::new(source);
    let _access = crate::file_access::access(source)?;
    if !source.is_file() {
        return Err("Choose a readable SSH file in the system picker.".to_owned());
    }
    let mut original =
        File::open(source).map_err(|e| format!("Could not open the selected SSH file: {e}"))?;
    let mut copy = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(destination)
        .map_err(|e| format!("Could not prepare the selected SSH file: {e}"))?;
    io::copy(&mut original, &mut copy)
        .map_err(|e| format!("Could not prepare the selected SSH file: {e}"))?;
    Ok(Some(destination.to_string_lossy().into_owned()))
}

#[cfg(feature = "sandboxed-ops-ssh")]
fn sandbox_ssh_options(host: &SshHostProfile) -> Vec<String> {
    let known_hosts = host.known_hosts_path.as_deref().unwrap_or("/dev/null");
    let quoted = known_hosts
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%");
    vec![
        "-F".to_owned(),
        "/dev/null".to_owned(),
        "-o".to_owned(),
        "IdentityAgent=none".to_owned(),
        "-o".to_owned(),
        "ForwardAgent=no".to_owned(),
        "-o".to_owned(),
        "KbdInteractiveAuthentication=no".to_owned(),
        "-o".to_owned(),
        "GlobalKnownHostsFile=none".to_owned(),
        "-o".to_owned(),
        "StrictHostKeyChecking=yes".to_owned(),
        "-o".to_owned(),
        format!("UserKnownHostsFile=\"{quoted}\""),
        "-o".to_owned(),
        "NumberOfPasswordPrompts=1".to_owned(),
    ]
}

pub(crate) const TUNNEL_STATUS_EVENT: &str = "nodalstudio-ops-tunnel-status";
const MAX_LOG_LINES: usize = 120;
const MAX_LOG_LINE_CHARS: usize = 1024;
const BACKOFF_SECONDS: &[u64] = &[1, 2, 5, 10, 15];
const READY_FALLBACK_SECONDS: u64 = 8;
const STOP_WAIT_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TunnelConnectionState {
    Disconnected,
    Connecting,
    Connected,
    Reconnecting,
    Error,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostTunnelRuntime {
    pub host_id: Uuid,
    pub state: TunnelConnectionState,
    pub active_rule_ids: Vec<Uuid>,
    pub connected_at: Option<u64>,
    pub last_error: Option<String>,
    pub recent_logs: Vec<String>,
}

impl HostTunnelRuntime {
    pub(crate) fn disconnected(host_id: Uuid) -> Self {
        Self {
            host_id,
            state: TunnelConnectionState::Disconnected,
            active_rule_ids: Vec::new(),
            connected_at: None,
            last_error: None,
            recent_logs: Vec::new(),
        }
    }
}

struct RunningTunnel {
    run_id: u64,
    cancel: CancellationToken,
    done: Arc<Notify>,
}

#[derive(Default)]
pub(crate) struct OpsTunnelManager {
    next_run_id: AtomicU64,
    running: Arc<Mutex<HashMap<Uuid, RunningTunnel>>>,
    statuses: Arc<Mutex<HashMap<Uuid, HostTunnelRuntime>>>,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|dur| u64::try_from(dur.as_millis()).ok())
        .unwrap_or(0)
}

pub(crate) fn expand_key_path(raw: &str) -> PathBuf {
    #[cfg(windows)]
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);
    #[cfg(not(windows))]
    let home = std::env::var_os("HOME").map(PathBuf::from);

    if let Some(home_dir) = home {
        if raw == "~" {
            return home_dir;
        }
        if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
            return home_dir.join(rest);
        }
    }
    PathBuf::from(raw)
}

fn resolve_proxy_jump(host: &SshHostProfile, all_hosts: &[SshHostProfile]) -> Option<String> {
    if let Some(jump_id) = host.proxy_jump_host_id
        && let Some(jump) = all_hosts.iter().find(|item| item.id == jump_id)
    {
        return Some(format!("{}@{}:{}", jump.username, jump.host, jump.port));
    }
    host.proxy_jump_raw
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

pub(crate) fn build_ssh_base_args(
    host: &SshHostProfile,
    all_hosts: &[SshHostProfile],
    non_interactive: bool,
) -> Vec<String> {
    let mut args = vec![
        "-p".to_owned(),
        host.port.to_string(),
        "-o".to_owned(),
        "ServerAliveInterval=15".to_owned(),
        "-o".to_owned(),
        "ServerAliveCountMax=3".to_owned(),
        "-o".to_owned(),
        "ConnectTimeout=15".to_owned(),
        "-o".to_owned(),
        "ForwardAgent=no".to_owned(),
    ];
    #[cfg(feature = "sandboxed-ops-ssh")]
    args.extend(sandbox_ssh_options(host));
    #[cfg(not(feature = "sandboxed-ops-ssh"))]
    args.extend([
        "-o".to_owned(),
        "StrictHostKeyChecking=accept-new".to_owned(),
    ]);

    if non_interactive {
        args.push("-N".to_owned());
        args.push("-v".to_owned());
        args.push("-o".to_owned());
        args.push("ExitOnForwardFailure=yes".to_owned());
    } else {
        args.push(
            if cfg!(feature = "sandboxed-ops-ssh") {
                "-tt"
            } else {
                "-t"
            }
            .to_owned(),
        );
    }

    match host.auth {
        OpsSshAuth::Agent => {
            if non_interactive {
                args.push("-o".to_owned());
                args.push("BatchMode=yes".to_owned());
            }
        }
        OpsSshAuth::PrivateKey => {
            if let Some(key_path) = host.private_key_path.as_deref() {
                let expanded = expand_key_path(key_path);
                args.push("-i".to_owned());
                args.push(expanded.to_string_lossy().into_owned());
                args.push("-o".to_owned());
                args.push("IdentitiesOnly=yes".to_owned());
            }
        }
        OpsSshAuth::Password => {
            args.push("-o".to_owned());
            args.push("PubkeyAuthentication=no".to_owned());
            args.push("-o".to_owned());
            args.push("PreferredAuthentications=password,keyboard-interactive".to_owned());
        }
    }

    if let Some(jump) = resolve_proxy_jump(host, all_hosts) {
        args.push("-J".to_owned());
        args.push(jump);
    }

    args
}

fn format_ssh_host(host: &str) -> String {
    if host.contains(':') && !(host.starts_with('[') && host.ends_with(']')) {
        format!("[{host}]")
    } else {
        host.to_owned()
    }
}

pub(crate) fn format_forward_flag(rule: &PortForwardRule) -> Option<(String, String)> {
    let bind_host = format_ssh_host(&rule.bind_host);
    match rule.kind {
        PortForwardKind::Local => {
            let target_host = format_ssh_host(rule.target_host.as_deref().unwrap_or("127.0.0.1"));
            let target_port = rule.target_port?;
            Some((
                "-L".to_owned(),
                format!("{bind_host}:{}:{target_host}:{target_port}", rule.bind_port),
            ))
        }
        PortForwardKind::Remote => {
            let target_host = format_ssh_host(rule.target_host.as_deref().unwrap_or("127.0.0.1"));
            let target_port = rule.target_port?;
            Some((
                "-R".to_owned(),
                format!("{bind_host}:{}:{target_host}:{target_port}", rule.bind_port),
            ))
        }
        PortForwardKind::Dynamic => {
            Some(("-D".to_owned(), format!("{bind_host}:{}", rule.bind_port)))
        }
    }
}

pub(crate) fn build_tunnel_args(
    host: &SshHostProfile,
    all_hosts: &[SshHostProfile],
) -> Result<(Vec<String>, Vec<Uuid>), String> {
    let enabled: Vec<&PortForwardRule> = host.tunnels.iter().filter(|rule| rule.enabled).collect();
    if enabled.is_empty() {
        return Err("Enable at least one port forwarding rule before starting tunnels.".to_owned());
    }

    let mut args = build_ssh_base_args(host, all_hosts, true);
    let mut rule_ids = Vec::with_capacity(enabled.len());
    for rule in enabled {
        if let Some((flag, spec)) = format_forward_flag(rule) {
            args.push(flag);
            args.push(spec);
            rule_ids.push(rule.id);
        }
    }
    args.push("--".to_owned());
    args.push(format!("{}@{}", host.username, host.host));
    Ok((args, rule_ids))
}

pub(crate) fn build_copyable_ssh_command(
    host: &SshHostProfile,
    all_hosts: &[SshHostProfile],
    include_tunnels: bool,
) -> String {
    let mut parts = vec!["ssh".to_owned()];
    #[cfg(feature = "sandboxed-ops-ssh")]
    parts.extend(
        sandbox_ssh_options(host)
            .iter()
            .map(|value| shell_quote(value)),
    );
    if host.port != 22 {
        parts.push("-p".to_owned());
        parts.push(host.port.to_string());
    }
    if host.auth == OpsSshAuth::PrivateKey
        && let Some(key) = host.private_key_path.as_deref()
    {
        parts.push("-i".to_owned());
        parts.push(shell_quote(key));
    }
    if let Some(jump) = resolve_proxy_jump(host, all_hosts) {
        parts.push("-J".to_owned());
        parts.push(shell_quote(&jump));
    }
    if include_tunnels {
        let enabled: Vec<&PortForwardRule> =
            host.tunnels.iter().filter(|rule| rule.enabled).collect();
        if !enabled.is_empty() {
            parts.push("-N".to_owned());
            for rule in enabled {
                if let Some((flag, spec)) = format_forward_flag(rule) {
                    parts.push(flag);
                    parts.push(shell_quote(&spec));
                }
            }
        }
    }
    parts.push(shell_quote(&format!("{}@{}", host.username, host.host)));
    parts.join(" ")
}

fn shell_quote(raw: &str) -> String {
    if raw
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || "/._-~:@".contains(ch))
    {
        raw.to_owned()
    } else {
        format!("'{}'", raw.replace('\'', "'\\''"))
    }
}

pub(crate) fn preflight_local_ports(rules: &[PortForwardRule]) -> Result<(), String> {
    for rule in rules {
        if !rule.enabled {
            continue;
        }
        if !matches!(rule.kind, PortForwardKind::Local | PortForwardKind::Dynamic) {
            continue;
        }
        let bind_addr = format!("{}:{}", rule.bind_host, rule.bind_port);
        if let Err(error) = TcpListener::bind(&bind_addr) {
            return Err(format!(
                "Local port {bind_addr} is already in use or unavailable ({error})."
            ));
        }
    }
    Ok(())
}

pub(crate) fn ssh_binary() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "/usr/bin/ssh"
    }
    #[cfg(not(target_os = "macos"))]
    {
        "ssh"
    }
}

fn update_and_emit(
    app: &AppHandle,
    statuses: &Arc<Mutex<HashMap<Uuid, HostTunnelRuntime>>>,
    runtime: HostTunnelRuntime,
) {
    if let Ok(mut guard) = statuses.lock() {
        guard.insert(runtime.host_id, runtime.clone());
    }
    let _ = app.emit(TUNNEL_STATUS_EVENT, runtime);
}

fn is_ready_log_line(line: &str) -> bool {
    line.contains("Entering interactive session")
        || line.contains("Authenticated to ")
        || line.contains("Local forwarding listening on")
        || line.contains("Allocated port")
        || line.contains("forwarding success")
}

fn is_current_run(
    running: &Arc<Mutex<HashMap<Uuid, RunningTunnel>>>,
    host_id: Uuid,
    run_id: u64,
) -> bool {
    running.lock().is_ok_and(|guard| {
        guard
            .get(&host_id)
            .is_some_and(|entry| entry.run_id == run_id)
    })
}

fn finish_run(
    running: &Arc<Mutex<HashMap<Uuid, RunningTunnel>>>,
    host_id: Uuid,
    run_id: u64,
    done: &Notify,
) {
    if let Ok(mut guard) = running.lock()
        && guard
            .get(&host_id)
            .is_some_and(|entry| entry.run_id == run_id)
    {
        guard.remove(&host_id);
    }
    done.notify_waiters();
}

fn update_and_emit_if_current(
    app: &AppHandle,
    running: &Arc<Mutex<HashMap<Uuid, RunningTunnel>>>,
    statuses: &Arc<Mutex<HashMap<Uuid, HostTunnelRuntime>>>,
    run_id: u64,
    runtime: HostTunnelRuntime,
) {
    if !is_current_run(running, runtime.host_id, run_id) {
        return;
    }
    update_and_emit(app, statuses, runtime);
}

fn summarize_error_line(lines: &VecDeque<String>) -> Option<String> {
    for line in lines.iter().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("debug1:") || trimmed.starts_with("debug2:") {
            continue;
        }
        return Some(trimmed.to_owned());
    }
    lines.back().cloned()
}

pub(crate) fn resolve_tunnel_secret(
    auth: OpsSshAuth,
    lookup: credentials::CredentialLookup,
) -> Result<Option<String>, String> {
    if let Some(message) = lookup.rebind_error(auth) {
        return Err(message);
    }
    match (auth, lookup) {
        (OpsSshAuth::Agent, _)
        | (OpsSshAuth::PrivateKey, credentials::CredentialLookup::Missing) => Ok(None),
        (
            OpsSshAuth::Password | OpsSshAuth::PrivateKey,
            credentials::CredentialLookup::Bound(secret),
        ) => Ok(Some(secret)),
        (OpsSshAuth::Password, credentials::CredentialLookup::Missing) => {
            Err("Save the SSH password before starting tunnels for this host.".to_owned())
        }
        (
            _,
            credentials::CredentialLookup::LegacyUnbound
            | credentials::CredentialLookup::BindingMismatch,
        ) => unreachable!("rebind_error handles unbound and mismatched secrets"),
    }
}

impl OpsTunnelManager {
    pub(crate) fn record_error(&self, app: &AppHandle, host_id: Uuid, message: String) {
        update_and_emit(
            app,
            &self.statuses,
            HostTunnelRuntime {
                host_id,
                state: TunnelConnectionState::Error,
                active_rule_ids: Vec::new(),
                connected_at: None,
                last_error: Some(message.clone()),
                recent_logs: vec![message],
            },
        );
    }

    pub(crate) fn list_statuses(&self) -> Vec<HostTunnelRuntime> {
        self.statuses
            .lock()
            .map(|guard| guard.values().cloned().collect())
            .unwrap_or_default()
    }

    pub(crate) fn is_active(&self, host_id: Uuid) -> bool {
        self.running
            .lock()
            .is_ok_and(|guard| guard.contains_key(&host_id))
    }

    #[allow(clippy::too_many_lines)]
    pub(crate) async fn connect(
        &self,
        app: AppHandle,
        host: &SshHostProfile,
        all_hosts: &[SshHostProfile],
    ) -> Result<HostTunnelRuntime, String> {
        let prepared = prepare_ssh_host(host).await?;
        let (args, active_rule_ids) = build_tunnel_args(&prepared.profile, all_hosts)?;
        let host_id = host.id;
        let auth = host.auth;
        let secret = match auth {
            OpsSshAuth::Agent => None,
            OpsSshAuth::PrivateKey | OpsSshAuth::Password => {
                let binding = credentials::SshSecretBinding::from_profile(host);
                let lookup = tauri::async_runtime::spawn_blocking(move || {
                    credentials::inspect_secret(host_id, &binding)
                })
                .await
                .map_err(|error| format!("Failed to load SSH credential: {error}"))??;
                resolve_tunnel_secret(auth, lookup)?
            }
        };

        // Stop any existing runner and wait briefly for it to release its local bound ports
        // before running port preflight so we don't collide with ourselves.
        if let Some(prev_done) = self.disconnect_internal(host.id) {
            let _ = tokio::time::timeout(STOP_WAIT_TIMEOUT, prev_done.notified()).await;
        }
        let tunnels_for_preflight = host.tunnels.clone();
        tauri::async_runtime::spawn_blocking(move || preflight_local_ports(&tunnels_for_preflight))
            .await
            .map_err(|error| format!("Failed to preflight tunnel ports: {error}"))??;

        let run_id = self.next_run_id.fetch_add(1, Ordering::Relaxed) + 1;
        let cancel = CancellationToken::new();
        let child_cancel = cancel.clone();
        let done = Arc::new(Notify::new());
        let done_for_task = Arc::clone(&done);
        if let Ok(mut guard) = self.running.lock()
            && let Some(replaced) = guard.insert(
                host.id,
                RunningTunnel {
                    run_id,
                    cancel,
                    done,
                },
            )
        {
            replaced.cancel.cancel();
        }

        let initial = HostTunnelRuntime {
            host_id: host.id,
            state: TunnelConnectionState::Connecting,
            active_rule_ids: active_rule_ids.clone(),
            connected_at: None,
            last_error: None,
            recent_logs: vec![format!(
                "Starting {} tunnel(s) via {}@{}:{}…",
                active_rule_ids.len(),
                host.username,
                host.host,
                host.port
            )],
        };
        update_and_emit_if_current(&app, &self.running, &self.statuses, run_id, initial.clone());

        let running = Arc::clone(&self.running);
        let statuses = Arc::clone(&self.statuses);
        let auto_reconnect = host.auto_reconnect;
        let rules_for_preflight = host.tunnels.clone();

        tauri::async_runtime::spawn(async move {
            #[cfg(feature = "sandboxed-ops-ssh")]
            let _prepared = prepared;
            let mut attempt: usize = 0;
            let mut logs: VecDeque<String> = VecDeque::with_capacity(MAX_LOG_LINES);

            loop {
                if child_cancel.is_cancelled() {
                    break;
                }

                if attempt > 0 {
                    let wait_secs = BACKOFF_SECONDS
                        .get(attempt.saturating_sub(1))
                        .copied()
                        .unwrap_or(15);
                    push_log(&mut logs, format!("Reconnecting in {wait_secs}s…"));
                    update_and_emit_if_current(
                        &app,
                        &running,
                        &statuses,
                        run_id,
                        HostTunnelRuntime {
                            host_id,
                            state: TunnelConnectionState::Reconnecting,
                            active_rule_ids: active_rule_ids.clone(),
                            connected_at: None,
                            last_error: summarize_error_line(&logs),
                            recent_logs: logs.iter().cloned().collect(),
                        },
                    );
                    tokio::select! {
                        () = child_cancel.cancelled() => break,
                        () = tokio::time::sleep(Duration::from_secs(wait_secs)) => {}
                    }
                    if child_cancel.is_cancelled() {
                        break;
                    }
                    let rules = rules_for_preflight.clone();
                    let preflight =
                        tauri::async_runtime::spawn_blocking(move || preflight_local_ports(&rules))
                            .await
                            .unwrap_or_else(|err| Err(format!("Port preflight failed: {err}")));
                    if let Err(port_err) = preflight {
                        push_log(&mut logs, port_err.clone());
                        update_and_emit_if_current(
                            &app,
                            &running,
                            &statuses,
                            run_id,
                            HostTunnelRuntime {
                                host_id,
                                state: TunnelConnectionState::Error,
                                active_rule_ids: Vec::new(),
                                connected_at: None,
                                last_error: Some(port_err),
                                recent_logs: logs.iter().cloned().collect(),
                            },
                        );
                        break;
                    }
                }

                let askpass = match secret.as_deref() {
                    Some(value) => match crate::connection_security::start_ops_askpass(value) {
                        Ok(helper) => Some(helper),
                        Err(error) => {
                            push_log(&mut logs, error.clone());
                            update_and_emit_if_current(
                                &app,
                                &running,
                                &statuses,
                                run_id,
                                HostTunnelRuntime {
                                    host_id,
                                    state: TunnelConnectionState::Error,
                                    active_rule_ids: Vec::new(),
                                    connected_at: None,
                                    last_error: Some(error),
                                    recent_logs: logs.iter().cloned().collect(),
                                },
                            );
                            break;
                        }
                    },
                    None => None,
                };

                let mut cmd = Command::new(ssh_binary());
                #[cfg(feature = "sandboxed-ops-ssh")]
                if askpass.is_none() {
                    cmd.args(["-o", "BatchMode=yes"]);
                }
                cmd.args(&args)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .kill_on_drop(true);

                if let Some(helper) = &askpass {
                    cmd.env("SSH_ASKPASS", &helper.executable)
                        .env("SSH_ASKPASS_REQUIRE", "force")
                        .env("DISPLAY", "nodalstudio:0")
                        .env("NODAL_SSH_ASKPASS", "1")
                        .env("NODAL_SSH_ASKPASS_SOCKET", &helper.socket)
                        .env("NODAL_SSH_ASKPASS_TOKEN", &helper.token);
                }

                let mut child = match cmd.spawn() {
                    Ok(proc) => proc,
                    Err(error) => {
                        let msg = format!("Could not launch ssh: {error}");
                        push_log(&mut logs, msg.clone());
                        update_and_emit_if_current(
                            &app,
                            &running,
                            &statuses,
                            run_id,
                            HostTunnelRuntime {
                                host_id,
                                state: TunnelConnectionState::Error,
                                active_rule_ids: Vec::new(),
                                connected_at: None,
                                last_error: Some(msg),
                                recent_logs: logs.iter().cloned().collect(),
                            },
                        );
                        break;
                    }
                };

                let mut stderr_lines = child.stderr.take().map(|err| BufReader::new(err).lines());
                let mut marked_connected = false;
                let ready_timer = tokio::time::sleep(Duration::from_secs(READY_FALLBACK_SECONDS));
                tokio::pin!(ready_timer);

                let exit_status = loop {
                    tokio::select! {
                        () = child_cancel.cancelled() => {
                            let _ = child.kill().await;
                            let _ = child.wait().await;
                            break None;
                        }
                        () = &mut ready_timer, if !marked_connected => {
                            marked_connected = true;
                            attempt = 0;
                            update_and_emit_if_current(
                                &app,
                                &running,
                                &statuses,
                                run_id,
                                HostTunnelRuntime {
                                    host_id,
                                    state: TunnelConnectionState::Connected,
                                    active_rule_ids: active_rule_ids.clone(),
                                    connected_at: Some(now_epoch_ms()),
                                    last_error: None,
                                    recent_logs: logs.iter().cloned().collect(),
                                },
                            );
                        }
                        line = async {
                            match &mut stderr_lines {
                                Some(reader) => reader.next_line().await.ok().flatten(),
                                None => std::future::pending().await,
                            }
                        } => {
                            if let Some(text) = line {
                                let ready = is_ready_log_line(&text);
                                push_log(&mut logs, text);
                                if ready && !marked_connected {
                                    marked_connected = true;
                                    attempt = 0;
                                    update_and_emit_if_current(
                                        &app,
                                        &running,
                                        &statuses,
                                        run_id,
                                        HostTunnelRuntime {
                                            host_id,
                                            state: TunnelConnectionState::Connected,
                                            active_rule_ids: active_rule_ids.clone(),
                                            connected_at: Some(now_epoch_ms()),
                                            last_error: None,
                                            recent_logs: logs.iter().cloned().collect(),
                                        },
                                    );
                                }
                            } else {
                                stderr_lines = None;
                            }
                        }
                        status = child.wait() => {
                            break Some(status);
                        }
                    }
                };

                drop(askpass);

                if child_cancel.is_cancelled() {
                    update_and_emit_if_current(
                        &app,
                        &running,
                        &statuses,
                        run_id,
                        HostTunnelRuntime::disconnected(host_id),
                    );
                    break;
                }

                let reason = match exit_status {
                    Some(Ok(code)) => summarize_error_line(&logs)
                        .unwrap_or_else(|| format!("SSH tunnel exited ({code}).")),
                    Some(Err(err)) => format!("SSH tunnel wait error: {err}"),
                    None => "SSH tunnel disconnected.".to_owned(),
                };
                push_log(&mut logs, reason.clone());

                if !auto_reconnect || !marked_connected {
                    update_and_emit_if_current(
                        &app,
                        &running,
                        &statuses,
                        run_id,
                        HostTunnelRuntime {
                            host_id,
                            state: TunnelConnectionState::Error,
                            active_rule_ids: Vec::new(),
                            connected_at: None,
                            last_error: Some(reason),
                            recent_logs: logs.iter().cloned().collect(),
                        },
                    );
                    break;
                }

                attempt = attempt.saturating_add(1);
            }

            finish_run(&running, host_id, run_id, &done_for_task);
        });

        Ok(initial)
    }

    fn disconnect_internal(&self, host_id: Uuid) -> Option<Arc<Notify>> {
        if let Ok(mut guard) = self.running.lock()
            && let Some(entry) = guard.remove(&host_id)
        {
            entry.cancel.cancel();
            return Some(entry.done);
        }
        None
    }

    pub(crate) fn disconnect(&self, app: &AppHandle, host_id: Uuid) {
        let _ = self.disconnect_internal(host_id);
        update_and_emit(
            app,
            &self.statuses,
            HostTunnelRuntime::disconnected(host_id),
        );
    }

    pub(crate) fn disconnect_all(&self, app: Option<&AppHandle>) {
        let ids: Vec<Uuid> = self
            .running
            .lock()
            .map(|mut guard| {
                guard
                    .drain()
                    .map(|(id, runner)| {
                        runner.cancel.cancel();
                        id
                    })
                    .collect()
            })
            .unwrap_or_default();

        if let Some(handle) = app {
            for id in ids {
                update_and_emit(handle, &self.statuses, HostTunnelRuntime::disconnected(id));
            }
        }
    }
}

fn push_log(logs: &mut VecDeque<String>, line: String) {
    if logs.len() >= MAX_LOG_LINES {
        logs.pop_front();
    }
    let truncated = if line.chars().count() > MAX_LOG_LINE_CHARS {
        let mut clipped: String = line.chars().take(MAX_LOG_LINE_CHARS).collect();
        clipped.push('…');
        clipped
    } else {
        line
    };
    logs.push_back(truncated);
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SshTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub message: String,
    pub remote_info: Option<String>,
}

pub(crate) fn build_test_args(
    host: &SshHostProfile,
    all_hosts: &[SshHostProfile],
    has_secret: bool,
) -> Vec<String> {
    let mut args = vec![
        "-p".to_owned(),
        host.port.to_string(),
        "-T".to_owned(),
        "-o".to_owned(),
        "ConnectTimeout=8".to_owned(),
        "-o".to_owned(),
        "ConnectionAttempts=1".to_owned(),
        "-o".to_owned(),
        "NumberOfPasswordPrompts=1".to_owned(),
        "-o".to_owned(),
        "ForwardAgent=no".to_owned(),
    ];
    #[cfg(feature = "sandboxed-ops-ssh")]
    args.extend(sandbox_ssh_options(host));
    #[cfg(not(feature = "sandboxed-ops-ssh"))]
    args.extend([
        "-o".to_owned(),
        "StrictHostKeyChecking=accept-new".to_owned(),
    ]);

    if !has_secret {
        args.push("-o".to_owned());
        args.push("BatchMode=yes".to_owned());
    }

    match host.auth {
        OpsSshAuth::Agent => {}
        OpsSshAuth::PrivateKey => {
            if let Some(key_path) = host.private_key_path.as_deref() {
                let expanded = expand_key_path(key_path);
                args.push("-i".to_owned());
                args.push(expanded.to_string_lossy().into_owned());
                args.push("-o".to_owned());
                args.push("IdentitiesOnly=yes".to_owned());
            }
        }
        OpsSshAuth::Password => {
            args.push("-o".to_owned());
            args.push("PubkeyAuthentication=no".to_owned());
            args.push("-o".to_owned());
            args.push("PreferredAuthentications=password,keyboard-interactive".to_owned());
        }
    }

    if let Some(jump) = resolve_proxy_jump(host, all_hosts) {
        args.push("-J".to_owned());
        args.push(jump);
    }

    args.push("--".to_owned());
    args.push(format!("{}@{}", host.username.trim(), host.host.trim()));
    args.push("uname -sm 2>/dev/null || echo ok".to_owned());
    args
}

pub(crate) fn validate_test_input(host: &SshHostProfile, secret: Option<&str>) -> Option<String> {
    if !valid_hostname(&host.host) {
        return Some("Enter a valid SSH host or IP address.".to_owned());
    }
    if !valid_username(&host.username) {
        return Some("Enter a valid SSH username.".to_owned());
    }
    if host.port == 0 {
        return Some("Port must be between 1 and 65535.".to_owned());
    }
    if host.proxy_jump_host_id == Some(host.id) {
        return Some("A host cannot use itself as its ProxyJump host.".to_owned());
    }
    if let Some(raw_jump) = host
        .proxy_jump_raw
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        && !valid_proxy_jump(raw_jump)
    {
        return Some("Enter a valid ProxyJump host.".to_owned());
    }
    if host.auth == OpsSshAuth::PrivateKey {
        let Some(raw_path) = host
            .private_key_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            return Some("Select a private key file before testing.".to_owned());
        };
        let expanded = expand_key_path(raw_path);
        if !expanded.is_file() {
            return Some(format!(
                "Private key file not found: {}",
                expanded.display()
            ));
        }
    }
    if host.auth == OpsSshAuth::Password && secret.is_none_or(str::is_empty) {
        return Some(
            "Enter a password or keep the saved keychain password before testing.".to_owned(),
        );
    }
    None
}

pub(crate) async fn test_ssh_connection(
    host: &SshHostProfile,
    all_hosts: &[SshHostProfile],
    secret: Option<String>,
) -> SshTestResult {
    let started = Instant::now();
    let elapsed_ms = |start: Instant| u64::try_from(start.elapsed().as_millis()).unwrap_or(0);

    let prepared = match prepare_ssh_host(host).await {
        Ok(prepared) => prepared,
        Err(message) => {
            return SshTestResult {
                ok: false,
                latency_ms: 0,
                message,
                remote_info: None,
            };
        }
    };
    let host = &prepared.profile;
    if let Some(message) = validate_test_input(host, secret.as_deref()) {
        return SshTestResult {
            ok: false,
            latency_ms: 0,
            message,
            remote_info: None,
        };
    }

    let secret_value = secret.filter(|value| !value.is_empty());
    let askpass = match secret_value.as_deref() {
        Some(value) => match crate::connection_security::start_ops_askpass(value) {
            Ok(helper) => Some(helper),
            Err(error) => {
                return SshTestResult {
                    ok: false,
                    latency_ms: elapsed_ms(started),
                    message: error,
                    remote_info: None,
                };
            }
        },
        None => None,
    };

    let args = build_test_args(host, all_hosts, askpass.is_some());
    let mut cmd = Command::new(ssh_binary());
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    if let Some(helper) = &askpass {
        cmd.env("SSH_ASKPASS", &helper.executable)
            .env("SSH_ASKPASS_REQUIRE", "force")
            .env("DISPLAY", "nodalstudio:0")
            .env("NODAL_SSH_ASKPASS", "1")
            .env("NODAL_SSH_ASKPASS_SOCKET", &helper.socket)
            .env("NODAL_SSH_ASKPASS_TOKEN", &helper.token);
    }

    let child = match cmd.spawn() {
        Ok(proc) => proc,
        Err(error) => {
            return SshTestResult {
                ok: false,
                latency_ms: elapsed_ms(started),
                message: format!("Could not launch ssh: {error}"),
                remote_info: None,
            };
        }
    };

    let output = tokio::time::timeout(Duration::from_secs(12), child.wait_with_output()).await;
    drop(askpass);
    interpret_test_output(output, elapsed_ms(started))
}

fn interpret_test_output(
    output: Result<std::io::Result<std::process::Output>, tokio::time::error::Elapsed>,
    latency_ms: u64,
) -> SshTestResult {
    match output {
        Ok(Ok(result)) if result.status.success() => {
            let stdout = String::from_utf8_lossy(&result.stdout);
            let remote_info = stdout
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty() && !line.eq_ignore_ascii_case("ok"))
                .map(|line| line.chars().take(80).collect());
            SshTestResult {
                ok: true,
                latency_ms,
                message: "SSH connection succeeded.".to_owned(),
                remote_info,
            }
        }
        Ok(Ok(result)) => {
            let stderr = String::from_utf8_lossy(&result.stderr);
            let lines: VecDeque<String> = stderr
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .map(ToOwned::to_owned)
                .collect();
            let message = summarize_error_line(&lines)
                .or_else(|| lines.back().cloned())
                .unwrap_or_else(|| format!("SSH exited with status {}.", result.status));
            SshTestResult {
                ok: false,
                latency_ms,
                message,
                remote_info: None,
            }
        }
        Ok(Err(error)) => SshTestResult {
            ok: false,
            latency_ms,
            message: format!("SSH connection test failed: {error}"),
            remote_info: None,
        },
        Err(_) => SshTestResult {
            ok: false,
            latency_ms,
            message: "Connection timed out after 12s.".to_owned(),
            remote_info: None,
        },
    }
}
