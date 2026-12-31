//! Atomic local catalog for SSH hosts, environment tags, and multi-tunnel rules (no secrets).
use std::collections::HashSet;
use std::fs::File;
use std::io::{BufReader, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;
use uuid::Uuid;

const FORMAT_VERSION: u16 = 1;

const fn default_format_version() -> u16 {
    FORMAT_VERSION
}

const fn default_ssh_port() -> u16 {
    22
}

const fn default_true() -> bool {
    true
}

fn default_bind_host() -> String {
    "127.0.0.1".to_owned()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum OpsTagIcon {
    Shield,
    Server,
    Flask,
    Rocket,
    Code,
    Database,
    Cloud,
    Flame,
    Globe,
    Terminal,
    Home,
    Work,
    Office,
    Laptop,
    Cpu,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum OpsTagColor {
    None,
    Blue,
    Purple,
    Pink,
    Red,
    Orange,
    Yellow,
    Green,
    Teal,
    Gray,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpsTag {
    pub id: Uuid,
    pub name: String,
    pub icon: OpsTagIcon,
    pub color: OpsTagColor,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum OpsSshAuth {
    Agent,
    PrivateKey,
    Password,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PortForwardKind {
    Local,
    Remote,
    Dynamic,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PortForwardRule {
    pub id: Uuid,
    #[serde(default)]
    pub name: String,
    pub kind: PortForwardKind,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_bind_host")]
    pub bind_host: String,
    pub bind_port: u16,
    #[serde(default)]
    pub target_host: Option<String>,
    #[serde(default)]
    pub target_port: Option<u16>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RemoteShellIntegration {
    #[default]
    Off,
    SessionOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub(crate) struct SshHostProfile {
    pub id: Uuid,
    pub name: String,
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    pub username: String,
    pub auth: OpsSshAuth,
    #[serde(default)]
    pub private_key_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub known_hosts_path: Option<String>,
    #[serde(default)]
    pub proxy_jump_host_id: Option<Uuid>,
    #[serde(default)]
    pub proxy_jump_raw: Option<String>,
    #[serde(default)]
    pub tag_ids: Vec<Uuid>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub auto_connect_tunnels: bool,
    #[serde(default = "default_true")]
    pub auto_reconnect: bool,
    /// Local, explicit consent for a fresh interactive shell after network loss.
    /// The legacy `auto_reconnect` setting only controls background tunnels.
    #[serde(default)]
    pub auto_reconnect_shell: bool,
    #[serde(default)]
    pub notify_on_status_change: bool,
    #[serde(default)]
    pub remote_shell_integration: RemoteShellIntegration,
    #[serde(default)]
    pub tunnels: Vec<PortForwardRule>,
    #[serde(default)]
    pub has_saved_secret: bool,
    #[serde(default)]
    pub credential_needs_rebind: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpsCatalog {
    #[serde(default = "default_format_version")]
    pub format_version: u16,
    #[serde(default)]
    pub tags: Vec<OpsTag>,
    #[serde(default)]
    pub hosts: Vec<SshHostProfile>,
}

impl Default for OpsCatalog {
    fn default() -> Self {
        Self {
            format_version: FORMAT_VERSION,
            tags: default_preset_tags(),
            hosts: Vec::new(),
        }
    }
}

pub(crate) fn default_preset_tags() -> Vec<OpsTag> {
    vec![
        OpsTag {
            id: Uuid::from_u128(0x0000_0000_0000_4000_8000_0000_0000_0001),
            name: "Prod".to_owned(),
            icon: OpsTagIcon::Shield,
            color: OpsTagColor::Red,
        },
        OpsTag {
            id: Uuid::from_u128(0x0000_0000_0000_4000_8000_0000_0000_0002),
            name: "Test".to_owned(),
            icon: OpsTagIcon::Flask,
            color: OpsTagColor::Teal,
        },
        OpsTag {
            id: Uuid::from_u128(0x0000_0000_0000_4000_8000_0000_0000_0003),
            name: "Dev".to_owned(),
            icon: OpsTagIcon::Code,
            color: OpsTagColor::Blue,
        },
    ]
}

pub(crate) fn valid_hostname(host: &str) -> bool {
    let trimmed = host.trim();
    !trimmed.is_empty()
        && !trimmed.starts_with('-')
        && trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ".-_:[]".contains(ch))
}

pub(crate) fn valid_username(user: &str) -> bool {
    let trimmed = user.trim();
    !trimmed.is_empty()
        && !trimmed.starts_with('-')
        && trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || "._-@".contains(ch))
}

pub(crate) fn valid_proxy_jump(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && !trimmed.starts_with('-')
        && trimmed.split(',').all(|hop| {
            let hop = hop.trim();
            !hop.is_empty()
                && !hop.starts_with('-')
                && hop
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ".-_:@[]".contains(ch))
        })
}

pub(crate) fn validate_host_profile(profile: &mut SshHostProfile) -> Result<(), String> {
    validate_host_profile_inner(profile, true)
}

fn validate_host_profile_inner(
    profile: &mut SshHostProfile,
    require_private_key: bool,
) -> Result<(), String> {
    profile.name = profile.name.trim().to_owned();
    profile.host = profile.host.trim().to_owned();
    profile.username = profile.username.trim().to_owned();
    profile.private_key_path = profile
        .private_key_path
        .take()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    profile.proxy_jump_raw = profile
        .proxy_jump_raw
        .take()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());

    if profile.name.is_empty() {
        profile.name.clone_from(&profile.host);
    }
    if !valid_hostname(&profile.host) {
        return Err("Enter a valid SSH host or IP address.".to_owned());
    }
    if profile.port == 0 {
        return Err("SSH port must be between 1 and 65535.".to_owned());
    }
    if !valid_username(&profile.username) {
        return Err("Enter a valid SSH username.".to_owned());
    }
    if require_private_key
        && profile.auth == OpsSshAuth::PrivateKey
        && profile.private_key_path.is_none()
    {
        return Err("Choose an SSH private key file.".to_owned());
    }
    if profile.proxy_jump_host_id == Some(profile.id) {
        return Err("A host cannot use itself as its ProxyJump host.".to_owned());
    }
    if let Some(raw_jump) = &profile.proxy_jump_raw
        && !valid_proxy_jump(raw_jump)
    {
        return Err("Enter a valid ProxyJump host.".to_owned());
    }

    let mut seen_local_binds = HashSet::new();
    for rule in &mut profile.tunnels {
        rule.name = rule.name.trim().to_owned();
        rule.bind_host = if rule.bind_host.trim().is_empty() {
            default_bind_host()
        } else {
            rule.bind_host.trim().to_owned()
        };
        if !valid_hostname(&rule.bind_host) {
            return Err("Enter a valid tunnel bind host.".to_owned());
        }
        if rule.bind_port == 0 {
            return Err("Tunnel port must be between 1 and 65535.".to_owned());
        }

        match rule.kind {
            PortForwardKind::Dynamic => {
                rule.target_host = None;
                rule.target_port = None;
                if rule.enabled
                    && !seen_local_binds.insert((rule.bind_host.clone(), rule.bind_port))
                {
                    return Err(format!(
                        "Duplicate local tunnel bind {}:{} in this host.",
                        rule.bind_host, rule.bind_port
                    ));
                }
            }
            PortForwardKind::Local | PortForwardKind::Remote => {
                let target_host = rule
                    .target_host
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .unwrap_or("127.0.0.1")
                    .to_owned();
                if !valid_hostname(&target_host) {
                    return Err("Enter a valid tunnel target host.".to_owned());
                }
                let target_port = rule.target_port.unwrap_or(0);
                if target_port == 0 {
                    return Err("Tunnel target port must be between 1 and 65535.".to_owned());
                }
                rule.target_host = Some(target_host);
                rule.target_port = Some(target_port);
                if rule.kind == PortForwardKind::Local
                    && rule.enabled
                    && !seen_local_binds.insert((rule.bind_host.clone(), rule.bind_port))
                {
                    return Err(format!(
                        "Duplicate local tunnel bind {}:{} in this host.",
                        rule.bind_host, rule.bind_port
                    ));
                }
            }
        }
    }

    Ok(())
}

impl OpsCatalog {
    pub(crate) fn load(path: &Path) -> Result<Self, String> {
        if !path.exists() {
            return Ok(Self::default());
        }
        let file =
            File::open(path).map_err(|error| format!("Could not read Ops SSH catalog: {error}"))?;
        let mut catalog: Self = serde_json::from_reader(BufReader::new(file))
            .map_err(|error| format!("Could not parse Ops SSH catalog: {error}"))?;
        catalog.format_version = FORMAT_VERSION;
        Ok(catalog)
    }

    pub(crate) fn save(&self, path: &Path) -> Result<(), String> {
        let parent = path
            .parent()
            .ok_or_else(|| "Ops SSH catalog path has no parent directory.".to_owned())?;
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("Could not create Ops catalog directory: {error}"))?;
        let mut temp = NamedTempFile::new_in(parent)
            .map_err(|error| format!("Could not create temp Ops catalog: {error}"))?;
        let serialized = serde_json::to_vec_pretty(self)
            .map_err(|error| format!("Could not serialize Ops catalog: {error}"))?;
        temp.write_all(&serialized)
            .map_err(|error| format!("Could not write Ops catalog: {error}"))?;
        temp.flush()
            .map_err(|error| format!("Could not flush Ops catalog: {error}"))?;
        temp.persist(path)
            .map_err(|error| format!("Could not save Ops catalog: {error}"))?;
        Ok(())
    }

    pub(crate) fn upsert_host(
        &mut self,
        mut profile: SshHostProfile,
    ) -> Result<SshHostProfile, String> {
        validate_host_profile(&mut profile)?;
        // Drop any tag IDs that no longer exist.
        let valid_tags: HashSet<Uuid> = self.tags.iter().map(|tag| tag.id).collect();
        profile.tag_ids.retain(|id| valid_tags.contains(id));

        if let Some(existing) = self.hosts.iter_mut().find(|item| item.id == profile.id) {
            *existing = profile.clone();
        } else {
            self.hosts.push(profile.clone());
        }
        Ok(profile)
    }

    /// Safely applies a synced SSH host profile:
    /// - Always preserves local `known_hosts_path`.
    /// - Clears `private_key_path` whenever `clear_credentials` is true (endpoint/auth changed).
    /// - Forces `auto_connect_tunnels = false` whenever `disable_auto_connect` is true.
    #[cfg(not(feature = "mac-app-store"))]
    pub(crate) fn upsert_synced_host_safe(
        &mut self,
        mut profile: SshHostProfile,
        clear_credentials: bool,
        disable_auto_connect: bool,
    ) -> Result<SshHostProfile, String> {
        let existing = self.hosts.iter().find(|item| item.id == profile.id);
        let local_key_path = if clear_credentials {
            None
        } else {
            existing.and_then(|item| item.private_key_path.clone())
        };
        let local_known_hosts = existing.and_then(|item| item.known_hosts_path.clone());
        profile.private_key_path = local_key_path;
        profile.known_hosts_path = local_known_hosts;
        profile.auto_reconnect_shell = !disable_auto_connect
            && !clear_credentials
            && existing.is_some_and(|item| {
                item.auto_reconnect_shell && super::same_ssh_endpoint(item, &profile)
            });
        if disable_auto_connect {
            profile.auto_connect_tunnels = false;
        }
        profile.has_saved_secret = false;
        profile.credential_needs_rebind = false;
        validate_host_profile_inner(&mut profile, false)?;
        let valid_tags: HashSet<Uuid> = self.tags.iter().map(|tag| tag.id).collect();
        profile.tag_ids.retain(|id| valid_tags.contains(id));

        if let Some(slot) = self.hosts.iter_mut().find(|item| item.id == profile.id) {
            *slot = profile.clone();
        } else {
            self.hosts.push(profile.clone());
        }
        Ok(profile)
    }

    pub(crate) fn delete_host(&mut self, host_id: Uuid) -> bool {
        let before = self.hosts.len();
        self.hosts.retain(|item| item.id != host_id);
        for host in &mut self.hosts {
            if host.proxy_jump_host_id == Some(host_id) {
                host.proxy_jump_host_id = None;
            }
        }
        self.hosts.len() != before
    }

    pub(crate) fn upsert_tag(&mut self, mut tag: OpsTag) -> Result<OpsTag, String> {
        tag.name = tag.name.trim().to_owned();
        if tag.name.is_empty() {
            return Err("Tag name cannot be empty.".to_owned());
        }
        if tag.name.chars().count() > 32 {
            return Err("Tag name must be 32 characters or fewer.".to_owned());
        }
        if let Some(existing) = self.tags.iter_mut().find(|item| item.id == tag.id) {
            *existing = tag.clone();
        } else {
            self.tags.push(tag.clone());
        }
        Ok(tag)
    }

    pub(crate) fn delete_tag(&mut self, tag_id: Uuid) -> bool {
        let before = self.tags.len();
        self.tags.retain(|item| item.id != tag_id);
        for host in &mut self.hosts {
            host.tag_ids.retain(|id| *id != tag_id);
        }
        self.tags.len() != before
    }
}
