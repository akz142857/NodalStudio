//! Multi-tunnel OpenSSH manager with port conflict preflight, live status events, and auto-reconnect.
use std::collections::{BTreeMap, HashMap, VecDeque};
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
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::catalog::{
    OpsSshAuth, PortForwardKind, PortForwardRule, SshHostProfile, valid_hostname, valid_proxy_jump,
    valid_username,
};
use super::credentials;

pub(crate) mod inspect;
use inspect::{SessionAccess, SessionInfo};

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AgentFailure {
    Empty,
    EmptyWithRejectedKeys,
    Unavailable,
    SigningFailed,
    TooManyAttempts,
    AdditionalAuth,
    KeysRejected,
    Denied,
}

// Only diagnose a failed login. An empty agent alone is normal when a default
// identity succeeds, and a bind error after login is not an authentication error.
fn agent_failure(lines: &[String]) -> Option<AgentFailure> {
    let contains = |text: &str| lines.iter().any(|line| line.contains(text));
    if lines
        .iter()
        .any(|line| line.starts_with("Authenticated to "))
    {
        return None;
    }
    if contains("Too many authentication failures") {
        return Some(AgentFailure::TooManyAttempts);
    }
    if !contains("Permission denied (") && !contains("Authentication failed") {
        return None;
    }
    let offered = contains("debug1: Offering public key:");
    Some(if contains("partial success") {
        AgentFailure::AdditionalAuth
    } else if contains("agent refused operation") || contains("signing failed") {
        AgentFailure::SigningFailed
    } else if contains("agent contains no identities") {
        if offered && !contains("Server accepts key:") {
            AgentFailure::EmptyWithRejectedKeys
        } else {
            AgentFailure::Empty
        }
    } else if contains("ssh_get_authentication_socket:")
        || contains("Could not open a connection to your authentication agent")
    {
        AgentFailure::Unavailable
    } else if offered && !contains("Server accepts key:") {
        AgentFailure::KeysRejected
    } else {
        AgentFailure::Denied
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostTunnelRuntime {
    pub host_id: Uuid,
    pub revision: u64,
    pub sessions: Vec<SessionInfo>,
    pub state: TunnelConnectionState,
    pub active_rule_ids: Vec<Uuid>,
    pub connected_rule_ids: Vec<Uuid>,
    pub connected_at: Option<u64>,
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub agent_failures: BTreeMap<Uuid, AgentFailure>,
    pub recent_logs: Vec<String>,
    pub authenticated_keys: Vec<String>,
}

impl HostTunnelRuntime {
    pub(crate) fn disconnected(host_id: Uuid) -> Self {
        Self {
            host_id,
            revision: 0,
            sessions: Vec::new(),
            state: TunnelConnectionState::Disconnected,
            active_rule_ids: Vec::new(),
            connected_rule_ids: Vec::new(),
            connected_at: None,
            last_error: None,
            agent_failures: BTreeMap::new(),
            recent_logs: Vec::new(),
            authenticated_keys: Vec::new(),
        }
    }
}

struct RunningTunnel {
    access: SessionAccess,
    authenticated_key: Option<String>,
    explicit: bool,
    state: TunnelConnectionState,
    connected_at: Option<u64>,
    cancel: CancellationToken,
    done: CancellationToken,
}

// Every forwarding rule owns its SSH process, cancellation and inspector session.
// Only the initial credential lookup and port preflight are shared by a batch.
struct PendingTunnel {
    run_id: u64,
    rule: PortForwardRule,
    cancel: CancellationToken,
    done: tokio_util::sync::DropGuard,
    log_requests: tokio::sync::mpsc::Receiver<tokio::sync::oneshot::Sender<Vec<String>>>,
}

impl PendingTunnel {
    fn args(
        &self,
        host: &SshHostProfile,
        all_hosts: &[SshHostProfile],
    ) -> Result<Vec<String>, String> {
        build_tunnel_args(host, all_hosts, std::slice::from_ref(&self.rule))
    }
}

struct HostTunnels {
    runs: BTreeMap<u64, RunningTunnel>,
    stopping: Vec<CancellationToken>,
    runtime: HostTunnelRuntime,
}

#[derive(Clone, Copy)]
pub(super) enum TunnelRequest<'a> {
    Start(Option<&'a [Uuid]>),
    RetryAgent(u64),
    UpdateRules,
    RestartHost,
}

impl HostTunnels {
    fn new(host_id: Uuid) -> Self {
        Self {
            runs: BTreeMap::new(),
            stopping: Vec::new(),
            runtime: HostTunnelRuntime::disconnected(host_id),
        }
    }

    fn publish(
        &mut self,
        app: Option<&AppHandle>,
        state: TunnelConnectionState,
        last_error: Option<String>,
        recent_logs: Vec<String>,
    ) {
        let connected = self
            .runs
            .values()
            .filter(|run| run.state == TunnelConnectionState::Connected);
        let connected_rule_ids: Vec<_> = connected.clone().map(|run| run.access.rule.id).collect();
        let connected_at = connected.filter_map(|run| run.connected_at).min();
        let state = if !connected_rule_ids.is_empty() {
            TunnelConnectionState::Connected
        } else if self
            .runs
            .values()
            .any(|run| run.state == TunnelConnectionState::Connecting)
        {
            TunnelConnectionState::Connecting
        } else if !self.runs.is_empty() {
            TunnelConnectionState::Reconnecting
        } else {
            state
        };
        self.runtime = HostTunnelRuntime {
            host_id: self.runtime.host_id,
            // Snapshots, events and command replies all clone this value under the hosts lock.
            revision: self.runtime.revision + 1,
            sessions: self.runs.values().map(SessionInfo::from).collect(),
            state,
            active_rule_ids: self.runs.values().map(|run| run.access.rule.id).collect(),
            connected_rule_ids,
            authenticated_keys: self
                .runs
                .values()
                .filter_map(|run| run.authenticated_key.clone())
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .collect(),
            connected_at,
            agent_failures: std::mem::take(&mut self.runtime.agent_failures),
            last_error,
            recent_logs,
        };
        if let Some(app) = app {
            let _ = app.emit(TUNNEL_STATUS_EVENT, self.runtime.clone());
        }
    }

    fn stop(&mut self, app: Option<&AppHandle>) -> BTreeMap<u64, RunningTunnel> {
        self.runtime.agent_failures.clear();
        let runs = std::mem::take(&mut self.runs);
        self.stopping.retain(|done| !done.is_cancelled());
        for run in runs.values() {
            run.cancel.cancel();
            self.stopping.push(run.done.clone());
        }
        self.publish(app, TunnelConnectionState::Disconnected, None, Vec::new());
        runs
    }

    fn retry_agent(
        &mut self,
        host: &SshHostProfile,
        revision: u64,
        counter: &AtomicU64,
    ) -> Result<Vec<PendingTunnel>, String> {
        if self.runtime.revision != revision || self.runtime.agent_failures.is_empty() {
            return Err("retrySuperseded".into());
        }
        let ids = self
            .runtime
            .agent_failures
            .keys()
            .copied()
            .collect::<Vec<_>>();
        let rules = select_tunnel_rules(host, Some(&ids))?;
        Ok(self.reserve(rules, true, counter))
    }

    fn reserve(
        &mut self,
        rules: Vec<PortForwardRule>,
        explicit: bool,
        next_run_id: &AtomicU64,
    ) -> Vec<PendingTunnel> {
        let mut pending = Vec::new();
        for rule in rules {
            if self.runs.values().any(|run| run.access.rule.id == rule.id) {
                continue;
            }
            self.runtime.agent_failures.remove(&rule.id);
            let run_id = next_run_id.fetch_add(1, Ordering::Relaxed) + 1;
            let (log_sender, log_requests) = tokio::sync::mpsc::channel(1);
            let cancel = CancellationToken::new();
            let done = CancellationToken::new();
            self.runs.insert(
                run_id,
                RunningTunnel {
                    access: SessionAccess::new(rule.clone(), log_sender),
                    authenticated_key: None,
                    explicit,
                    state: TunnelConnectionState::Connecting,
                    connected_at: None,
                    cancel: cancel.clone(),
                    done: done.clone(),
                },
            );
            pending.push(PendingTunnel {
                run_id,
                rule,
                cancel,
                done: done.drop_guard(),
                log_requests,
            });
        }
        pending
    }

    // Keep live workers (and their streams, sessions and logs) when only a
    // sibling or a display name changed. Reserve every replacement before
    // releasing the manager lock so one disconnect cancels the whole batch.
    fn reserve_reconfiguration(
        &mut self,
        host: &SshHostProfile,
        restart_host: bool,
        next_run_id: &AtomicU64,
    ) -> Vec<PendingTunnel> {
        let configured = self.runs.values().any(|run| !run.explicit);
        let mut explicit = Vec::new();
        self.stopping.retain(|done| !done.is_cancelled());
        self.runs.retain(|_, run| {
            let old = &run.access.rule;
            if let Some(rule) = host.tunnels.iter().find(|rule| rule.id == old.id)
                // A manual start may intentionally select a disabled rule. Only
                // a transition from enabled to disabled stops that manual run.
                && (rule.enabled || (run.explicit && !old.enabled))
            {
                if !restart_host && format_forward_flag(old) == format_forward_flag(rule) {
                    run.access.rule.clone_from(rule);
                    return true;
                }
                if run.explicit {
                    explicit.push(rule.clone());
                }
            }
            run.cancel.cancel();
            self.stopping.push(run.done.clone());
            false
        });
        let mut pending = self.reserve(explicit, true, next_run_id);
        if configured {
            let enabled = host
                .tunnels
                .iter()
                .filter(|rule| rule.enabled)
                .cloned()
                .collect();
            pending.extend(self.reserve(enabled, false, next_run_id));
        }
        pending
    }

    fn fail_batch(&mut self, app: Option<&AppHandle>, pending: &[PendingTunnel], error: &str) {
        let mut removed = false;
        for launch in pending {
            // A stopped rule may already have been restarted under a new run ID.
            removed |= self.runs.remove(&launch.run_id).is_some();
        }
        if removed {
            self.publish(
                app,
                TunnelConnectionState::Error,
                Some(error.to_owned()),
                vec![error.to_owned()],
            );
        }
    }

    fn stop_rule(&mut self, app: Option<&AppHandle>, rule_id: Uuid) -> bool {
        if self.runtime.agent_failures.remove(&rule_id).is_some() {
            self.publish(app, TunnelConnectionState::Disconnected, None, Vec::new());
            return true;
        }
        let Some(run_id) = self
            .runs
            .iter()
            .find_map(|(&id, run)| (run.access.rule.id == rule_id).then_some(id))
        else {
            return false;
        };
        let Some(run) = self.runs.remove(&run_id) else {
            return false;
        };
        self.stopping.retain(|done| !done.is_cancelled());
        run.cancel.cancel();
        self.stopping.push(run.done);
        self.publish(app, TunnelConnectionState::Disconnected, None, Vec::new());
        true
    }
}

#[derive(Default)]
pub(crate) struct OpsTunnelManager {
    next_run_id: AtomicU64,
    hosts: Arc<Mutex<HashMap<Uuid, HostTunnels>>>,
    suppression: Arc<Mutex<crate::terminal::ssh_pool::ForwardRestoreSuppression>>,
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
    rules: &[PortForwardRule],
) -> Result<Vec<String>, String> {
    let mut args = build_ssh_base_args(host, all_hosts, true);
    // Each launch owns its forwards. A ControlPath from ~/.ssh/config could attach
    // them to a different process and leave them running after this launch stops.
    args.extend(["-o", "ControlPath=none"].map(str::to_owned));
    for rule in rules {
        let (flag, spec) = format_forward_flag(rule)
            .ok_or_else(|| "The selected port forwarding rule needs a target port.".to_owned())?;
        args.extend([flag, spec]);
    }
    args.push("--".to_owned());
    args.push(format!("{}@{}", host.username, host.host));
    Ok(args)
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
    let mut listeners = Vec::new();
    for rule in rules {
        if !matches!(rule.kind, PortForwardKind::Local | PortForwardKind::Dynamic) {
            continue;
        }
        let bind_addr = format!("{}:{}", format_ssh_host(&rule.bind_host), rule.bind_port);
        let listener = TcpListener::bind(&bind_addr).map_err(|error| {
            format!("Local port {bind_addr} is already in use or unavailable ({error}).")
        })?;
        listeners.push(listener);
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

// "Offering" or even "Server accepts key" alone does not prove that
// signing succeeded. Discard earlier candidates on retries and other methods.
fn authenticated_key<'a>(lines: impl Iterator<Item = &'a str>) -> Option<String> {
    let mut candidate = None;
    let mut verified = None;
    for line in lines {
        if line.starts_with("debug1: Offering public key:")
            || line.starts_with("Reconnecting in ")
            || line.starts_with("debug1: Authentications that can continue:")
            || line.starts_with("sign_and_send_pubkey:")
        {
            candidate = None;
            verified = None;
        } else if let Some(key) = line.strip_prefix("debug1: Server accepts key: ") {
            candidate = key.split_ascii_whitespace().rev().find(|part| {
                part.strip_prefix("SHA256:").is_some_and(|s| {
                    s.len() == 43
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"+/".contains(&b))
                })
            });
        } else if line.starts_with("Authenticated to ") {
            verified = if line.ends_with(" using \"publickey\".") {
                candidate.take()
            } else {
                None
            };
        }
    }
    verified.map(str::to_owned)
}

fn is_ready_log_line(line: &str) -> bool {
    line.starts_with("debug1: Entering interactive session")
        || line.starts_with("Authenticated to ")
        || line.starts_with("debug1: Local forwarding listening on")
        || line.starts_with("Allocated port")
        || line.starts_with("debug1: remote forward success")
}

impl HostTunnels {
    fn update_run(
        &mut self,
        app: Option<&AppHandle>,
        run_id: u64,
        auth: OpsSshAuth,
        state: TunnelConnectionState,
        recent_logs: Vec<String>,
        last_error: Option<String>,
    ) {
        let Some(run) = self.runs.get_mut(&run_id) else {
            return;
        };
        if state == TunnelConnectionState::Reconnecting {
            run.access.id = Uuid::new_v4();
        }
        run.state = state;
        if state == TunnelConnectionState::Connected {
            run.connected_at.get_or_insert_with(now_epoch_ms);
            run.authenticated_key = authenticated_key(recent_logs.iter().map(String::as_str));
        } else {
            run.connected_at = None;
            run.authenticated_key = None;
        }
        if matches!(
            state,
            TunnelConnectionState::Disconnected | TunnelConnectionState::Error
        ) {
            if state == TunnelConnectionState::Error
                && auth == OpsSshAuth::Agent
                && let Some(failure) = agent_failure(&recent_logs)
            {
                self.runtime
                    .agent_failures
                    .insert(run.access.rule.id, failure);
            }
            self.runs.remove(&run_id);
        }
        self.publish(app, state, last_error, recent_logs);
    }
}

pub(super) fn select_tunnel_rules(
    host: &SshHostProfile,
    rule_ids: Option<&[Uuid]>,
) -> Result<Vec<PortForwardRule>, String> {
    if let Some(ids) = rule_ids
        && ids
            .iter()
            .any(|id| !host.tunnels.iter().any(|rule| rule.id == *id))
    {
        return Err("A selected port forwarding rule no longer exists on this host.".to_owned());
    }
    let rules: Vec<_> = host
        .tunnels
        .iter()
        .filter(|rule| rule_ids.map_or(rule.enabled, |ids| ids.contains(&rule.id)))
        .cloned()
        .collect();
    if rules.is_empty() {
        return Err("Select at least one port forwarding rule before starting tunnels.".to_owned());
    }
    Ok(rules)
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
    pub(crate) fn list_statuses(&self) -> Vec<HostTunnelRuntime> {
        self.hosts
            .lock()
            .map(|guard| guard.values().map(|host| host.runtime.clone()).collect())
            .unwrap_or_default()
    }

    #[allow(clippy::too_many_lines)]
    pub(super) async fn connect(
        &self,
        app: AppHandle,
        host: &SshHostProfile,
        all_hosts: &[SshHostProfile],
        request: TunnelRequest<'_>,
    ) -> Result<HostTunnelRuntime, String> {
        let host_id = host.id;
        let (pending, stopping, snapshot_rev) = {
            let mut hosts = self.hosts.lock().map_err(|error| error.to_string())?;
            // Reserve the entire batch under one lock before crossing any await.
            let (tunnels, pending) = match request {
                TunnelRequest::Start(rule_ids) => {
                    let rules = select_tunnel_rules(host, rule_ids)?;
                    let tunnels = hosts
                        .entry(host_id)
                        .or_insert_with(|| HostTunnels::new(host_id));
                    let pending = tunnels.reserve(rules, rule_ids.is_some(), &self.next_run_id);
                    (tunnels, pending)
                }
                TunnelRequest::RetryAgent(revision) => {
                    let tunnels = hosts.get_mut(&host_id).ok_or("retrySuperseded")?;
                    let pending = tunnels.retry_agent(host, revision, &self.next_run_id)?;
                    (tunnels, pending)
                }
                TunnelRequest::UpdateRules | TunnelRequest::RestartHost => {
                    let Some(tunnels) = hosts.get_mut(&host_id) else {
                        return Ok(HostTunnelRuntime::disconnected(host_id));
                    };
                    let had_failures = !tunnels.runtime.agent_failures.is_empty();
                    tunnels.runtime.agent_failures.clear();
                    let count = tunnels.runs.len();
                    let pending = tunnels.reserve_reconfiguration(
                        &self.configured_for_restart(host),
                        matches!(request, TunnelRequest::RestartHost),
                        &self.next_run_id,
                    );
                    if pending.is_empty() && (had_failures || count != tunnels.runs.len()) {
                        tunnels.publish(
                            Some(&app),
                            TunnelConnectionState::Disconnected,
                            None,
                            Vec::new(),
                        );
                    }
                    (tunnels, pending)
                }
            };
            if pending.is_empty() {
                return Ok(tunnels.runtime.clone());
            }
            let snapshot_rev = if let Ok(mut sup) = self.suppression.lock() {
                for launch in &pending {
                    sup.clear_on_explicit_start(host_id, launch.rule.id);
                }
                sup.snapshot_revision()
            } else {
                0
            };
            tunnels.stopping.retain(|done| !done.is_cancelled());
            tunnels.publish(
                Some(&app),
                TunnelConnectionState::Connecting,
                None,
                vec![format!(
                    "Starting {} tunnel(s) via {}@{}:{}…",
                    pending.len(),
                    host.username,
                    host.host,
                    host.port
                )],
            );
            (pending, tunnels.stopping.clone(), snapshot_rev)
        };

        let prepare = async {
            let prepared = prepare_ssh_host(host).await?;
            let args = pending
                .iter()
                .map(|launch| launch.args(&prepared.profile, all_hosts))
                .collect::<Result<Vec<_>, _>>()?;
            let secret = if host.auth == OpsSshAuth::Agent {
                None
            } else {
                let binding = credentials::SshSecretBinding::from_profile(host);
                let lookup = tauri::async_runtime::spawn_blocking(move || {
                    credentials::inspect_secret(host_id, &binding)
                })
                .await
                .map_err(|error| format!("Failed to load SSH credential: {error}"))??;
                resolve_tunnel_secret(host.auth, lookup)?
            };
            // A recently stopped process can still own its listener until it exits.
            let _ = tokio::time::timeout(STOP_WAIT_TIMEOUT, async {
                for previous in stopping {
                    previous.cancelled().await;
                }
            })
            .await;
            let rules_for_preflight: Vec<_> = pending
                .iter()
                .filter(|launch| !launch.cancel.is_cancelled())
                .map(|launch| launch.rule.clone())
                .collect();
            tauri::async_runtime::spawn_blocking(move || {
                preflight_local_ports(&rules_for_preflight)
            })
            .await
            .map_err(|error| format!("Failed to preflight tunnel ports: {error}"))??;
            Ok::<_, String>((Arc::new(prepared), args, secret.map(Arc::<str>::from)))
        };
        let result = tokio::select! {
            _ = futures_util::future::join_all(pending.iter().map(|launch| launch.cancel.cancelled())) => {
                return Err("Tunnel start was canceled.".to_owned());
            }
            result = prepare => result,
        };
        let (prepared, args, secret) = match result {
            Ok(value) => value,
            Err(error) => {
                if let Ok(mut hosts) = self.hosts.lock()
                    && let Some(tunnels) = hosts.get_mut(&host_id)
                {
                    tunnels.fail_batch(Some(&app), &pending, &error);
                }
                return Err(error);
            }
        };
        for (launch, args) in pending.into_iter().zip(args) {
            if !launch.cancel.is_cancelled() {
                self.spawn_tunnel(
                    app.clone(),
                    launch,
                    Arc::clone(&prepared),
                    args,
                    secret.clone(),
                    snapshot_rev,
                );
            }
        }
        let hosts = self.hosts.lock().map_err(|error| error.to_string())?;
        Ok(hosts.get(&host_id).map_or_else(
            || HostTunnelRuntime::disconnected(host_id),
            |host| host.runtime.clone(),
        ))
    }

    #[allow(clippy::too_many_lines)]
    fn spawn_tunnel(
        &self,
        app: AppHandle,
        launch: PendingTunnel,
        prepared: Arc<PreparedSshHost>,
        args: Vec<String>,
        secret: Option<Arc<str>>,
        snapshot_rev: u64,
    ) {
        let hosts = Arc::clone(&self.hosts);
        let suppression = Arc::clone(&self.suppression);
        let host_id = prepared.profile.id;
        let auto_reconnect = prepared.profile.auto_reconnect;
        tauri::async_runtime::spawn(async move {
            let PendingTunnel {
                run_id,
                rule,
                cancel,
                done: _done,
                mut log_requests,
            } = launch;
            let mut attempt: usize = 0;
            let mut logs: VecDeque<String> = VecDeque::with_capacity(MAX_LOG_LINES);
            let report = |state, logs: &VecDeque<String>, error| {
                if let Ok(mut guard) = hosts.lock()
                    && let Some(host) = guard.get_mut(&host_id)
                {
                    host.update_run(
                        Some(&app),
                        run_id,
                        prepared.profile.auth,
                        state,
                        logs.iter().cloned().collect(),
                        error,
                    );
                }
            };

            loop {
                if cancel.is_cancelled() {
                    break;
                }

                if attempt > 0 {
                    if suppression
                        .lock()
                        .is_ok_and(|sup| sup.suppressed_since(host_id, rule.id, snapshot_rev))
                    {
                        report(TunnelConnectionState::Disconnected, &logs, None);
                        break;
                    }
                    let wait_secs = BACKOFF_SECONDS
                        .get(attempt.saturating_sub(1))
                        .copied()
                        .unwrap_or(15);
                    let last_error = summarize_error_line(&logs);
                    push_log(&mut logs, format!("Reconnecting in {wait_secs}s…"));
                    report(TunnelConnectionState::Reconnecting, &logs, last_error);
                    tokio::select! {
                        () = cancel.cancelled() => break,
                        () = tokio::time::sleep(Duration::from_secs(wait_secs)) => {}
                    }
                    let retry_rule = rule.clone();
                    let preflight = tauri::async_runtime::spawn_blocking(move || {
                        preflight_local_ports(&[retry_rule])
                    })
                    .await
                    .unwrap_or_else(|err| Err(format!("Port preflight failed: {err}")));
                    if cancel.is_cancelled() {
                        break;
                    }
                    if let Err(port_err) = preflight {
                        push_log(&mut logs, port_err.clone());
                        report(TunnelConnectionState::Error, &logs, Some(port_err));
                        break;
                    }
                }

                let askpass = match secret.as_deref() {
                    Some(value) => match crate::connection_security::start_ops_askpass(value) {
                        Ok(helper) => Some(helper),
                        Err(error) => {
                            push_log(&mut logs, error.clone());
                            report(TunnelConnectionState::Error, &logs, Some(error));
                            break;
                        }
                    },
                    None => None,
                };

                // Keep the log snapshot and accepted fingerprint scoped to this attempt.
                if attempt > 0 {
                    logs.clear();
                }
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
                        report(TunnelConnectionState::Error, &logs, Some(msg));
                        break;
                    }
                };

                let mut stderr_lines = child.stderr.take().map(|err| BufReader::new(err).lines());
                let mut marked_connected = false;

                let exit_status = loop {
                    tokio::select! {
                        () = cancel.cancelled() => {
                            let _ = child.kill().await;
                            let _ = child.wait().await;
                            break None;
                        }
                        Some(reply) = log_requests.recv() => {
                            let _ = reply.send(logs.iter().cloned().collect());
                        }
                        line = async {
                            match &mut stderr_lines {
                                Some(reader) => reader.next_line().await.ok().flatten(),
                                None => std::future::pending().await,
                            }
                        } => {
                            if let Some(text) = line {
                                let ready = is_ready_log_line(&text);
                                let authenticated = text.starts_with("Authenticated to ");
                                push_log(&mut logs, text);
                                if ready && (!marked_connected || authenticated) {
                                    marked_connected = true;
                                    attempt = 0;
                                    report(TunnelConnectionState::Connected, &logs, None);
                                }
                            } else {
                                stderr_lines = None;
                            }
                        }
                        status = child.wait() => {
                            // wait() can win the race with the final Permission denied line.
                            // A proxy process may still be holding stderr open.
                            if let Some(reader) = stderr_lines.as_mut() {
                                let _ = tokio::time::timeout(Duration::from_millis(150), async {
                                    while let Ok(Some(line)) = reader.next_line().await {
                                        push_log(&mut logs, line);
                                    }
                                }).await;
                            }
                            break Some(status);
                        }
                    }
                };

                drop(askpass);

                if cancel.is_cancelled() {
                    break;
                }
                let reason = match exit_status {
                    Some(Ok(code)) => summarize_error_line(&logs)
                        .unwrap_or_else(|| format!("SSH tunnel exited ({code}).")),
                    Some(Err(err)) => format!("SSH tunnel wait error: {err}"),
                    None => "SSH tunnel disconnected.".to_owned(),
                };
                if logs.back() != Some(&reason) {
                    push_log(&mut logs, reason.clone());
                }

                if !auto_reconnect || !marked_connected {
                    report(TunnelConnectionState::Error, &logs, Some(reason));
                    break;
                }
                attempt = attempt.saturating_add(1);
            }
            // Keep the shared sandbox files until the last worker (including
            // its reconnects) exits.
            drop(prepared);
        });
    }

    // Saving an unrelated host setting must not re-enable a rule that was
    // stopped individually while another auto-started rule remained active.
    fn configured_for_restart(&self, host: &SshHostProfile) -> SshHostProfile {
        let mut configured = host.clone();
        if let Ok(suppression) = self.suppression.lock() {
            configured
                .tunnels
                .retain(|rule| !suppression.suppressed_since(host.id, rule.id, 0));
        }
        configured
    }

    pub(crate) fn disconnect(&self, app: &AppHandle, host_id: Uuid) {
        if let Ok(mut hosts) = self.hosts.lock() {
            let stopped = hosts
                .entry(host_id)
                .or_insert_with(|| HostTunnels::new(host_id))
                .stop(Some(app));
            if let Ok(mut sup) = self.suppression.lock() {
                for run in stopped.values() {
                    sup.record_stop(host_id, run.access.rule.id);
                }
            }
        }
    }

    pub(crate) fn disconnect_rule(
        &self,
        app: &AppHandle,
        host_id: Uuid,
        rule_id: Uuid,
    ) -> Result<HostTunnelRuntime, String> {
        let mut hosts = self
            .hosts
            .lock()
            .map_err(|_| "Tunnel manager lock was poisoned.".to_owned())?;
        let Some(entry) = hosts.get_mut(&host_id) else {
            return Ok(HostTunnelRuntime::disconnected(host_id));
        };
        if entry.stop_rule(Some(app), rule_id)
            && let Ok(mut sup) = self.suppression.lock()
        {
            sup.record_stop(host_id, rule_id);
        }
        Ok(entry.runtime.clone())
    }

    pub(crate) fn disconnect_all(&self, app: Option<&AppHandle>) {
        if let Ok(mut hosts) = self.hosts.lock() {
            let mut stopped_entries: Vec<(Uuid, Vec<Uuid>)> = Vec::new();
            for (&host_id, host) in hosts.iter_mut().filter(|(_, host)| {
                !host.runs.is_empty() || !host.runtime.agent_failures.is_empty()
            }) {
                let stopped = host.stop(app);
                let rule_ids = stopped
                    .values()
                    .map(|run| run.access.rule.id)
                    .collect::<Vec<_>>();
                if !rule_ids.is_empty() {
                    stopped_entries.push((host_id, rule_ids));
                }
            }
            if let Ok(mut sup) = self.suppression.lock() {
                for (host_id, rule_ids) in stopped_entries {
                    for rule_id in rule_ids {
                        sup.record_stop(host_id, rule_id);
                    }
                }
            }
        }
    }

    pub(crate) fn purge_host(&self, host_id: Uuid) {
        if let Ok(mut sup) = self.suppression.lock() {
            sup.purge_host(host_id);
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
    pub authenticated_key: Option<String>,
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
        "-v".to_owned(),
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
                authenticated_key: None,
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
            authenticated_key: None,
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
                    authenticated_key: None,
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
                authenticated_key: None,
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
                authenticated_key: authenticated_key(
                    String::from_utf8_lossy(&result.stderr).lines(),
                ),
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
                authenticated_key: None,
            }
        }
        Ok(Err(error)) => SshTestResult {
            ok: false,
            latency_ms,
            message: format!("SSH connection test failed: {error}"),
            remote_info: None,
            authenticated_key: None,
        },
        Err(_) => SshTestResult {
            ok: false,
            latency_ms,
            message: "Connection timed out after 12s.".to_owned(),
            remote_info: None,
            authenticated_key: None,
        },
    }
}

#[test]
fn authentication_requires_final_public_key_success_in_the_same_attempt() {
    let fp = format!("SHA256:{}", "A".repeat(43));
    let accepted = format!("debug1: Server accepts key: /a b ED25519 {fp} agent");
    let success = "Authenticated to host ([127.0.0.1]:22) using \"publickey\".";
    let check = |lines: &[&str]| authenticated_key(lines.iter().copied());
    assert_eq!(check(&[&accepted, success]), Some(fp));
    assert_eq!(check(&[&accepted]), None);
    assert_eq!(
        check(&[
            &accepted,
            "debug1: Authentications that can continue: publickey",
            success
        ]),
        None
    );
    assert_eq!(check(&[&accepted, success, "Reconnecting in 3s…"]), None);
    assert_eq!(
        check(&[&accepted, "Authenticated to host using \"password\"."]),
        None
    );
    assert_eq!(
        check(&["debug1: Server accepts key: /a RSA SHA256:fake", success]),
        None
    );
}

#[tokio::test]
async fn stop_rule_keeps_sibling_session_and_data_stream_alive() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let profile = super::tests::sample_host();
    let mut host = HostTunnels::new(profile.id);
    let counter = AtomicU64::new(0);
    let ids = profile
        .tunnels
        .iter()
        .map(|rule| rule.id)
        .collect::<Vec<_>>();
    let rules = select_tunnel_rules(&profile, Some(&ids)).unwrap();
    let pending = host.reserve(rules.clone(), true, &counter);
    let [first, second] = pending.as_slice() else {
        panic!("expected two independent runs")
    };
    assert!(host.reserve(rules, true, &counter).is_empty());
    let first_args = first.args(&profile, &[]).unwrap();
    let second_args = second.args(&profile, &[]).unwrap();
    assert!(first_args.iter().any(|arg| arg == "-L"));
    assert!(!first_args.iter().any(|arg| arg == "-D"));
    assert!(second_args.iter().any(|arg| arg == "-D"));
    assert!(!second_args.iter().any(|arg| arg == "-L"));

    for run in host.runs.values_mut() {
        run.state = TunnelConnectionState::Connected;
        run.connected_at = Some(1_000);
        run.authenticated_key = Some("verified".into());
    }
    host.publish(None, TunnelConnectionState::Connected, None, Vec::new());
    let original = host.runs[&second.run_id].access.id;
    let initial_revision = host.runtime.revision;
    assert!(initial_revision > 0);
    assert_eq!(host.runtime.connected_rule_ids, ids);
    // The streams use the cancellation tokens handed to each SSH worker.
    let (mut client, mut server) = tokio::io::duplex(8);
    let mut byte = [0];
    client.write_all(b"a").await.unwrap();
    server.read_exact(&mut byte).await.unwrap();
    assert_eq!(byte, *b"a");

    assert!(host.stop_rule(None, first.rule.id));
    let stop_revision = host.runtime.revision;
    assert!(stop_revision > initial_revision);
    assert!(!host.stop_rule(None, first.rule.id));
    assert_eq!(host.runtime.revision, stop_revision);
    assert!(first.cancel.is_cancelled());
    assert!(!second.cancel.is_cancelled());
    assert_eq!(host.runtime.active_rule_ids, [second.rule.id]);
    assert_eq!(host.runtime.connected_rule_ids, [second.rule.id]);
    assert_eq!(host.runtime.state, TunnelConnectionState::Connected);
    assert_eq!(host.runtime.connected_at, Some(1_000));
    assert_eq!(host.runtime.authenticated_keys, ["verified"]);
    assert_eq!(host.runs[&second.run_id].access.id, original);
    second
        .cancel
        .run_until_cancelled(async {
            client.write_all(b"b").await.unwrap();
            server.read_exact(&mut byte).await.unwrap();
        })
        .await
        .expect("original session was not cancelled");
    assert_eq!(byte, *b"b");
    assert!(host.stop_rule(None, second.rule.id));
    assert!(host.runtime.revision > stop_revision);
    assert!(second.cancel.is_cancelled());
    assert_eq!(host.runtime.state, TunnelConnectionState::Disconnected);
}

#[test]
fn failed_tunnel_batch_never_removes_restarted_rule() {
    let profile = super::tests::sample_host();
    let mut host = HostTunnels::new(profile.id);
    let counter = AtomicU64::new(0);
    let pending = host.reserve(
        select_tunnel_rules(&profile, None).unwrap(),
        false,
        &counter,
    );
    assert!(host.stop_rule(None, pending[0].rule.id));
    assert!(pending[0].cancel.is_cancelled());
    assert!(!pending[1].cancel.is_cancelled());
    let restarted = host.reserve(vec![pending[0].rule.clone()], true, &counter);
    assert_ne!(restarted[0].run_id, pending[0].run_id);
    host.fail_batch(None, &pending, "preflight failed");
    assert_eq!(host.runtime.active_rule_ids, [restarted[0].rule.id]);
    assert!(host.runs.contains_key(&restarted[0].run_id));
    assert_eq!(host.runtime.state, TunnelConnectionState::Connecting);
    assert_eq!(host.runtime.last_error.as_deref(), Some("preflight failed"));
    drop(pending);
    assert!(host.stopping.iter().all(CancellationToken::is_cancelled));
    host.fail_batch(None, &restarted, "credential lookup failed");
    assert_eq!(host.runtime.state, TunnelConnectionState::Error);
    assert!(host.runtime.active_rule_ids.is_empty());
}

#[test]
fn changing_or_adding_a_rule_preserves_the_sibling_even_if_preflight_fails() {
    let mut profile = super::tests::sample_host();
    let counter = AtomicU64::new(0);
    let mut host = HostTunnels::new(profile.id);
    let runs = host.reserve(profile.tunnels.clone(), false, &counter);
    let sibling = host.runs.get_mut(&runs[1].run_id).unwrap();
    sibling.state = TunnelConnectionState::Connected;
    let session = sibling.access.id;

    profile.tunnels[0].target_port = Some(6003);
    profile.tunnels[1].name = "Renamed".into();
    profile.tunnels.reverse();
    let pending = host.reserve_reconfiguration(&profile, false, &counter);
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].rule.target_port, Some(6003));
    assert!(runs[0].cancel.is_cancelled());
    assert!(!runs[1].cancel.is_cancelled());
    assert_eq!(host.runs[&runs[1].run_id].access.id, session);
    host.fail_batch(None, &pending, "preflight failed");
    assert_eq!(host.runtime.connected_rule_ids, [runs[1].rule.id]);

    profile.tunnels[1].id = Uuid::new_v4();
    let pending = host.reserve_reconfiguration(&profile, false, &counter);
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].rule.id, profile.tunnels[1].id);
    assert!(!runs[1].cancel.is_cancelled());
    assert_eq!(host.runs[&runs[1].run_id].access.id, session);
}

#[test]
fn disabling_or_removing_an_active_rule_stops_only_that_worker() {
    for explicit in [false, true] {
        for remove in [false, true] {
            let mut profile = super::tests::sample_host();
            let counter = AtomicU64::new(0);
            let mut host = HostTunnels::new(profile.id);
            let runs = host.reserve(profile.tunnels.clone(), explicit, &counter);
            let session = host.runs[&runs[1].run_id].access.id;
            if remove {
                profile.tunnels.remove(0);
            } else {
                profile.tunnels[0].enabled = false;
            }
            assert!(
                host.reserve_reconfiguration(&profile, false, &counter)
                    .is_empty()
            );
            assert!(runs[0].cancel.is_cancelled());
            assert!(!runs[1].cancel.is_cancelled());
            assert_eq!(host.runs.len(), 1);
            assert_eq!(host.runs[&runs[1].run_id].access.id, session);
        }
    }
}

#[test]
fn disconnect_during_mixed_host_restart_cancels_every_reserved_worker() {
    let manager = OpsTunnelManager::default();
    let mut profile = super::tests::sample_host();
    profile.tunnels[0].enabled = false;
    let mut host = HostTunnels::new(profile.id);
    let manual = host.reserve(vec![profile.tunnels[0].clone()], true, &manager.next_run_id);
    let automatic = host.reserve(
        vec![profile.tunnels[1].clone()],
        false,
        &manager.next_run_id,
    );
    // Explicit starts can opt into a rule which is disabled for automatic starts.
    assert!(
        host.reserve_reconfiguration(&profile, false, &manager.next_run_id)
            .is_empty()
    );
    assert!(!manual[0].cancel.is_cancelled());
    profile.port += 1;
    let pending = host.reserve_reconfiguration(&profile, true, &manager.next_run_id);
    assert_eq!(pending.len(), 2);
    assert!(manual[0].cancel.is_cancelled());
    assert!(automatic[0].cancel.is_cancelled());
    for launch in &pending {
        assert_eq!(
            host.runs[&launch.run_id].explicit,
            launch.rule.id == manual[0].rule.id
        );
    }
    // Simulate disconnect while the shared credential lookup is in flight.
    manager.hosts.lock().unwrap().insert(profile.id, host);
    manager.disconnect_all(None);
    assert!(pending.iter().all(|launch| launch.cancel.is_cancelled()));
    assert!(manager.list_statuses()[0].active_rule_ids.is_empty());
    assert!(manager.configured_for_restart(&profile).tunnels.is_empty());
}

#[test]
fn stopped_rule_stays_off_during_sibling_reconfiguration() {
    let profile = super::tests::sample_host();
    let manager = OpsTunnelManager::default();
    let stopped = profile.tunnels[0].id;
    manager
        .suppression
        .lock()
        .unwrap()
        .record_stop(profile.id, stopped);
    let restart = manager.configured_for_restart(&profile);
    assert_eq!(restart.tunnels, profile.tunnels[1..]);
    manager
        .suppression
        .lock()
        .unwrap()
        .clear_on_explicit_start(profile.id, stopped);
    assert_eq!(manager.configured_for_restart(&profile), profile);
}

#[test]
fn agent_diagnostics_require_failed_login_and_distinguish_rejected_keys() {
    use AgentFailure as Failure;
    let empty =
        "debug1: get_agent_identities: ssh_fetch_identitylist: agent contains no identities";
    let offered = "debug1: Offering public key: /fixture/id_ed25519 ED25519";
    let denied = "user@fixture: Permission denied (publickey,password,keyboard-interactive).";
    let diagnose =
        |lines: &[&str]| agent_failure(&lines.iter().map(ToString::to_string).collect::<Vec<_>>());
    assert_eq!(
        diagnose(&[empty, offered, denied]),
        Some(Failure::EmptyWithRejectedKeys)
    );
    assert_eq!(diagnose(&[empty, denied]), Some(Failure::Empty));
    assert_eq!(diagnose(&[offered, denied]), Some(Failure::KeysRejected));
    assert_eq!(
        diagnose(&[offered, "signing failed: agent refused operation", denied]),
        Some(Failure::SigningFailed)
    );
    assert_eq!(
        diagnose(&[
            offered,
            "Authenticated using publickey with partial success.",
            denied
        ]),
        Some(Failure::AdditionalAuth)
    );
    assert_eq!(
        diagnose(&["Too many authentication failures"]),
        Some(Failure::TooManyAttempts)
    );
    assert_eq!(
        diagnose(&[
            "debug1: ssh_get_authentication_socket: No such file or directory",
            denied
        ]),
        Some(Failure::Unavailable)
    );
    assert_eq!(diagnose(&[denied]), Some(Failure::Denied));
    assert_eq!(
        diagnose(&[empty, offered, "Host key verification failed."]),
        None
    );
    assert_eq!(
        diagnose(&[empty, "Authenticated to fixture", "bind: Permission denied"]),
        None
    );
}

#[test]
fn agent_retry_only_reserves_failed_rules_and_never_restarts_a_sibling() {
    let mut profile = super::tests::sample_host();
    let mut host = HostTunnels::new(profile.id);
    let counter = AtomicU64::new(0);
    let runs = host.reserve(profile.tunnels.clone(), true, &counter);
    let failed = &runs[0];
    let sibling = &runs[1];
    let denied = "fixture: Permission denied (publickey).".to_owned();
    host.update_run(
        None,
        failed.run_id,
        OpsSshAuth::Agent,
        TunnelConnectionState::Error,
        vec![denied.clone()],
        Some(denied.clone()),
    );
    let old_revision = host.runtime.revision;
    host.update_run(
        None,
        sibling.run_id,
        OpsSshAuth::Agent,
        TunnelConnectionState::Connected,
        vec![],
        None,
    );
    let current = host.runtime.revision;
    assert_eq!(host.runtime.state, TunnelConnectionState::Connected);
    assert_eq!(
        host.runtime.agent_failures[&failed.rule.id],
        AgentFailure::Denied
    );
    assert!(host.retry_agent(&profile, old_revision, &counter).is_err());
    profile.auth = OpsSshAuth::Password;
    let retry = host.retry_agent(&profile, current, &counter).unwrap();
    assert_eq!(retry.len(), 1);
    assert_eq!(retry[0].rule.id, failed.rule.id);
    assert!(
        retry[0]
            .args(&profile, &[])
            .unwrap()
            .iter()
            .any(|arg| arg == "PubkeyAuthentication=no")
    );
    assert!(!sibling.cancel.is_cancelled());
    assert!(host.runs.contains_key(&sibling.run_id));
    assert!(host.retry_agent(&profile, current, &counter).is_err());
    // A late callback for the old worker and a failed password must not re-arm Agent recovery.
    for (id, auth) in [
        (failed.run_id, OpsSshAuth::Agent),
        (retry[0].run_id, OpsSshAuth::Password),
    ] {
        host.update_run(
            None,
            id,
            auth,
            TunnelConnectionState::Error,
            vec![denied.clone()],
            Some(denied.clone()),
        );
    }
    assert!(host.runtime.agent_failures.is_empty());
}

#[test]
fn agent_retry_honors_stop_and_preserves_manual_selection() {
    let mut profile = super::tests::sample_host();
    profile.tunnels[1].enabled = false;
    let mut host = HostTunnels::new(profile.id);
    let counter = AtomicU64::new(0);
    let runs = host.reserve(profile.tunnels.clone(), true, &counter);
    for run in &runs {
        let denied = "fixture: Permission denied (publickey).".to_owned();
        host.update_run(
            None,
            run.run_id,
            OpsSshAuth::Agent,
            TunnelConnectionState::Error,
            vec![denied.clone()],
            Some(denied),
        );
    }
    assert_eq!(host.runtime.agent_failures.len(), 2);
    assert!(host.stop_rule(None, runs[0].rule.id));
    profile.auth = OpsSshAuth::PrivateKey;
    profile.private_key_path = Some("/fixture/id_ed25519".into());
    let retry = host
        .retry_agent(&profile, host.runtime.revision, &counter)
        .unwrap();
    assert_eq!(retry.len(), 1);
    assert_eq!(retry[0].rule.id, runs[1].rule.id);
    assert!(
        retry[0]
            .args(&profile, &[])
            .unwrap()
            .iter()
            .any(|arg| arg == "/fixture/id_ed25519")
    );
    host.stop(None);
    assert!(
        host.retry_agent(&profile, host.runtime.revision, &counter)
            .is_err()
    );
}
