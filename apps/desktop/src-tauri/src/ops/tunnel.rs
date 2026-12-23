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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostTunnelRuntime {
    pub host_id: Uuid,
    pub sessions: Vec<SessionInfo>,
    pub state: TunnelConnectionState,
    pub active_rule_ids: Vec<Uuid>,
    pub connected_rule_ids: Vec<Uuid>,
    pub connected_at: Option<u64>,
    pub last_error: Option<String>,
    pub recent_logs: Vec<String>,
    pub authenticated_keys: Vec<String>,
}

impl HostTunnelRuntime {
    pub(crate) fn disconnected(host_id: Uuid) -> Self {
        Self {
            host_id,
            sessions: Vec::new(),
            state: TunnelConnectionState::Disconnected,
            active_rule_ids: Vec::new(),
            connected_rule_ids: Vec::new(),
            connected_at: None,
            last_error: None,
            recent_logs: Vec::new(),
            authenticated_keys: Vec::new(),
        }
    }
}

struct RunningTunnel {
    access: SessionAccess,
    authenticated_key: Option<String>,
    explicit: bool,
    rule_ids: Vec<Uuid>,
    state: TunnelConnectionState,
    connected_at: Option<u64>,
    cancel: CancellationToken,
    done: CancellationToken,
}

struct HostTunnels {
    runs: BTreeMap<u64, RunningTunnel>,
    stopping: Vec<CancellationToken>,
    runtime: HostTunnelRuntime,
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
        let connected_rule_ids: Vec<_> = connected
            .clone()
            .flat_map(|run| run.rule_ids.iter().copied())
            .collect();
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
            sessions: self.runs.values().map(SessionInfo::from).collect(),
            state,
            active_rule_ids: self
                .runs
                .values()
                .flat_map(|run| run.rule_ids.iter().copied())
                .collect(),
            connected_rule_ids,
            authenticated_keys: self
                .runs
                .values()
                .filter_map(|run| run.authenticated_key.clone())
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .collect(),
            connected_at,
            last_error,
            recent_logs,
        };
        if let Some(app) = app {
            let _ = app.emit(TUNNEL_STATUS_EVENT, self.runtime.clone());
        }
    }

    fn stop(&mut self, app: Option<&AppHandle>) -> BTreeMap<u64, RunningTunnel> {
        let runs = std::mem::take(&mut self.runs);
        self.stopping.retain(|done| !done.is_cancelled());
        for run in runs.values() {
            run.cancel.cancel();
            self.stopping.push(run.done.clone());
        }
        self.publish(app, TunnelConnectionState::Disconnected, None, Vec::new());
        runs
    }

    fn stop_rule(&mut self, app: Option<&AppHandle>, rule_id: Uuid) -> (bool, Vec<Uuid>) {
        let matching_ids: Vec<u64> = self
            .runs
            .iter()
            .filter(|(_, run)| run.rule_ids.contains(&rule_id))
            .map(|(&id, _)| id)
            .collect();
        if matching_ids.is_empty() {
            return (false, Vec::new());
        }
        self.stopping.retain(|done| !done.is_cancelled());
        let mut sibling_rules = Vec::new();
        for run_id in matching_ids {
            if let Some(run) = self.runs.remove(&run_id) {
                run.cancel.cancel();
                self.stopping.push(run.done);
                for other in run.rule_ids {
                    if other != rule_id
                        && !sibling_rules.contains(&other)
                        && !self
                            .runs
                            .values()
                            .any(|active| active.rule_ids.contains(&other))
                    {
                        sibling_rules.push(other);
                    }
                }
            }
        }
        self.publish(app, TunnelConnectionState::Disconnected, None, Vec::new());
        (true, sibling_rules)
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

fn update_run(
    app: &AppHandle,
    hosts: &Mutex<HashMap<Uuid, HostTunnels>>,
    host_id: Uuid,
    run_id: u64,
    state: TunnelConnectionState,
    recent_logs: Vec<String>,
    last_error: Option<String>,
) {
    if let Ok(mut guard) = hosts.lock()
        && let Some(host) = guard.get_mut(&host_id)
        && let Some(run) = host.runs.get_mut(&run_id)
    {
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
            host.runs.remove(&run_id);
        }
        host.publish(Some(app), state, last_error, recent_logs);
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
    pub(crate) async fn connect(
        &self,
        app: AppHandle,
        host: &SshHostProfile,
        all_hosts: &[SshHostProfile],
        rule_ids: Option<&[Uuid]>,
    ) -> Result<HostTunnelRuntime, String> {
        let mut rules = select_tunnel_rules(host, rule_ids)?;
        let host_id = host.id;
        let snapshot_rev = if let Ok(mut sup) = self.suppression.lock() {
            for rule in &rules {
                sup.clear_on_explicit_start(host_id, rule.id);
            }
            sup.snapshot_revision()
        } else {
            0
        };
        let suppression = Arc::clone(&self.suppression);
        let run_id = self.next_run_id.fetch_add(1, Ordering::Relaxed) + 1;
        let cancel = CancellationToken::new();
        let done = CancellationToken::new();
        let (log_sender, mut log_requests) =
            tokio::sync::mpsc::channel::<tokio::sync::oneshot::Sender<Vec<String>>>(1);
        let (stopping, initial) = {
            let mut hosts = self.hosts.lock().map_err(|error| error.to_string())?;
            let tunnels = hosts
                .entry(host_id)
                .or_insert_with(|| HostTunnels::new(host_id));
            // Reserve the rules before preparing the SSH process so overlapping requests
            // can only start each forwarding rule once.
            rules.retain(|rule| !tunnels.runtime.active_rule_ids.contains(&rule.id));
            if rules.is_empty() {
                return Ok(tunnels.runtime.clone());
            }
            tunnels.runs.insert(
                run_id,
                RunningTunnel {
                    access: SessionAccess::new(&rules, log_sender),
                    authenticated_key: None,
                    explicit: rule_ids.is_some(),
                    rule_ids: rules.iter().map(|rule| rule.id).collect(),
                    state: TunnelConnectionState::Connecting,
                    connected_at: None,
                    cancel: cancel.clone(),
                    done: done.clone(),
                },
            );
            tunnels.stopping.retain(|done| !done.is_cancelled());
            tunnels.publish(
                Some(&app),
                TunnelConnectionState::Connecting,
                None,
                vec![format!(
                    "Starting {} tunnel(s) via {}@{}:{}…",
                    rules.len(),
                    host.username,
                    host.host,
                    host.port
                )],
            );
            (tunnels.stopping.clone(), tunnels.runtime.clone())
        };
        let done_guard = done.drop_guard();

        let prepare = async {
            let prepared = prepare_ssh_host(host).await?;
            let args = build_tunnel_args(&prepared.profile, all_hosts, &rules)?;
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
            let rules_for_preflight = rules.clone();
            tauri::async_runtime::spawn_blocking(move || {
                preflight_local_ports(&rules_for_preflight)
            })
            .await
            .map_err(|error| format!("Failed to preflight tunnel ports: {error}"))??;
            Ok::<_, String>((prepared, args, secret))
        };
        let prepared = tokio::select! {
            () = cancel.cancelled() => return Err("Tunnel start was canceled.".to_owned()),
            result = prepare => result,
        };
        let (prepared, args, secret) = match prepared {
            Ok(value) => value,
            Err(error) => {
                update_run(
                    &app,
                    &self.hosts,
                    host_id,
                    run_id,
                    TunnelConnectionState::Error,
                    vec![error.clone()],
                    Some(error.clone()),
                );
                return Err(error);
            }
        };
        let hosts = Arc::clone(&self.hosts);
        let auto_reconnect = host.auto_reconnect;
        #[cfg(not(feature = "sandboxed-ops-ssh"))]
        drop(prepared);

        tauri::async_runtime::spawn(async move {
            let _done = done_guard;
            #[cfg(feature = "sandboxed-ops-ssh")]
            let _prepared = prepared;
            let mut attempt: usize = 0;
            let mut logs: VecDeque<String> = VecDeque::with_capacity(MAX_LOG_LINES);
            let report = |state, logs: &VecDeque<String>, error| {
                update_run(
                    &app,
                    &hosts,
                    host_id,
                    run_id,
                    state,
                    logs.iter().cloned().collect(),
                    error,
                );
            };

            loop {
                if cancel.is_cancelled() {
                    break;
                }

                if attempt > 0 {
                    if let Ok(sup) = suppression.lock() {
                        rules.retain(|rule| !sup.suppressed_since(host_id, rule.id, snapshot_rev));
                    }
                    if rules.is_empty() {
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
                    let retry_rules = rules.clone();
                    let preflight = tauri::async_runtime::spawn_blocking(move || {
                        preflight_local_ports(&retry_rules)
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
                push_log(&mut logs, reason.clone());

                if !auto_reconnect || !marked_connected {
                    report(TunnelConnectionState::Error, &logs, Some(reason));
                    break;
                }
                attempt = attempt.saturating_add(1);
            }
        });

        Ok(initial)
    }

    pub(crate) async fn reconfigure(
        &self,
        app: &AppHandle,
        host: &SshHostProfile,
        all_hosts: &[SshHostProfile],
    ) {
        let runs = self.hosts.lock().ok().and_then(|mut hosts| {
            hosts
                .get_mut(&host.id)
                .filter(|entry| !entry.runs.is_empty())
                .map(|entry| entry.stop(Some(app)))
        });
        let Some(runs) = runs else { return };
        let has_configured_run = runs.values().any(|run| !run.explicit);
        let explicit_rules = host
            .tunnels
            .iter()
            .filter(|rule| {
                runs.values()
                    .any(|run| run.explicit && run.rule_ids.contains(&rule.id))
            })
            .map(|rule| rule.id)
            .collect::<Vec<_>>();
        if !explicit_rules.is_empty() {
            let _ = self
                .connect(app.clone(), host, all_hosts, Some(&explicit_rules))
                .await;
        }
        if has_configured_run && host.tunnels.iter().any(|rule| rule.enabled) {
            let _ = self.connect(app.clone(), host, all_hosts, None).await;
        }
    }

    pub(crate) fn disconnect(&self, app: &AppHandle, host_id: Uuid) {
        if let Ok(mut hosts) = self.hosts.lock() {
            let stopped = hosts
                .entry(host_id)
                .or_insert_with(|| HostTunnels::new(host_id))
                .stop(Some(app));
            if let Ok(mut sup) = self.suppression.lock() {
                for run in stopped.values() {
                    for &rule_id in &run.rule_ids {
                        sup.record_stop(host_id, rule_id);
                    }
                }
            }
        }
    }

    pub(crate) async fn disconnect_rule(
        &self,
        app: &AppHandle,
        host: &SshHostProfile,
        all_hosts: &[SshHostProfile],
        rule_id: Uuid,
    ) -> Result<HostTunnelRuntime, String> {
        let (sibling_rules, runtime) = {
            let mut hosts = self
                .hosts
                .lock()
                .map_err(|_| "Tunnel manager lock was poisoned.".to_owned())?;
            let entry = hosts
                .entry(host.id)
                .or_insert_with(|| HostTunnels::new(host.id));
            let (removed, siblings) = entry.stop_rule(Some(app), rule_id);
            if removed && let Ok(mut sup) = self.suppression.lock() {
                sup.record_stop(host.id, rule_id);
            }
            (siblings, entry.runtime.clone())
        };
        if !sibling_rules.is_empty() {
            return self
                .connect(app.clone(), host, all_hosts, Some(&sibling_rules))
                .await;
        }
        Ok(runtime)
    }

    pub(crate) fn disconnect_all(&self, app: Option<&AppHandle>) {
        if let Ok(mut hosts) = self.hosts.lock() {
            let mut stopped_entries: Vec<(Uuid, Vec<Uuid>)> = Vec::new();
            for (&host_id, host) in hosts.iter_mut().filter(|(_, host)| !host.runs.is_empty()) {
                let stopped = host.stop(app);
                let rule_ids = stopped
                    .values()
                    .flat_map(|run| run.rule_ids.iter().copied())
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

#[test]
fn stop_rule_cancels_only_matching_runs_and_reports_siblings() {
    let host_id = Uuid::new_v4();
    let rule_a = Uuid::new_v4();
    let rule_b = Uuid::new_v4();
    let rule_c = Uuid::new_v4();
    let mut host = HostTunnels::new(host_id);
    let make_run = |rule_ids: Vec<Uuid>| {
        let (tx, _rx) = tokio::sync::mpsc::channel(1);
        let cancel = CancellationToken::new();
        let done = CancellationToken::new();
        let run = RunningTunnel {
            access: SessionAccess::new(&[], tx),
            authenticated_key: None,
            explicit: true,
            rule_ids,
            state: TunnelConnectionState::Connected,
            connected_at: Some(1_000),
            cancel: cancel.clone(),
            done,
        };
        (run, cancel)
    };

    let (run_1, cancel_1) = make_run(vec![rule_a]);
    let (run_2, cancel_2) = make_run(vec![rule_b, rule_c]);
    host.runs.insert(1, run_1);
    host.runs.insert(2, run_2);
    host.publish(None, TunnelConnectionState::Connected, None, Vec::new());

    let (removed, siblings) = host.stop_rule(None, rule_a);
    assert!(removed);
    assert!(siblings.is_empty());
    assert!(cancel_1.is_cancelled());
    assert!(!cancel_2.is_cancelled());
    assert_eq!(host.runtime.active_rule_ids, vec![rule_b, rule_c]);
    assert_eq!(host.runtime.state, TunnelConnectionState::Connected);

    let (removed, siblings) = host.stop_rule(None, rule_b);
    assert!(removed);
    assert_eq!(siblings, vec![rule_c]);
    assert!(cancel_2.is_cancelled());
    assert!(host.runtime.active_rule_ids.is_empty());
    assert_eq!(host.runtime.state, TunnelConnectionState::Disconnected);
}
