//! Credential-free portable sync models for Terminal SSH hosts, Model views,
//! and Model logical table relationships, plus user-configurable sync scope.
use std::collections::BTreeMap;

use chrono::Utc;
use schema_model::{
    DataSourceProfile, DatabaseType, LogicalRelationship, LogicalRelationshipOrigin,
    LogicalRelationshipStatus, ObjectKey, RelationshipCardinality, RelationshipEndpoint,
};
use semantic_model::SavedView;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use snapshot_store::{LocalSnapshotStore, WorkspaceRecord};
use tauri::AppHandle;
use uuid::Uuid;

use super::{MergeAction, SyncError};

const MAX_WORKSPACE_RECORDS_PER_STREAM: usize = 2_000;
const MAX_AGENT_RUNS_PER_REPO: usize = 100;

pub(super) const ALLOWED_WORKSPACE_ENTITY_TYPES: &[&str] = &[
    "user_preference",
    "saved_query",
    "query_draft",
    "preflight_review",
    "code_review_note",
    "code_review_line_comment",
    "agent_connection",
    "agent_role",
    "agent_task",
    "agent_run",
];

const fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub struct SyncScope {
    #[serde(default = "default_true")]
    pub connections: bool,
    #[serde(default = "default_true")]
    pub ssh_hosts: bool,
    #[serde(default = "default_true")]
    pub model_views: bool,
    #[serde(default = "default_true")]
    pub model_relationships: bool,
    #[serde(default)]
    pub workspace_records: bool,
    #[serde(default)]
    pub global_note: bool,
}

impl Default for SyncScope {
    fn default() -> Self {
        Self {
            connections: true,
            ssh_hosts: true,
            model_views: true,
            model_relationships: true,
            workspace_records: true,
            global_note: true,
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::enum_variant_names)]
pub enum SyncConflictStrategy {
    #[default]
    KeepBoth,
    KeepLocal,
    KeepRemote,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncLocalCounts {
    pub connections: usize,
    pub ssh_hosts: usize,
    pub model_views: usize,
    pub model_relationships: usize,
    pub workspace_records: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableModelTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_origin_id: Option<Uuid>,
    pub database_type: DatabaseType,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub display_name: String,
}

impl PortableModelTarget {
    pub(super) fn stable_key(&self) -> String {
        let origin = self
            .source_origin_id
            .map_or_else(String::new, |id| id.simple().to_string());
        let mut digest = Sha256::new();
        digest.update(origin.as_bytes());
        digest.update(b"|");
        digest.update(format!("{:?}", self.database_type).as_bytes());
        digest.update(b"|");
        digest.update(self.host.to_ascii_lowercase().as_bytes());
        digest.update(b"|");
        digest.update(self.port.to_string().as_bytes());
        digest.update(b"|");
        digest.update(self.database.to_ascii_lowercase().as_bytes());
        format!("{:x}", digest.finalize())
    }

    pub(super) fn is_valid(&self) -> bool {
        !self.database.trim().is_empty()
            && !self.database.contains(['/', '\\'])
            && !self.display_name.trim().is_empty()
            && (self.database_type == DatabaseType::Sqlite
                || (!self.host.trim().is_empty() && self.port != 0))
    }
}

pub(super) fn target_for_profile(
    profile: &DataSourceProfile,
    all_profiles: &[DataSourceProfile],
    origin_lookup: &dyn Fn(Uuid) -> Option<Uuid>,
) -> Option<PortableModelTarget> {
    let sqlite = profile.database_type == DatabaseType::Sqlite;
    let database = if sqlite {
        profile
            .database
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or_default()
            .to_owned()
    } else {
        profile.database.clone()
    };
    if database.trim().is_empty() {
        return None;
    }
    let parent_origin = if let Some(server_id) = profile.server_source_id {
        all_profiles
            .iter()
            .find(|item| item.id == server_id)
            .map(|parent| {
                origin_lookup(parent.id)
                    .or_else(|| parent.connection_sync.map(|id| id.origin_id))
                    .unwrap_or(parent.id)
            })
    } else {
        Some(
            origin_lookup(profile.id)
                .or_else(|| profile.connection_sync.map(|id| id.origin_id))
                .unwrap_or(profile.id),
        )
    };
    let target = PortableModelTarget {
        source_origin_id: parent_origin,
        database_type: profile.database_type,
        host: if sqlite {
            String::new()
        } else {
            profile.host.clone()
        },
        port: if sqlite { 0 } else { profile.port },
        database,
        display_name: profile.display_name.clone(),
    };
    target.is_valid().then_some(target)
}

pub(super) fn resolve_target(
    target: &PortableModelTarget,
    all_profiles: &[DataSourceProfile],
    origin_lookup: &dyn Fn(Uuid) -> Option<Uuid>,
) -> Option<Uuid> {
    let sqlite = target.database_type == DatabaseType::Sqlite;
    let profile_db = |profile: &DataSourceProfile| -> String {
        if profile.database_type == DatabaseType::Sqlite {
            profile
                .database
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or_default()
                .to_owned()
        } else {
            profile.database.clone()
        }
    };
    if let Some(origin_id) = target.source_origin_id {
        // 1. Exact standalone connection origin match.
        if let Some(found) = all_profiles.iter().find(|profile| {
            profile.server_source_id.is_none()
                && profile.database_type == target.database_type
                && profile_db(profile).eq_ignore_ascii_case(&target.database)
                && origin_lookup(profile.id)
                    .or_else(|| profile.connection_sync.map(|id| id.origin_id))
                    .unwrap_or(profile.id)
                    == origin_id
        }) {
            return Some(found.id);
        }
        // 2. Child workspace under a synced server connection matching parent origin + database.
        if let Some(found) = all_profiles.iter().find(|profile| {
            let Some(server_id) = profile.server_source_id else {
                return false;
            };
            profile.database_type == target.database_type
                && profile_db(profile).eq_ignore_ascii_case(&target.database)
                && all_profiles.iter().any(|parent| {
                    parent.id == server_id
                        && origin_lookup(parent.id)
                            .or_else(|| parent.connection_sync.map(|id| id.origin_id))
                            .unwrap_or(parent.id)
                            == origin_id
                })
        }) {
            return Some(found.id);
        }
    }
    // 3. Fallback by (database_type, host, port, database) for network databases,
    //    or for legacy SQLite targets that lack a source_origin_id.
    //    Never attach an origin-tagged SQLite view/relationship to an unrelated SQLite file
    //    merely because both happen to be named e.g. `dev.db`.
    if sqlite && target.source_origin_id.is_some() {
        return None;
    }
    all_profiles
        .iter()
        .find(|profile| {
            profile.database_type == target.database_type
                && profile_db(profile).eq_ignore_ascii_case(&target.database)
                && (sqlite
                    || (profile.host.eq_ignore_ascii_case(&target.host)
                        && profile.port == target.port))
        })
        .map(|profile| profile.id)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableOpsTag {
    pub id: Uuid,
    pub name: String,
    pub icon: String,
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortablePortForwardRule {
    pub id: Uuid,
    #[serde(default)]
    pub name: String,
    pub kind: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub bind_host: String,
    pub bind_port: u16,
    #[serde(default)]
    pub target_host: Option<String>,
    #[serde(default)]
    pub target_port: Option<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(clippy::struct_excessive_bools)]
pub struct PortableSshHost {
    pub id: Uuid,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: String,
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
    #[serde(default)]
    pub notify_on_status_change: bool,
    #[serde(default)]
    pub tunnels: Vec<PortablePortForwardRule>,
}

fn valid_ssh_hostname(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && !trimmed.starts_with('-')
        && trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ".-_:[]".contains(ch))
}

fn valid_ssh_username(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && !trimmed.starts_with('-')
        && trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ".-_@+".contains(ch))
}

fn valid_ssh_proxy_jump(raw: &str) -> bool {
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

impl PortableSshHost {
    pub(super) fn is_valid(&self) -> bool {
        if self.id.is_nil()
            || !valid_ssh_hostname(&self.host)
            || self.port == 0
            || !valid_ssh_username(&self.username)
            || !matches!(self.auth.as_str(), "agent" | "privateKey" | "password")
            || self.proxy_jump_host_id == Some(self.id)
        {
            return false;
        }
        if let Some(raw_jump) = self
            .proxy_jump_raw
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            && !valid_ssh_proxy_jump(raw_jump)
        {
            return false;
        }
        let mut seen_local_binds = std::collections::BTreeSet::new();
        for rule in &self.tunnels {
            if rule.id.is_nil()
                || rule.bind_port == 0
                || !matches!(rule.kind.as_str(), "local" | "remote" | "dynamic")
            {
                return false;
            }
            let bind_host = if rule.bind_host.trim().is_empty() {
                "127.0.0.1"
            } else {
                rule.bind_host.trim()
            };
            if !valid_ssh_hostname(bind_host) {
                return false;
            }
            if rule.kind != "dynamic" {
                let target_host = rule
                    .target_host
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .unwrap_or("127.0.0.1");
                if !valid_ssh_hostname(target_host) || rule.target_port.unwrap_or(0) == 0 {
                    return false;
                }
            }
            if rule.enabled
                && matches!(rule.kind.as_str(), "local" | "dynamic")
                && !seen_local_binds.insert((bind_host.to_owned(), rule.bind_port))
            {
                return false;
            }
        }
        true
    }

    fn summary_detail(&self) -> String {
        let base = format!("{}@{}:{}", self.username, self.host, self.port);
        if self.tunnels.is_empty() {
            base
        } else {
            format!("{base} · {} tunnels", self.tunnels.len())
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableModelView {
    pub id: Uuid,
    pub target: PortableModelTarget,
    pub name: String,
    pub root_table_keys: Vec<ObjectKey>,
    pub relationship_depth: u8,
}

impl PortableModelView {
    pub(super) fn from_saved(view: &SavedView, target: PortableModelTarget) -> Self {
        let mut normalized = view.clone();
        normalized.canonicalize();
        Self {
            id: normalized.id,
            target,
            name: normalized.name,
            root_table_keys: normalized.root_table_keys,
            relationship_depth: normalized.relationship_depth,
        }
    }

    pub(super) fn is_valid(&self) -> bool {
        !self.id.is_nil()
            && !self.name.trim().is_empty()
            && self.target.is_valid()
            && self.relationship_depth <= 3
    }

    pub(super) fn same_content(&self, local: &SavedView) -> bool {
        let mut left = self.root_table_keys.clone();
        left.sort();
        left.dedup();
        let mut right = local.root_table_keys.clone();
        right.sort();
        right.dedup();
        self.name.trim() == local.name.trim()
            && left == right
            && self.relationship_depth.min(3) == local.relationship_depth.min(3)
    }

    pub(super) fn into_saved(self, source_id: Uuid, local_id: Option<Uuid>) -> SavedView {
        let mut view = SavedView {
            id: local_id.unwrap_or(self.id),
            source_id,
            name: self.name.trim().to_owned(),
            root_table_keys: self.root_table_keys,
            relationship_depth: self.relationship_depth.min(3),
            updated_at: Utc::now(),
        };
        view.canonicalize();
        view
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableModelRelationship {
    pub id: Uuid,
    pub target: PortableModelTarget,
    pub name: String,
    pub source: RelationshipEndpoint,
    pub target_endpoint: RelationshipEndpoint,
    pub cardinality: RelationshipCardinality,
    pub status: LogicalRelationshipStatus,
    pub origin: LogicalRelationshipOrigin,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub evidence: Vec<String>,
}

impl PortableModelRelationship {
    pub(super) fn from_logical(rel: &LogicalRelationship, target: PortableModelTarget) -> Self {
        let mut normalized = rel.clone();
        normalized.canonicalize();
        Self {
            id: normalized.id,
            target,
            name: normalized.name,
            source: normalized.source,
            target_endpoint: normalized.target,
            cardinality: normalized.cardinality,
            status: normalized.status,
            origin: normalized.origin,
            note: normalized.note,
            evidence: normalized.evidence,
        }
    }

    pub(super) fn is_valid(&self) -> bool {
        !self.id.is_nil()
            && self.target.is_valid()
            && !self.source.columns.is_empty()
            && self.source.columns.len() == self.target_endpoint.columns.len()
    }

    pub(super) fn same_content(&self, local: &LogicalRelationship) -> bool {
        let mut a = self.clone();
        a.source.canonicalize();
        a.target_endpoint.canonicalize();
        let mut b = local.clone();
        b.canonicalize();
        a.name.trim() == b.name.trim()
            && a.source == b.source
            && a.target_endpoint == b.target
            && a.cardinality == b.cardinality
            && a.status == b.status
            && a.origin == b.origin
            && a.note == b.note
            && a.evidence == b.evidence
    }

    pub(super) fn into_logical(
        self,
        source_id: Uuid,
        local_id: Option<Uuid>,
        created_at: Option<chrono::DateTime<Utc>>,
    ) -> LogicalRelationship {
        let now = Utc::now();
        let mut rel = LogicalRelationship {
            id: local_id.unwrap_or(self.id),
            source_id,
            name: self.name,
            source: self.source,
            target: self.target_endpoint,
            cardinality: self.cardinality,
            status: self.status,
            origin: self.origin,
            note: self.note,
            evidence: self.evidence,
            created_at: created_at.unwrap_or(now),
            updated_at: now,
        };
        rel.canonicalize();
        rel
    }

    fn summary_title(&self) -> String {
        if !self.name.trim().is_empty() {
            return self.name.clone();
        }
        format!(
            "{}.{} -> {}.{}",
            self.source.table,
            self.source.columns.join(","),
            self.target_endpoint.table,
            self.target_endpoint.columns.join(",")
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableWorkspaceRecord {
    pub entity_type: String,
    pub scope_key: String,
    pub record_key: String,
    pub workspace_id: String,
    pub owner_id: String,
    pub visibility: String,
    pub status: String,
    pub version: i64,
    pub payload_json: String,
    #[serde(default)]
    pub external_ref_json: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

impl PortableWorkspaceRecord {
    pub(super) fn is_valid(&self) -> bool {
        ALLOWED_WORKSPACE_ENTITY_TYPES.contains(&self.entity_type.as_str())
            && !self.scope_key.trim().is_empty()
            && !self.record_key.trim().is_empty()
            && !self.workspace_id.trim().is_empty()
            && self.version >= 1
    }

    fn key(&self) -> (&str, &str, &str, &str) {
        (
            self.entity_type.as_str(),
            self.scope_key.as_str(),
            self.record_key.as_str(),
            self.workspace_id.as_str(),
        )
    }

    #[cfg(test)]
    fn effective_timestamp(&self) -> &str {
        self.deleted_at
            .as_deref()
            .unwrap_or(self.updated_at.as_str())
    }
}

pub(super) fn sanitize_portable_record(
    record: &WorkspaceRecord,
) -> Option<PortableWorkspaceRecord> {
    let empty_keys = std::collections::BTreeSet::new();
    if !ALLOWED_WORKSPACE_ENTITY_TYPES.contains(&record.entity_type.as_str())
        || super::entity_codec::is_github_blocked_workspace_record(record, &empty_keys)
    {
        return None;
    }
    let cleaned = sync_engine::sanitize_workspace_payload_outbound(
        &record.entity_type,
        &record.record_key,
        &record.payload_json,
    )?;
    let payload_json = serde_json::to_string(&cleaned).ok()?;
    let external_ref_json = record
        .external_ref_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
        .and_then(|mut val| {
            let _ = sync_engine::strip_sensitive_json_fields(&mut val);
            serde_json::to_string(&val).ok()
        });
    let portable = PortableWorkspaceRecord {
        entity_type: record.entity_type.clone(),
        scope_key: record.scope_key.clone(),
        record_key: record.record_key.clone(),
        workspace_id: record.workspace_id.clone(),
        owner_id: record.owner_id.clone(),
        visibility: record.visibility.clone(),
        status: record.status.clone(),
        version: record.version,
        payload_json,
        external_ref_json,
        created_at: record.created_at.clone(),
        updated_at: record.updated_at.clone(),
        deleted_at: record.deleted_at.clone(),
    };
    portable.is_valid().then_some(portable)
}

#[cfg(test)]
fn preserve_local_device_fields(
    remote: &PortableWorkspaceRecord,
    local: Option<&WorkspaceRecord>,
) -> String {
    let Ok(remote_val) = serde_json::from_str::<serde_json::Value>(&remote.payload_json) else {
        return remote.payload_json.clone();
    };
    let local_val =
        local.and_then(|rec| serde_json::from_str::<serde_json::Value>(&rec.payload_json).ok());
    let keep_confirmed_host = if remote.entity_type == "agent_connection" {
        let local_origin = local_val
            .as_ref()
            .and_then(sync_engine::extract_agent_endpoint)
            .and_then(sync_engine::normalized_url_origin);
        let remote_origin = sync_engine::extract_agent_endpoint(&remote_val)
            .and_then(sync_engine::normalized_url_origin);
        local_origin.is_some() && local_origin == remote_origin
    } else {
        false
    };
    let sanitized = sync_engine::sanitize_workspace_payload_inbound(
        &remote.entity_type,
        &remote.record_key,
        &remote_val,
        local_val.as_ref(),
        keep_confirmed_host,
    );
    serde_json::to_string(&sanitized).unwrap_or_else(|_| remote.payload_json.clone())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExtraKind {
    SshHost,
    ModelView,
    ModelRelationship,
    WorkspaceRecord,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtraPreviewRow {
    pub kind: ExtraKind,
    pub title: String,
    pub detail: String,
    pub action: MergeAction,
}

#[derive(Debug, Clone, Default)]
pub(super) struct LocalExtras {
    pub ssh_tags: Vec<PortableOpsTag>,
    pub ssh_hosts: Vec<PortableSshHost>,
    pub views_by_source: BTreeMap<Uuid, Vec<SavedView>>,
    pub relationships_by_source: BTreeMap<Uuid, Vec<LogicalRelationship>>,
    pub views_by_target: BTreeMap<String, (PortableModelTarget, Vec<PortableModelView>)>,
    pub relationships_by_target:
        BTreeMap<String, (PortableModelTarget, Vec<PortableModelRelationship>)>,
    pub workspace_records: Vec<WorkspaceRecord>,
    pub workspace_records_by_type: BTreeMap<String, Vec<PortableWorkspaceRecord>>,
}

#[cfg(not(feature = "mac-app-store"))]
pub(super) fn ops_tag_to_portable(
    tag: &crate::ops::catalog::OpsTag,
) -> Result<PortableOpsTag, SyncError> {
    let value = serde_json::to_value(tag).map_err(|_| SyncError::Unavailable)?;
    serde_json::from_value(value).map_err(|_| SyncError::Unavailable)
}

#[cfg(not(feature = "mac-app-store"))]
pub(super) fn portable_to_ops_tag(tag: &PortableOpsTag) -> Option<crate::ops::catalog::OpsTag> {
    let value = serde_json::to_value(tag).ok()?;
    serde_json::from_value(value).ok()
}

#[cfg(not(feature = "mac-app-store"))]
pub(super) fn ops_host_to_portable(
    host: &crate::ops::catalog::SshHostProfile,
) -> Result<PortableSshHost, SyncError> {
    // Explicit allowlist: NEVER export private_key_path or has_saved_secret.
    let auth = serde_json::to_value(host.auth)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .ok_or(SyncError::Unavailable)?;
    let mut tunnels = Vec::with_capacity(host.tunnels.len());
    for rule in &host.tunnels {
        let kind = serde_json::to_value(rule.kind)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .ok_or(SyncError::Unavailable)?;
        tunnels.push(PortablePortForwardRule {
            id: rule.id,
            name: rule.name.clone(),
            kind,
            enabled: rule.enabled,
            bind_host: rule.bind_host.clone(),
            bind_port: rule.bind_port,
            target_host: rule.target_host.clone(),
            target_port: rule.target_port,
        });
    }
    Ok(PortableSshHost {
        id: host.id,
        name: host.name.clone(),
        host: host.host.clone(),
        port: host.port,
        username: host.username.clone(),
        auth,
        proxy_jump_host_id: host.proxy_jump_host_id,
        proxy_jump_raw: host.proxy_jump_raw.clone(),
        tag_ids: host.tag_ids.clone(),
        pinned: host.pinned,
        auto_connect_tunnels: host.auto_connect_tunnels,
        auto_reconnect: host.auto_reconnect,
        notify_on_status_change: host.notify_on_status_change,
        tunnels,
    })
}

#[cfg(not(feature = "mac-app-store"))]
pub(super) fn portable_to_ops_host(
    host: &PortableSshHost,
) -> Option<crate::ops::catalog::SshHostProfile> {
    let auth = serde_json::from_value(serde_json::Value::String(host.auth.clone())).ok()?;
    let mut tunnels = Vec::with_capacity(host.tunnels.len());
    for rule in &host.tunnels {
        let kind = serde_json::from_value(serde_json::Value::String(rule.kind.clone())).ok()?;
        tunnels.push(crate::ops::catalog::PortForwardRule {
            id: rule.id,
            name: rule.name.clone(),
            kind,
            enabled: rule.enabled,
            bind_host: rule.bind_host.clone(),
            bind_port: rule.bind_port,
            target_host: rule.target_host.clone(),
            target_port: rule.target_port,
        });
    }
    Some(crate::ops::catalog::SshHostProfile {
        id: host.id,
        name: host.name.clone(),
        host: host.host.clone(),
        port: host.port,
        username: host.username.clone(),
        auth,
        private_key_path: None,
        known_hosts_path: None,
        proxy_jump_host_id: host.proxy_jump_host_id,
        proxy_jump_raw: host.proxy_jump_raw.clone(),
        tag_ids: host.tag_ids.clone(),
        pinned: host.pinned,
        auto_connect_tunnels: host.auto_connect_tunnels,
        auto_reconnect: host.auto_reconnect,
        notify_on_status_change: host.notify_on_status_change,
        remote_shell_integration: crate::ops::catalog::RemoteShellIntegration::Off,
        auto_reconnect_shell: false,
        tunnels,
        has_saved_secret: false,
        credential_needs_rebind: false,
    })
}

pub(super) async fn load_local_extras(
    store: &LocalSnapshotStore,
    app: Option<&AppHandle>,
    local_profiles: &[DataSourceProfile],
    origin_lookup: &(dyn Fn(Uuid) -> Option<Uuid> + Sync),
) -> Result<LocalExtras, SyncError> {
    let mut extras = LocalExtras::default();

    #[cfg(not(feature = "mac-app-store"))]
    if let Some(app_handle) = app
        && let Ok(catalog) = crate::ops::load_catalog_for_sync(app_handle)
    {
        for tag in &catalog.tags {
            if let Ok(portable) = ops_tag_to_portable(tag) {
                extras.ssh_tags.push(portable);
            }
        }
        for host in &catalog.hosts {
            if let Ok(portable) = ops_host_to_portable(host)
                && portable.is_valid()
            {
                extras.ssh_hosts.push(portable);
            }
        }
    }
    #[cfg(feature = "mac-app-store")]
    let _ = app;

    for profile in local_profiles {
        let views = store
            .list_views(profile.id)
            .await
            .map_err(|_| SyncError::Unavailable)?;
        let rels = store
            .list_logical_relationships(profile.id)
            .await
            .map_err(|_| SyncError::Unavailable)?;
        if !views.is_empty() {
            extras.views_by_source.insert(profile.id, views.clone());
        }
        if !rels.is_empty() {
            extras
                .relationships_by_source
                .insert(profile.id, rels.clone());
        }
        let Some(target) = target_for_profile(profile, local_profiles, origin_lookup) else {
            continue;
        };
        let key = target.stable_key();
        if !views.is_empty() {
            let mut portable: Vec<_> = views
                .iter()
                .map(|v| PortableModelView::from_saved(v, target.clone()))
                .filter(PortableModelView::is_valid)
                .collect();
            portable.sort_by_key(|v| v.id);
            if !portable.is_empty() {
                extras
                    .views_by_target
                    .insert(key.clone(), (target.clone(), portable));
            }
        }
        if !rels.is_empty() {
            let mut portable: Vec<_> = rels
                .iter()
                .map(|r| PortableModelRelationship::from_logical(r, target.clone()))
                .filter(PortableModelRelationship::is_valid)
                .collect();
            portable.sort_by_key(|r| r.id);
            if !portable.is_empty() {
                extras
                    .relationships_by_target
                    .insert(key, (target, portable));
            }
        }
    }

    populate_local_workspace_records(store, &mut extras).await;

    Ok(extras)
}

async fn populate_local_workspace_records(store: &LocalSnapshotStore, extras: &mut LocalExtras) {
    let Ok(records) = store.list_workspace_records(None, None, true).await else {
        return;
    };
    extras.workspace_records.clone_from(&records);
    let github_task_keys = super::entity_codec::collect_github_task_keys(&records);
    let mut by_type: BTreeMap<String, Vec<PortableWorkspaceRecord>> = BTreeMap::new();
    for rec in &records {
        if super::entity_codec::is_github_blocked_workspace_record(rec, &github_task_keys) {
            continue;
        }
        if let Some(portable) = sanitize_portable_record(rec) {
            by_type
                .entry(portable.entity_type.clone())
                .or_default()
                .push(portable);
        }
    }
    if let Some(runs) = by_type.get_mut("agent_run") {
        let mut by_scope: BTreeMap<String, Vec<PortableWorkspaceRecord>> = BTreeMap::new();
        for item in runs.drain(..) {
            by_scope
                .entry(item.scope_key.clone())
                .or_default()
                .push(item);
        }
        for (_, mut scope_runs) in by_scope {
            scope_runs.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
            scope_runs.truncate(MAX_AGENT_RUNS_PER_REPO);
            runs.extend(scope_runs);
        }
    }
    for list in by_type.values_mut() {
        list.sort_by(|a, b| a.key().cmp(&b.key()));
        if list.len() > MAX_WORKSPACE_RECORDS_PER_STREAM {
            list.truncate(MAX_WORKSPACE_RECORDS_PER_STREAM);
        }
    }
    extras.workspace_records_by_type = by_type;
}

#[derive(Debug, Default)]
pub(super) struct ExtraMerge {
    pub rows: Vec<ExtraPreviewRow>,
    pub ssh_tags: Vec<PortableOpsTag>,
    pub ssh_hosts: Vec<PortableSshHost>,
    pub views: Vec<SavedView>,
    pub relationships: Vec<LogicalRelationship>,
    pub workspace_records: Vec<WorkspaceRecord>,
}

pub(super) fn merge_ssh_items(
    tags: &[PortableOpsTag],
    hosts: &[PortableSshHost],
    local: &LocalExtras,
    conflict_strategy: SyncConflictStrategy,
    merged: &mut ExtraMerge,
) -> bool {
    let mut skipped_conflict = false;
    for tag in tags {
        let same_id = local.ssh_tags.iter().find(|existing| existing.id == tag.id);
        let skip_tag = same_id.is_some_and(|existing| {
            existing == tag || conflict_strategy == SyncConflictStrategy::KeepLocal
        });
        if !skip_tag && !merged.ssh_tags.iter().any(|queued| queued.id == tag.id) {
            merged.ssh_tags.push(tag.clone());
        }
    }
    for host in hosts {
        let existing = local
            .ssh_hosts
            .iter()
            .find(|item| item.id == host.id)
            .or_else(|| {
                local.ssh_hosts.iter().find(|item| {
                    item.name.eq_ignore_ascii_case(&host.name)
                        && item.host.eq_ignore_ascii_case(&host.host)
                        && item.port == host.port
                        && item.username == host.username
                })
            });
        let action = match existing {
            Some(found) if found == host => MergeAction::Unchanged,
            Some(_) if conflict_strategy == SyncConflictStrategy::KeepLocal => {
                skipped_conflict = true;
                MergeAction::Unchanged
            }
            Some(_) if conflict_strategy == SyncConflictStrategy::KeepBoth => MergeAction::Conflict,
            Some(_) => MergeAction::Update,
            None => MergeAction::Add,
        };
        if action != MergeAction::Unchanged {
            let mut updated = host.clone();
            updated.auto_connect_tunnels = false;
            if action == MergeAction::Conflict {
                // KeepBoth creates a distinct renamed copy so manual import NEVER overwrites local SSH hosts.
                updated.id = Uuid::new_v4();
                updated.name = format!("{} (Imported)", updated.name);
            } else if let Some(found) = existing {
                updated.id = found.id;
            }
            merged.ssh_hosts.push(updated);
        }
        merged.rows.push(ExtraPreviewRow {
            kind: ExtraKind::SshHost,
            title: host.name.clone(),
            detail: host.summary_detail(),
            action,
        });
    }
    skipped_conflict
}

pub(super) fn merge_model_views(
    source_id: Uuid,
    views: &[PortableModelView],
    local: &LocalExtras,
    conflict_strategy: SyncConflictStrategy,
    merged: &mut ExtraMerge,
) -> bool {
    let mut skipped_conflict = false;
    let existing_views = local
        .views_by_source
        .get(&source_id)
        .map_or(&[][..], Vec::as_slice);
    for view in views {
        let existing = existing_views
            .iter()
            .find(|item| item.id == view.id)
            .or_else(|| {
                existing_views
                    .iter()
                    .find(|item| item.name.eq_ignore_ascii_case(&view.name))
            });
        let action = match existing {
            Some(found) if view.same_content(found) => MergeAction::Unchanged,
            Some(_) if conflict_strategy == SyncConflictStrategy::KeepLocal => {
                skipped_conflict = true;
                MergeAction::Unchanged
            }
            Some(_) => MergeAction::Update,
            None => MergeAction::Add,
        };
        if action != MergeAction::Unchanged {
            merged
                .views
                .push(view.clone().into_saved(source_id, existing.map(|e| e.id)));
        }
        merged.rows.push(ExtraPreviewRow {
            kind: ExtraKind::ModelView,
            title: view.name.clone(),
            detail: format!(
                "{} · {} tables",
                view.target.display_name,
                view.root_table_keys.len()
            ),
            action,
        });
    }
    skipped_conflict
}

pub(super) fn merge_model_relationships(
    source_id: Uuid,
    relationships: &[PortableModelRelationship],
    local: &LocalExtras,
    conflict_strategy: SyncConflictStrategy,
    merged: &mut ExtraMerge,
) -> bool {
    let mut skipped_conflict = false;
    let existing_rels = local
        .relationships_by_source
        .get(&source_id)
        .map_or(&[][..], Vec::as_slice);
    for rel in relationships {
        let existing = existing_rels
            .iter()
            .find(|item| item.id == rel.id)
            .or_else(|| {
                existing_rels
                    .iter()
                    .find(|item| item.source == rel.source && item.target == rel.target_endpoint)
            });
        let action = match existing {
            Some(found) if rel.same_content(found) => MergeAction::Unchanged,
            Some(_) if conflict_strategy == SyncConflictStrategy::KeepLocal => {
                skipped_conflict = true;
                MergeAction::Unchanged
            }
            Some(_) => MergeAction::Update,
            None => MergeAction::Add,
        };
        if action != MergeAction::Unchanged {
            merged.relationships.push(rel.clone().into_logical(
                source_id,
                existing.map(|e| e.id),
                existing.map(|e| e.created_at),
            ));
        }
        merged.rows.push(ExtraPreviewRow {
            kind: ExtraKind::ModelRelationship,
            title: rel.summary_title(),
            detail: rel.target.display_name.clone(),
            action,
        });
    }
    skipped_conflict
}

pub(super) async fn apply_extra_merge(
    store: &LocalSnapshotStore,
    app: Option<&AppHandle>,
    merged: &ExtraMerge,
) -> Result<(), SyncError> {
    #[cfg(not(feature = "mac-app-store"))]
    if (!merged.ssh_tags.is_empty() || !merged.ssh_hosts.is_empty())
        && let Some(app_handle) = app
    {
        let tags: Vec<_> = merged
            .ssh_tags
            .iter()
            .filter_map(portable_to_ops_tag)
            .collect();
        let hosts: Vec<_> = merged
            .ssh_hosts
            .iter()
            .filter_map(portable_to_ops_host)
            .collect();
        crate::ops::merge_synced_catalog(app_handle, &tags, &hosts)
            .map_err(|_| SyncError::Unavailable)?;
    }
    #[cfg(feature = "mac-app-store")]
    let _ = app;

    for view in &merged.views {
        store
            .save_view(view)
            .await
            .map_err(|_| SyncError::Unavailable)?;
    }
    for rel in &merged.relationships {
        store
            .save_logical_relationship(rel)
            .await
            .map_err(|_| SyncError::Unavailable)?;
    }
    for record in &merged.workspace_records {
        store
            .merge_synced_workspace_record(record)
            .await
            .map_err(|_| SyncError::Unavailable)?;
    }
    Ok(())
}

#[cfg(test)]
pub(super) fn merge_workspace_records(
    remote_records: &[PortableWorkspaceRecord],
    local: &LocalExtras,
    conflict_strategy: SyncConflictStrategy,
    merged: &mut ExtraMerge,
) -> bool {
    let mut skipped_conflict = false;
    for remote in remote_records {
        let existing = local.workspace_records.iter().find(|loc| {
            loc.entity_type == remote.entity_type
                && loc.scope_key == remote.scope_key
                && loc.record_key == remote.record_key
                && loc.workspace_id == remote.workspace_id
        });
        let merged_payload = preserve_local_device_fields(remote, existing);
        let action = match existing {
            Some(loc) => {
                let same = loc.payload_json == merged_payload
                    && loc.status == remote.status
                    && loc.deleted_at == remote.deleted_at;
                if same {
                    MergeAction::Unchanged
                } else {
                    match conflict_strategy {
                        SyncConflictStrategy::KeepLocal => {
                            skipped_conflict = true;
                            MergeAction::Unchanged
                        }
                        SyncConflictStrategy::KeepRemote => MergeAction::Update,
                        SyncConflictStrategy::KeepBoth => {
                            let local_ts =
                                loc.deleted_at.as_deref().unwrap_or(loc.updated_at.as_str());
                            let remote_ts = remote.effective_timestamp();
                            if (remote_ts, remote.version) > (local_ts, loc.version) {
                                MergeAction::Update
                            } else {
                                MergeAction::Unchanged
                            }
                        }
                    }
                }
            }
            None => {
                if remote.deleted_at.is_some() {
                    MergeAction::Unchanged
                } else {
                    MergeAction::Add
                }
            }
        };
        if action != MergeAction::Unchanged {
            merged.workspace_records.push(WorkspaceRecord {
                id: existing.map_or_else(|| Uuid::new_v4().to_string(), |loc| loc.id.clone()),
                entity_type: remote.entity_type.clone(),
                scope_key: remote.scope_key.clone(),
                record_key: remote.record_key.clone(),
                workspace_id: remote.workspace_id.clone(),
                owner_id: remote.owner_id.clone(),
                visibility: remote.visibility.clone(),
                status: remote.status.clone(),
                version: remote.version,
                payload_json: merged_payload,
                external_ref_json: remote.external_ref_json.clone(),
                created_at: existing
                    .map_or_else(|| remote.created_at.clone(), |loc| loc.created_at.clone()),
                updated_at: remote.updated_at.clone(),
                deleted_at: remote.deleted_at.clone(),
            });
        }
        merged.rows.push(ExtraPreviewRow {
            kind: ExtraKind::WorkspaceRecord,
            title: format!("{}: {}", remote.entity_type, remote.record_key),
            detail: remote.scope_key.clone(),
            action,
        });
    }
    skipped_conflict
}

#[cfg(test)]
mod workspace_record_sync_tests {
    use super::*;

    fn sample_record(
        entity_type: &str,
        record_key: &str,
        payload_json: &str,
        version: i64,
        updated_at: &str,
        deleted_at: Option<&str>,
    ) -> WorkspaceRecord {
        WorkspaceRecord {
            id: "rec-1".into(),
            entity_type: entity_type.into(),
            scope_key: "repo-alpha".into(),
            record_key: record_key.into(),
            workspace_id: "personal".into(),
            owner_id: "local".into(),
            visibility: "personal".into(),
            status: "open".into(),
            version,
            payload_json: payload_json.into(),
            external_ref_json: None,
            created_at: "2026-12-01T00:00:00Z".into(),
            updated_at: updated_at.into(),
            deleted_at: deleted_at.map(str::to_owned),
        }
    }

    #[test]
    fn sanitizes_agent_connection_secrets_and_task_device_paths() {
        let conn = sample_record(
            "agent_connection",
            "conn_1",
            r#"{"id":"conn_1","name":"OpenAI","apiKey":"sk-secret","confirmedHost":"api.openai.com","credentialRef":"wrong"}"#,
            1,
            "2026-12-01T01:00:00Z",
            None,
        );
        let portable_conn = sanitize_portable_record(&conn).unwrap();
        assert!(!portable_conn.payload_json.contains("sk-secret"));
        let parsed: serde_json::Value = serde_json::from_str(&portable_conn.payload_json).unwrap();
        assert_eq!(parsed["confirmedHost"], serde_json::Value::Null);
        assert_eq!(
            parsed["credentialRef"],
            "nodalstudio.agent.connection.conn_1"
        );

        let task = sample_record(
            "agent_task",
            "task_1",
            r#"{"id":"task_1","title":"T1","deviceWorktreePath":"/Users/alice/code"}"#,
            1,
            "2026-12-01T01:00:00Z",
            None,
        );
        let portable_task = sanitize_portable_record(&task).unwrap();
        assert!(!portable_task.payload_json.contains("/Users/alice/code"));

        let mut gh_task = task.clone();
        gh_task.external_ref_json = Some(
            r#"{"provider":"github","host":"github.com","owner":"org","repo":"app","number":5}"#
                .into(),
        );
        assert!(sanitize_portable_record(&gh_task).is_none());

        let mut bad_ref_task = task;
        bad_ref_task.external_ref_json = Some("{corrupt-json".into());
        assert!(sanitize_portable_record(&bad_ref_task).is_none());
    }

    #[test]
    fn folder_and_portable_agent_exports_exclude_native_session_bindings() {
        let run = sample_record(
            "agent_run",
            "run-example",
            r#"{"id":"run-example","worktreePath":"/device/private","nested":{"providerSessionId":"native","localSessionId":"device","nativeProjectId":"project"}}"#,
            1,
            "2026-12-01T01:00:00Z",
            None,
        );
        let portable = sanitize_portable_record(&run).unwrap();
        let portable_payload: serde_json::Value =
            serde_json::from_str(&portable.payload_json).unwrap();
        let folder = super::super::entity_codec::encode_workspace_record_outbound(&run).unwrap();
        assert_eq!(
            portable_payload,
            serde_json::json!({"id":"run-example","nested":{}})
        );
        assert_eq!(folder["payload"], portable_payload);
    }

    #[test]
    fn merges_workspace_records_with_idempotent_lww_and_tombstones() {
        let local_rec = sample_record(
            "saved_query",
            "list",
            r#"[{"id":"q1","name":"Local Newer"}]"#,
            2,
            "2026-12-01T02:00:00Z",
            None,
        );
        let local = LocalExtras {
            workspace_records: vec![local_rec.clone()],
            ..LocalExtras::default()
        };

        // 1. Older remote record must NOT overwrite newer local record.
        let older_remote = sanitize_portable_record(&sample_record(
            "saved_query",
            "list",
            r#"[{"id":"q1","name":"Stale Remote"}]"#,
            1,
            "2026-12-01T01:00:00Z",
            None,
        ))
        .unwrap();
        let mut merged = ExtraMerge::default();
        merge_workspace_records(
            &[older_remote],
            &local,
            SyncConflictStrategy::KeepBoth,
            &mut merged,
        );
        assert!(merged.workspace_records.is_empty());
        assert_eq!(merged.rows[0].action, MergeAction::Unchanged);

        // 2. Newer remote tombstone soft-deletes local record.
        let tombstone_remote = sanitize_portable_record(&sample_record(
            "saved_query",
            "list",
            "[]",
            3,
            "2026-12-01T03:00:00Z",
            Some("2026-12-01T03:00:00Z"),
        ))
        .unwrap();
        let mut merged2 = ExtraMerge::default();
        merge_workspace_records(
            &[tombstone_remote],
            &local,
            SyncConflictStrategy::KeepBoth,
            &mut merged2,
        );
        assert_eq!(merged2.workspace_records.len(), 1);
        assert_eq!(
            merged2.workspace_records[0].deleted_at.as_deref(),
            Some("2026-12-01T03:00:00Z")
        );
        assert_eq!(merged2.rows[0].action, MergeAction::Update);

        // 3. Identical record is Unchanged (idempotent).
        let identical_remote = sanitize_portable_record(&local_rec).unwrap();
        let mut merged3 = ExtraMerge::default();
        merge_workspace_records(
            &[identical_remote],
            &local,
            SyncConflictStrategy::KeepBoth,
            &mut merged3,
        );
        assert!(merged3.workspace_records.is_empty());
        assert_eq!(merged3.rows[0].action, MergeAction::Unchanged);
    }
}
