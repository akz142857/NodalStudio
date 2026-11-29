//! Read-only parser for ~/.ssh/config to offer one-click SSH host & tunnel import.
#[cfg(not(feature = "sandboxed-ops-ssh"))]
use std::path::{Path, PathBuf};

use serde::Serialize;
use uuid::Uuid;

use super::catalog::{OpsSshAuth, PortForwardKind, PortForwardRule};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SshConfigCandidate {
    pub alias: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: OpsSshAuth,
    pub private_key_path: Option<String>,
    pub proxy_jump_raw: Option<String>,
    pub tunnels: Vec<PortForwardRule>,
}

#[derive(Default)]
struct RawBlock {
    alias: String,
    hostname: Option<String>,
    port: Option<u16>,
    user: Option<String>,
    identity_file: Option<String>,
    proxy_jump: Option<String>,
    tunnels: Vec<PortForwardRule>,
}

#[cfg(not(feature = "sandboxed-ops-ssh"))]
fn default_ssh_config_path() -> Option<PathBuf> {
    #[cfg(windows)]
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"));
    #[cfg(not(windows))]
    let home = std::env::var_os("HOME");
    home.map(|dir| PathBuf::from(dir).join(".ssh").join("config"))
}

fn current_username() -> String {
    std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "root".to_owned())
}

fn parse_bind_and_target(raw: &str, kind: PortForwardKind) -> Option<PortForwardRule> {
    let mut parts = raw.split_whitespace();
    let bind_token = parts.next()?;
    if kind == PortForwardKind::Dynamic {
        let (bind_host, bind_port) = split_host_port(bind_token, "127.0.0.1")?;
        return Some(PortForwardRule {
            id: Uuid::new_v4(),
            name: "SOCKS5".to_owned(),
            kind,
            enabled: true,
            bind_host,
            bind_port,
            target_host: None,
            target_port: None,
        });
    }
    let target_token = parts.next()?;
    let (bind_host, bind_port) = split_host_port(bind_token, "127.0.0.1")?;
    let (target_host, target_port) = split_host_port(target_token, "127.0.0.1")?;
    Some(PortForwardRule {
        id: Uuid::new_v4(),
        name: String::new(),
        kind,
        enabled: true,
        bind_host,
        bind_port,
        target_host: Some(target_host),
        target_port: Some(target_port),
    })
}

fn split_host_port(token: &str, default_host: &str) -> Option<(String, u16)> {
    let trimmed = token.trim();
    if let Ok(port) = trimmed.parse::<u16>()
        && port > 0
    {
        return Some((default_host.to_owned(), port));
    }
    let (host, port_str) = trimmed.rsplit_once(':')?;
    let port = port_str.parse::<u16>().ok().filter(|value| *value > 0)?;
    let clean_host = host.trim().trim_matches(['[', ']']);
    let resolved_host = if clean_host.is_empty() || clean_host == "*" {
        default_host.to_owned()
    } else {
        clean_host.to_owned()
    };
    Some((resolved_host, port))
}

fn split_directive(line: &str) -> Option<(&str, &str)> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    if let Some(pos) = trimmed.find(|ch: char| ch.is_whitespace() || ch == '=') {
        let key = trimmed[..pos].trim();
        let rest = trimmed[pos..].trim_start_matches(|ch: char| ch.is_whitespace() || ch == '=');
        let value = rest.trim().trim_matches('"');
        if !key.is_empty() && !value.is_empty() {
            return Some((key, value));
        }
    }
    None
}

pub(crate) fn parse_ssh_config_text(contents: &str) -> Vec<SshConfigCandidate> {
    let mut blocks: Vec<RawBlock> = Vec::new();
    let mut current: Vec<usize> = Vec::new();

    for line in contents.lines() {
        let Some((key, value)) = split_directive(line) else {
            continue;
        };
        if key.eq_ignore_ascii_case("Host") {
            current.clear();
            for pattern in value.split_whitespace() {
                if pattern.contains('*') || pattern.contains('?') || pattern.starts_with('!') {
                    continue;
                }
                let index = blocks.len();
                blocks.push(RawBlock {
                    alias: pattern.to_owned(),
                    ..RawBlock::default()
                });
                current.push(index);
            }
            continue;
        }
        if key.eq_ignore_ascii_case("Match") {
            current.clear();
            continue;
        }
        for &index in &current {
            let block = &mut blocks[index];
            if key.eq_ignore_ascii_case("HostName") && block.hostname.is_none() {
                block.hostname = Some(value.to_owned());
            } else if key.eq_ignore_ascii_case("Port") && block.port.is_none() {
                block.port = value.parse::<u16>().ok().filter(|port| *port > 0);
            } else if key.eq_ignore_ascii_case("User") && block.user.is_none() {
                block.user = Some(value.to_owned());
            } else if key.eq_ignore_ascii_case("IdentityFile") && block.identity_file.is_none() {
                block.identity_file = Some(value.to_owned());
            } else if key.eq_ignore_ascii_case("ProxyJump") && block.proxy_jump.is_none() {
                block.proxy_jump = Some(value.to_owned());
            } else if key.eq_ignore_ascii_case("LocalForward") {
                if let Some(rule) = parse_bind_and_target(value, PortForwardKind::Local) {
                    block.tunnels.push(rule);
                }
            } else if key.eq_ignore_ascii_case("RemoteForward") {
                if let Some(rule) = parse_bind_and_target(value, PortForwardKind::Remote) {
                    block.tunnels.push(rule);
                }
            } else if key.eq_ignore_ascii_case("DynamicForward")
                && let Some(rule) = parse_bind_and_target(value, PortForwardKind::Dynamic)
            {
                block.tunnels.push(rule);
            }
        }
    }

    let fallback_user = current_username();
    blocks
        .into_iter()
        .map(|block| {
            let host = block.hostname.unwrap_or_else(|| block.alias.clone());
            let auth = if block.identity_file.is_some() {
                OpsSshAuth::PrivateKey
            } else {
                OpsSshAuth::Agent
            };
            SshConfigCandidate {
                alias: block.alias,
                host,
                port: block.port.unwrap_or(22),
                username: block.user.unwrap_or_else(|| fallback_user.clone()),
                auth,
                private_key_path: block.identity_file,
                proxy_jump_raw: block.proxy_jump,
                tunnels: block.tunnels,
            }
        })
        .collect()
}

#[cfg(not(feature = "sandboxed-ops-ssh"))]
pub(crate) fn scan_default_ssh_config() -> Vec<SshConfigCandidate> {
    let Some(path) = default_ssh_config_path() else {
        return Vec::new();
    };
    scan_ssh_config_file(&path)
}

#[cfg(not(feature = "sandboxed-ops-ssh"))]
const MAX_SSH_CONFIG_BYTES: u64 = 2 * 1024 * 1024;

#[cfg(not(feature = "sandboxed-ops-ssh"))]
pub(crate) fn scan_ssh_config_file(path: &Path) -> Vec<SshConfigCandidate> {
    let Ok(meta) = std::fs::metadata(path) else {
        return Vec::new();
    };
    if !meta.is_file() || meta.len() > MAX_SSH_CONFIG_BYTES {
        return Vec::new();
    }
    let Ok(contents) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    parse_ssh_config_text(&contents)
}
