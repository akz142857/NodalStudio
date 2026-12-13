//! Bidirectional codecs mapping Nodal Studio's 5 synced domains to canonical `sync-engine`
//! JSON payloads and applying merged/resolved outcomes with mandatory security enforcement.
use std::collections::{BTreeMap, BTreeSet};

use chrono::Utc;
use schema_model::{
    ConnectionSecurity, ConnectionSyncIdentity, DataSourceProfile, DatabaseType,
    LogicalRelationship, SshConfig, TlsConfig,
};
use semantic_model::SavedView;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use snapshot_store::{LocalSnapshotStore, SyncTransactionBatch, WorkspaceRecord};
use sync_engine::{
    EntityChange, EntityKind, EntityOp, FieldDiff, HlcTimestamp, MergeOutcome, ReviewReason,
    SecurityAssessment, SecurityWarning, canonicalize_json, extract_agent_endpoint,
    normalized_url_origin, sanitize_workspace_payload_inbound, sanitize_workspace_payload_outbound,
    select_entity_heads, strip_sensitive_json_fields,
};
use tauri::AppHandle;
use uuid::Uuid;

use super::{
    PortableConnection, SyncEntry, SyncError, apply_remote_to_existing,
    extras::{
        ALLOWED_WORKSPACE_ENTITY_TYPES, PortableModelRelationship, PortableModelTarget,
        PortableModelView, PortableOpsTag, PortableSshHost, SyncLocalCounts, SyncScope,
        resolve_target, target_for_profile,
    },
};

#[cfg(not(feature = "mac-app-store"))]
use super::extras::{
    ops_host_to_portable, ops_tag_to_portable, portable_to_ops_host, portable_to_ops_tag,
};

const MAX_AGENT_RUNS_PER_REPO: usize = 100;

const ALLOWED_USER_PREF_KEYS: &[&str] = &[
    "nodalstudio.code.markdownPreview",
    "nodalstudio:code-review:compact-folders",
    "nodalstudio:code-review:preview-tab",
    "nodalstudio:table-data:row-panel-width",
];

// Use the existing Markdown note wire type so older folder clients retain this record when compacting.
pub(crate) const GLOBAL_NOTE_ENTITY_TYPE: &str = "code_review_note";
pub(crate) const GLOBAL_NOTE_SCOPE_KEY: &str = "nodalstudio:personal-note";
pub(crate) const LEGACY_GLOBAL_NOTE_IDS: [&str; 3] = ["first", "second", "third"];
pub(crate) const GLOBAL_NOTE_ALIAS_PREFIX: &str = "alias-";

fn is_added_global_note_id(id: &str) -> bool {
    id.strip_prefix("note-")
        .and_then(|value| value.split_once('-'))
        .is_some_and(|(time, uuid)| {
            time.len() == 13
                && time.bytes().all(|byte| byte.is_ascii_digit())
                && uuid.len() == 32
                && uuid
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
}

pub(crate) fn global_note_record_key(id: &str) -> Option<&str> {
    match id {
        "first" => Some("markdown"),
        "second" => Some("markdown-2"),
        "third" => Some("markdown-3"),
        _ => is_added_global_note_id(id).then_some(id),
    }
}

pub(crate) fn global_note_id_for_record_key(key: &str) -> Option<&str> {
    match key {
        "markdown" => Some("first"),
        "markdown-2" => Some("second"),
        "markdown-3" => Some("third"),
        _ => is_added_global_note_id(key).then_some(key),
    }
}

pub(crate) fn valid_global_note_alias(alias: &str) -> bool {
    alias == alias.trim() && alias.chars().count() <= 64 && !alias.chars().any(char::is_control)
}

// Reuse the existing portable workspace record envelope so older clients retain the
// preferences during compaction. The reserved scope never belongs to a project review.
fn navigation_order_items(entity_id: &str) -> Option<&'static [&'static str]> {
    match entity_id.strip_prefix("code_review_note|personal|nodalstudio:navigation-order|")? {
        "modes" => Some(&["code", "agents", "terminal", "explore", "database", "docs"]),
        "code" => Some(&[
            "projects",
            "files",
            "search",
            "changes",
            "tasks",
            "comments",
            "extensions",
        ]),
        "agents" => Some(&["projects", "sessions"]),
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NavigationOrder {
    items: Vec<String>,
    saved_at: u64,
}

fn navigation_order_rank<'a>(allowed: &[&str], payload: &'a Value) -> Option<(u64, &'a str)> {
    if payload.get("visibility").and_then(Value::as_str) != Some("personal") {
        return None;
    }
    let encoded = payload.pointer("/payload/value")?.as_str()?;
    if encoded.len() > 512 {
        return None;
    }
    let order = serde_json::from_str::<NavigationOrder>(encoded).ok()?;
    let mut seen = BTreeSet::new();
    (!order.items.is_empty()
        && order.saved_at <= 9_007_199_254_740_990
        && order
            .items
            .iter()
            .all(|item| allowed.contains(&item.as_str()) && seen.insert(item)))
    .then_some((order.saved_at, encoded))
}

/// A navigation order is one permutation. Concurrent saves choose one whole
/// permutation and join the heads, without asking the user to merge positions.
pub(super) fn resolve_navigation_order_conflict(
    kind: EntityKind,
    entity_id: &str,
    changes: &[EntityChange],
    outcome: MergeOutcome,
) -> MergeOutcome {
    if kind != EntityKind::WorkspaceRecord {
        return outcome;
    }
    let Some(allowed) = navigation_order_items(entity_id) else {
        return outcome;
    };
    let MergeOutcome::NeedsReview {
        reason: ReviewReason::Conflict,
        local,
        remote: Some(_),
        remote_rev,
        remote_hlc,
        remote_device_name,
        merged_parents,
        ..
    } = &outcome
    else {
        return outcome;
    };
    let heads = select_entity_heads(changes);
    let winner = local
        .iter()
        .chain(heads.iter().filter_map(|head| head.op.payload()))
        .filter_map(|payload| navigation_order_rank(allowed, payload).map(|rank| (rank, payload)))
        .max_by_key(|(rank, _)| *rank);
    let Some((_, payload)) = winner else {
        return outcome;
    };
    MergeOutcome::AutoApply {
        op: EntityOp::Upsert {
            payload: payload.clone(),
        },
        remote_rev: *remote_rev,
        remote_hlc: *remote_hlc,
        remote_device_name: remote_device_name.clone(),
        merged_parents: merged_parents.clone(),
        needs_merge_commit: true,
        changed_fields: Vec::new(),
    }
}

pub(super) fn is_global_note_entity(kind: EntityKind, entity_id: &str) -> bool {
    kind == EntityKind::WorkspaceRecord
        && entity_id
            .strip_prefix("code_review_note|personal|nodalstudio:personal-note|")
            .and_then(global_note_id_for_record_key)
            .is_some()
}

fn is_removed_global_note_payload(value: &Value) -> bool {
    value
        .get("status")
        .and_then(Value::as_str)
        .is_some_and(|status| status.starts_with("note-removed/"))
}

fn global_note_markdown(value: &Value) -> Option<&str> {
    value.pointer("/payload/markdown").and_then(Value::as_str)
}

/// Escalates concurrent Markdown edit vs. soft-removal (`status = "note-removed/..."`)
/// on a synced global note so a 3-way field merge never silently hides active edits in Trash.
pub(super) fn escalate_global_note_removal_conflict(
    kind: EntityKind,
    entity_id: &str,
    base: Option<&sync_engine::EntityBaseState>,
    local: Option<&Value>,
    changes: &[EntityChange],
    outcome: MergeOutcome,
) -> MergeOutcome {
    if !is_global_note_entity(kind, entity_id) {
        return outcome;
    }
    let MergeOutcome::AutoApply {
        op: EntityOp::Upsert { .. },
        remote_rev,
        remote_hlc,
        ref remote_device_name,
        ref merged_parents,
        ref changed_fields,
        ..
    } = outcome
    else {
        return outcome;
    };
    let Some(local_payload) = local else {
        return outcome;
    };
    let Some(remote_payload) = changes
        .iter()
        .find(|change| change.rev_id == remote_rev)
        .and_then(|change| change.op.payload())
    else {
        return outcome;
    };
    let base_payload = base.and_then(|state| state.base_payload.as_ref());
    let local_removed = is_removed_global_note_payload(local_payload);
    let remote_removed = is_removed_global_note_payload(remote_payload);
    let base_markdown = base_payload.and_then(global_note_markdown);
    let local_edited_markdown = global_note_markdown(local_payload) != base_markdown;
    let remote_edited_markdown = global_note_markdown(remote_payload) != base_markdown;
    if (remote_removed && !local_removed && local_edited_markdown)
        || (local_removed && !remote_removed && remote_edited_markdown)
    {
        return MergeOutcome::NeedsReview {
            reason: ReviewReason::Conflict,
            base: base_payload.cloned(),
            local: Some(local_payload.clone()),
            remote: Some(remote_payload.clone()),
            local_deleted: false,
            remote_deleted: false,
            diffs: changed_fields.clone(),
            remote_rev,
            remote_hlc,
            remote_device_name: remote_device_name.clone(),
            local_rev: base.and_then(|state| state.head_rev_id),
            merged_parents: merged_parents.clone(),
        };
    }
    outcome
}

pub(super) fn is_global_note_alias_entity(kind: EntityKind, entity_id: &str) -> bool {
    kind == EntityKind::WorkspaceRecord
        && entity_id
            .strip_prefix("code_review_note|personal|nodalstudio:personal-note|")
            .and_then(|key| key.strip_prefix(GLOBAL_NOTE_ALIAS_PREFIX))
            .and_then(global_note_id_for_record_key)
            .is_some()
}

fn is_global_note_record(kind: EntityKind, entity_id: &str) -> bool {
    is_global_note_entity(kind, entity_id) || is_global_note_alias_entity(kind, entity_id)
}

fn is_allowed_user_pref_key(entity_type: &str, record_key: &str) -> bool {
    entity_type != "user_preference" || ALLOWED_USER_PREF_KEYS.contains(&record_key)
}

/// Fail-closed check for a parsed JSON `externalRef` value on `agent_task` or `agent_run` records.
fn is_github_external_ref_value(val: &Value) -> bool {
    if val.is_null() {
        return false;
    }
    let Some(obj) = val.as_object() else {
        return true;
    };
    if obj.is_empty() {
        return false;
    }
    if obj
        .get("provider")
        .and_then(Value::as_str)
        .is_some_and(|p| p.trim().eq_ignore_ascii_case("github"))
    {
        return true;
    }
    for (key, value) in obj {
        let lower_key = key.to_ascii_lowercase();
        if lower_key.contains("github")
            || matches!(
                lower_key.as_str(),
                "host" | "repo" | "repokey" | "repo_key" | "repoid" | "repo_id" | "owner"
            )
        {
            return true;
        }
        if matches!(
            lower_key.as_str(),
            "url" | "htmlurl" | "html_url" | "externalurl" | "external_url"
        ) && value
            .as_str()
            .is_some_and(|s| s.to_ascii_lowercase().contains("github"))
        {
            return true;
        }
    }
    false
}

/// Fail-closed check for GitHub-linked external references on `agent_task` or `agent_run` records.
fn is_github_external_ref(raw: Option<&str>) -> bool {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        // Fail-closed: malformed external_ref_json is never exported.
        return true;
    };
    is_github_external_ref_value(&val)
}

fn has_non_empty_external_ref_field(val: &Value) -> bool {
    for key in ["externalRef", "external_ref"] {
        if let Some(ext) = val.get(key)
            && !ext.is_null()
            && (is_github_external_ref_value(ext)
                || !ext.as_object().is_some_and(serde_json::Map::is_empty))
        {
            return true;
        }
    }
    false
}

fn json_contains_substring(val: &Value, needle: &str) -> bool {
    match val {
        Value::String(s) => s.contains(needle),
        Value::Array(arr) => arr.iter().any(|item| json_contains_substring(item, needle)),
        Value::Object(map) => map.values().any(|v| json_contains_substring(v, needle)),
        _ => false,
    }
}

/// Fail-closed guard keeping GitHub-linked `agent_task` records device-local so GitHub issue/PR
/// metadata and external references are never exported into personal folder sync.
pub(super) fn is_github_linked_agent_task(rec: &WorkspaceRecord) -> bool {
    if rec.entity_type != "agent_task" {
        return false;
    }
    if is_github_external_ref(rec.external_ref_json.as_deref()) {
        return true;
    }
    if rec.payload_json.contains("<untrusted_github_content") {
        return true;
    }
    if let Ok(val) = serde_json::from_str::<Value>(&rec.payload_json)
        && has_non_empty_external_ref_field(&val)
    {
        return true;
    }
    false
}

/// Collects `(workspace_id, record_key)` keys for all GitHub-linked `agent_task` and
/// `agent_role` records (including tombstoned ones) so associated `agent_run` records —
/// even across managed worktrees with different `scope_key`s or without a `taskId` —
/// cannot leak private GitHub titles or prompts.
pub(super) fn collect_github_task_keys(records: &[WorkspaceRecord]) -> BTreeSet<(String, String)> {
    records
        .iter()
        .filter(|rec| is_github_linked_agent_task(rec) || is_github_linked_agent_role(rec))
        .map(|rec| (rec.workspace_id.clone(), rec.record_key.clone()))
        .collect()
}

/// Fail-closed guard keeping GitHub-linked `agent_run` records device-local (via direct
/// `external_ref_json`, embedded `externalRef`, parent `taskId` pointing to a GitHub-linked
/// `agent_task`, `roleId` pointing to a GitHub-dedicated `agent_role`, or embedded
/// `<untrusted_github_content` brief boundary).
pub(super) fn is_github_linked_agent_run(
    rec: &WorkspaceRecord,
    github_task_keys: &BTreeSet<(String, String)>,
) -> bool {
    if rec.entity_type != "agent_run" {
        return false;
    }
    if is_github_external_ref(rec.external_ref_json.as_deref()) {
        return true;
    }
    if rec.payload_json.contains("<untrusted_github_content") {
        return true;
    }
    if let Ok(val) = serde_json::from_str::<Value>(&rec.payload_json) {
        if has_non_empty_external_ref_field(&val) {
            return true;
        }
        if let Some(task_id) = val
            .get("taskId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && github_task_keys.contains(&(rec.workspace_id.clone(), task_id.to_owned()))
        {
            return true;
        }
        if let Some(role_id) = val
            .get("roleId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && github_task_keys.contains(&(rec.workspace_id.clone(), role_id.to_owned()))
        {
            return true;
        }
    }
    false
}

/// Fail-closed guard keeping GitHub-dedicated `agent_role` sessions device-local so private
/// GitHub issue/PR titles in dedicated session labels are never exported into personal folder sync.
pub(super) fn is_github_linked_agent_role(rec: &WorkspaceRecord) -> bool {
    if rec.entity_type != "agent_role" {
        return false;
    }
    if is_github_external_ref(rec.external_ref_json.as_deref()) {
        return true;
    }
    if rec.payload_json.contains("<untrusted_github_content") {
        return true;
    }
    if let Ok(val) = serde_json::from_str::<Value>(&rec.payload_json)
        && has_non_empty_external_ref_field(&val)
    {
        return true;
    }
    false
}

pub(super) fn is_github_blocked_workspace_record(
    rec: &WorkspaceRecord,
    github_task_keys: &BTreeSet<(String, String)>,
) -> bool {
    is_github_linked_agent_task(rec)
        || is_github_linked_agent_run(rec, github_task_keys)
        || is_github_linked_agent_role(rec)
}

/// Persisted and UI-facing representation of one intercepted conflict or security boundary item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingSyncReviewItem {
    pub review_id: String,
    pub entity_kind: EntityKind,
    pub entity_id: String,
    pub title: String,
    pub detail: String,
    pub reason: ReviewReason,
    pub warnings: Vec<SecurityWarning>,
    pub assessment: SecurityAssessment,
    pub remote_device_name: String,
    pub remote_hlc: HlcTimestamp,
    pub remote_rev_id: Uuid,
    pub local_rev_id: Option<Uuid>,
    pub merged_parents: Vec<Uuid>,
    #[serde(default)]
    pub needs_merge_commit: bool,
    pub local_deleted: bool,
    pub remote_deleted: bool,
    pub base_payload: Option<Value>,
    pub local_payload: Option<Value>,
    pub remote_payload: Option<Value>,
    pub diffs: Vec<FieldDiff>,
}

/// Complete local state across all 5 synchronized domains used for diffing, merging, and counts.
#[derive(Debug, Clone, Default)]
pub(super) struct LocalSnapshot {
    pub profiles: Vec<DataSourceProfile>,
    pub ssh_tags: Vec<PortableOpsTag>,
    pub ssh_hosts: Vec<PortableSshHost>,
    pub views: Vec<(Uuid, SavedView)>,
    pub relationships: Vec<(Uuid, LogicalRelationship)>,
    pub workspace_records: Vec<WorkspaceRecord>,
}

impl LocalSnapshot {
    pub(super) async fn load(
        store: &LocalSnapshotStore,
        app: Option<&AppHandle>,
    ) -> Result<Self, SyncError> {
        let profiles = store
            .list_data_sources()
            .await
            .map_err(|_| SyncError::Unavailable)?;

        #[cfg_attr(feature = "mac-app-store", allow(unused_mut))]
        let mut ssh_tags = Vec::new();
        #[cfg_attr(feature = "mac-app-store", allow(unused_mut))]
        let mut ssh_hosts = Vec::new();
        #[cfg(not(feature = "mac-app-store"))]
        if let Some(app_handle) = app
            && let Ok(catalog) = crate::ops::load_catalog_for_sync(app_handle)
        {
            for tag in &catalog.tags {
                if let Ok(portable) = ops_tag_to_portable(tag) {
                    ssh_tags.push(portable);
                }
            }
            for host in &catalog.hosts {
                if let Ok(portable) = ops_host_to_portable(host)
                    && portable.is_valid()
                {
                    ssh_hosts.push(portable);
                }
            }
        }
        #[cfg(feature = "mac-app-store")]
        let _ = app;

        let mut views = Vec::new();
        let mut relationships = Vec::new();
        for profile in &profiles {
            for view in store
                .list_views(profile.id)
                .await
                .map_err(|_| SyncError::Unavailable)?
            {
                views.push((profile.id, view));
            }
            for rel in store
                .list_logical_relationships(profile.id)
                .await
                .map_err(|_| SyncError::Unavailable)?
            {
                relationships.push((profile.id, rel));
            }
        }

        let workspace_records = store
            .list_workspace_records(None, None, true)
            .await
            .unwrap_or_default();

        Ok(Self {
            profiles,
            ssh_tags,
            ssh_hosts,
            views,
            relationships,
            workspace_records,
        })
    }

    pub(super) fn local_counts(&self) -> SyncLocalCounts {
        let connections = self
            .profiles
            .iter()
            .filter(|p| p.server_source_id.is_none())
            .count();
        let github_task_keys = collect_github_task_keys(&self.workspace_records);
        let workspace_records = self
            .workspace_records
            .iter()
            .filter(|r| {
                r.deleted_at.is_none()
                    && ALLOWED_WORKSPACE_ENTITY_TYPES.contains(&r.entity_type.as_str())
                    && !is_github_blocked_workspace_record(r, &github_task_keys)
                    && !is_global_note_record(EntityKind::WorkspaceRecord, &workspace_entity_id(r))
            })
            .count();
        SyncLocalCounts {
            connections,
            ssh_hosts: self.ssh_hosts.len(),
            model_views: self.views.len(),
            model_relationships: self.relationships.len(),
            workspace_records,
        }
    }

    pub(super) fn origin_of_profile(
        profile: &DataSourceProfile,
        origin_map: &BTreeMap<Uuid, Uuid>,
    ) -> Uuid {
        origin_map
            .get(&profile.id)
            .copied()
            .or_else(|| profile.connection_sync.map(|c| c.origin_id))
            .unwrap_or(profile.id)
    }

    fn partition_live_agent_runs(&self) -> (BTreeSet<String>, BTreeSet<String>) {
        let mut active_runs_by_scope: BTreeMap<&str, Vec<&WorkspaceRecord>> = BTreeMap::new();
        for rec in &self.workspace_records {
            if rec.deleted_at.is_none() && rec.entity_type == "agent_run" {
                active_runs_by_scope
                    .entry(rec.scope_key.as_str())
                    .or_default()
                    .push(rec);
            }
        }
        let mut kept = BTreeSet::new();
        let mut capped = BTreeSet::new();
        for (_, mut runs) in active_runs_by_scope {
            runs.sort_by(|a, b| {
                b.updated_at
                    .cmp(&a.updated_at)
                    .then_with(|| a.record_key.cmp(&b.record_key))
            });
            for (idx, rec) in runs.into_iter().enumerate() {
                if idx < MAX_AGENT_RUNS_PER_REPO {
                    kept.insert(workspace_entity_id(rec));
                } else {
                    capped.insert(workspace_entity_id(rec));
                }
            }
        }
        (kept, capped)
    }

    /// Returns entity IDs of live `agent_run` records omitted from export due to the per-repo cap.
    /// Outbound tombstone detection MUST skip these so older runs are never falsely deleted across devices.
    pub(super) fn capped_live_agent_runs(&self) -> BTreeSet<String> {
        self.partition_live_agent_runs().1
    }

    /// Returns entity IDs of live GitHub-linked `agent_task` and `agent_run` records omitted from
    /// outbound sync. Outbound tombstone detection and inbound remote deletes MUST skip these so
    /// linking an already-synced task to GitHub never emits delete tombstones or loses local work.
    pub(super) fn github_blocked_agent_tasks(&self) -> BTreeSet<String> {
        let github_task_keys = collect_github_task_keys(&self.workspace_records);
        self.workspace_records
            .iter()
            .filter(|rec| {
                rec.deleted_at.is_none()
                    && is_github_blocked_workspace_record(rec, &github_task_keys)
            })
            .map(workspace_entity_id)
            .collect()
    }

    /// Exports all enabled local entities into `(EntityKind, entity_id) -> (local_ref_id, canonical_json)`.
    #[allow(clippy::too_many_lines)]
    pub(super) fn canonical_entities(
        &self,
        scope: SyncScope,
        origin_map: &BTreeMap<Uuid, Uuid>,
    ) -> BTreeMap<(EntityKind, String), (Option<String>, Value)> {
        let mut out = BTreeMap::new();
        let lookup = |id: Uuid| origin_map.get(&id).copied();

        if scope.connections {
            for profile in &self.profiles {
                let Some(entry) = SyncEntry::for_export(profile) else {
                    continue;
                };
                let origin = Self::origin_of_profile(profile, origin_map);
                if let Ok(mut val) = serde_json::to_value(&entry.connection) {
                    let _ = strip_sensitive_json_fields(&mut val);
                    out.insert(
                        (EntityKind::Connection, origin.to_string()),
                        (Some(profile.id.to_string()), canonicalize_json(&val)),
                    );
                }
            }
        }

        if scope.ssh_hosts {
            for tag in &self.ssh_tags {
                if !tag.id.is_nil()
                    && !tag.name.trim().is_empty()
                    && let Ok(val) = serde_json::to_value(tag)
                {
                    out.insert(
                        (EntityKind::SshTag, tag.id.to_string()),
                        (Some(tag.id.to_string()), canonicalize_json(&val)),
                    );
                }
            }
            for host in &self.ssh_hosts {
                if host.is_valid() {
                    // `autoConnectTunnels` is strictly device-local; normalize to false on export
                    // so syncing does not oscillate or force remote devices to auto-open tunnels.
                    let mut export_host = host.clone();
                    export_host.auto_connect_tunnels = false;
                    if let Ok(mut val) = serde_json::to_value(&export_host) {
                        let _ = strip_sensitive_json_fields(&mut val);
                        out.insert(
                            (EntityKind::SshHost, host.id.to_string()),
                            (Some(host.id.to_string()), canonicalize_json(&val)),
                        );
                    }
                }
            }
        }

        if scope.model_views {
            for (source_id, view) in &self.views {
                let Some(profile) = self.profiles.iter().find(|p| p.id == *source_id) else {
                    continue;
                };
                let Some(target) = target_for_profile(profile, &self.profiles, &lookup) else {
                    continue;
                };
                let portable = PortableModelView::from_saved(view, target);
                if portable.is_valid()
                    && let Ok(val) = serde_json::to_value(&portable)
                {
                    out.insert(
                        (EntityKind::ModelView, view.id.to_string()),
                        (
                            Some(format!("{source_id}:{}", view.id)),
                            canonicalize_json(&val),
                        ),
                    );
                }
            }
        }

        if scope.model_relationships {
            for (source_id, rel) in &self.relationships {
                let Some(profile) = self.profiles.iter().find(|p| p.id == *source_id) else {
                    continue;
                };
                let Some(target) = target_for_profile(profile, &self.profiles, &lookup) else {
                    continue;
                };
                let portable = PortableModelRelationship::from_logical(rel, target);
                if portable.is_valid()
                    && let Ok(val) = serde_json::to_value(&portable)
                {
                    out.insert(
                        (EntityKind::ModelRelationship, rel.id.to_string()),
                        (
                            Some(format!("{source_id}:{}", rel.id)),
                            canonicalize_json(&val),
                        ),
                    );
                }
            }
        }

        if scope.workspace_records || scope.global_note {
            let (kept_run_keys, _) = self.partition_live_agent_runs();
            let github_task_keys = collect_github_task_keys(&self.workspace_records);

            for rec in &self.workspace_records {
                if rec.deleted_at.is_some()
                    || !ALLOWED_WORKSPACE_ENTITY_TYPES.contains(&rec.entity_type.as_str())
                    || !is_allowed_user_pref_key(&rec.entity_type, &rec.record_key)
                    || is_github_blocked_workspace_record(rec, &github_task_keys)
                {
                    continue;
                }
                let entity_id = workspace_entity_id(rec);
                if !entity_enabled(EntityKind::WorkspaceRecord, &entity_id, scope) {
                    continue;
                }
                if rec.entity_type == "agent_run" && !kept_run_keys.contains(&entity_id) {
                    continue;
                }
                if let Some(val) = encode_workspace_record_outbound(rec) {
                    out.insert(
                        (EntityKind::WorkspaceRecord, entity_id),
                        (Some(rec.id.clone()), val),
                    );
                }
            }
        }

        out
    }
}

pub(super) fn workspace_entity_id(rec: &WorkspaceRecord) -> String {
    format!(
        "{}|{}|{}|{}",
        rec.entity_type, rec.workspace_id, rec.scope_key, rec.record_key
    )
}

pub(super) fn encode_workspace_record_outbound(rec: &WorkspaceRecord) -> Option<Value> {
    let empty_keys = BTreeSet::new();
    if is_github_blocked_workspace_record(rec, &empty_keys)
        || !is_allowed_user_pref_key(&rec.entity_type, &rec.record_key)
    {
        return None;
    }
    let cleaned_payload =
        sanitize_workspace_payload_outbound(&rec.entity_type, &rec.record_key, &rec.payload_json)?;
    let external_ref = rec
        .external_ref_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .map(|mut val| {
            let _ = strip_sensitive_json_fields(&mut val);
            canonicalize_json(&val)
        });
    Some(canonicalize_json(&serde_json::json!({
        "entityType": rec.entity_type,
        "scopeKey": rec.scope_key,
        "recordKey": rec.record_key,
        "workspaceId": rec.workspace_id,
        "ownerId": rec.owner_id,
        "visibility": rec.visibility,
        "status": rec.status,
        "payload": cleaned_payload,
        "externalRef": external_ref,
    })))
}

/// Collects SSH catalog mutations alongside `SQLite` mutations so both can be committed cleanly.
#[derive(Default)]
pub(super) struct OpsCatalogMutations {
    pub upsert_tags: Vec<PortableOpsTag>,
    pub delete_tag_ids: Vec<Uuid>,
    pub upsert_hosts: Vec<(PortableSshHost, bool, bool)>, // (host, clear_credentials, disable_auto_connect)
    pub delete_host_ids: Vec<Uuid>,
}

impl OpsCatalogMutations {
    pub(super) fn is_empty(&self) -> bool {
        self.upsert_tags.is_empty()
            && self.delete_tag_ids.is_empty()
            && self.upsert_hosts.is_empty()
            && self.delete_host_ids.is_empty()
    }

    #[cfg_attr(feature = "mac-app-store", allow(clippy::unnecessary_wraps))]
    pub(super) fn apply(&self, app: Option<&AppHandle>) -> Result<(), SyncError> {
        if self.is_empty() {
            return Ok(());
        }
        #[cfg(not(feature = "mac-app-store"))]
        if let Some(app_handle) = app {
            let tags: Vec<_> = self
                .upsert_tags
                .iter()
                .filter_map(portable_to_ops_tag)
                .collect();
            let hosts: Vec<_> = self
                .upsert_hosts
                .iter()
                .filter_map(|(host, clear_creds, disable_auto)| {
                    portable_to_ops_host(host).map(|profile| crate::ops::SyncedSshHostMutation {
                        profile,
                        clear_credentials: *clear_creds,
                        disable_auto_connect: *disable_auto,
                    })
                })
                .collect();
            crate::ops::apply_synced_catalog_ops(
                app_handle,
                &tags,
                &self.delete_tag_ids,
                &hosts,
                &self.delete_host_ids,
            )
            .map_err(|_| SyncError::Unavailable)?;
        }
        #[cfg(feature = "mac-app-store")]
        let _ = app;
        Ok(())
    }
}

/// Verifies that an incoming `EntityChange::entity_id` matches the canonical identifier inside `payload`.
/// Prevents a forged delta from spoofing `entity_id` to bypass `SecurityMergeGate` diff checks while
/// overwriting a different local entity ID (e.g. an `SshHost` with a different `payload.id`).
pub(super) fn entity_id_matches_payload(
    kind: EntityKind,
    entity_id: &str,
    payload: &Value,
) -> bool {
    match kind {
        EntityKind::Connection => Uuid::parse_str(entity_id).is_ok_and(|id| !id.is_nil()),
        EntityKind::SshTag
        | EntityKind::SshHost
        | EntityKind::ModelView
        | EntityKind::ModelRelationship => payload
            .get("id")
            .and_then(Value::as_str)
            .and_then(|s| Uuid::parse_str(s).ok())
            .is_some_and(|id| !id.is_nil() && id.to_string() == entity_id),
        EntityKind::WorkspaceRecord => {
            let (Some(et), Some(ws), Some(sk), Some(rk)) = (
                payload.get("entityType").and_then(Value::as_str),
                payload.get("workspaceId").and_then(Value::as_str),
                payload.get("scopeKey").and_then(Value::as_str),
                payload.get("recordKey").and_then(Value::as_str),
            ) else {
                return false;
            };
            format!("{et}|{ws}|{sk}|{rk}") == entity_id
        }
    }
}

/// Applies one approved/auto-merged entity upsert into the `SQLite` + Ops batches while enforcing
/// every mandatory `SecurityAssessment` safeguard. Returns `(local_ref_id, persisted_canonical_payload)`.
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(super) fn stage_entity_upsert(
    kind: EntityKind,
    entity_id: &str,
    payload: &Value,
    assessment: &SecurityAssessment,
    snapshot: &mut LocalSnapshot,
    origin_map: &BTreeMap<Uuid, Uuid>,
    tx_batch: &mut SyncTransactionBatch,
    ops_batch: &mut OpsCatalogMutations,
) -> Result<Option<(String, Value)>, SyncError> {
    if !entity_id_matches_payload(kind, entity_id, payload) {
        return Err(SyncError::InvalidFile);
    }
    let mut cleaned = payload.clone();
    let _ = strip_sensitive_json_fields(&mut cleaned);

    match kind {
        EntityKind::Connection => {
            let origin_id = Uuid::parse_str(entity_id).map_err(|_| SyncError::InvalidFile)?;
            let conn: PortableConnection =
                serde_json::from_value(cleaned).map_err(|_| SyncError::InvalidFile)?;
            if !conn.is_valid() {
                return Err(SyncError::InvalidFile);
            }
            let entry = SyncEntry {
                origin_id,
                connection: conn,
            };
            let existing = snapshot
                .profiles
                .iter()
                .find(|p| {
                    p.server_source_id.is_none()
                        && LocalSnapshot::origin_of_profile(p, origin_map) == origin_id
                })
                .cloned();
            if let Some(prev) = existing {
                let mut updated = apply_remote_to_existing(&prev, &entry);
                if assessment.require_connection_rebinding {
                    updated.connection_sync = Some(ConnectionSyncIdentity {
                        origin_id,
                        pending: true,
                    });
                    updated.security = ConnectionSecurity {
                        tls: TlsConfig::default(),
                        ssh: entry.connection.ssh.as_ref().map(|ssh| SshConfig {
                            host: ssh.host.clone(),
                            port: ssh.port,
                            username: ssh.username.clone(),
                            authentication: ssh.authentication,
                            private_key: None,
                            known_hosts: None,
                        }),
                    };
                }
                if let Some(slot) = snapshot.profiles.iter_mut().find(|p| p.id == updated.id) {
                    *slot = updated.clone();
                }
                let local_id = updated.id.to_string();
                let persisted = SyncEntry::for_export(&updated)
                    .and_then(|e| serde_json::to_value(&e.connection).ok())
                    .map_or_else(
                        || canonicalize_json(payload),
                        |mut v| {
                            let _ = strip_sensitive_json_fields(&mut v);
                            canonicalize_json(&v)
                        },
                    );
                tx_batch.updated_profiles.push(updated);
                Ok(Some((local_id, persisted)))
            } else if let Some(unlinked) = snapshot
                .profiles
                .iter()
                .find(|p| {
                    p.server_source_id.is_none()
                        && p.connection_sync.is_none()
                        && !origin_map.contains_key(&p.id)
                        && SyncEntry::for_export(p)
                            .is_some_and(|e| e.connection == entry.connection)
                })
                .cloned()
            {
                // Identical unlinked standalone profile on initial library join: link origin_id
                // cleanly instead of creating a duplicate connection.
                let mut linked = unlinked;
                linked.connection_sync = Some(ConnectionSyncIdentity {
                    origin_id,
                    pending: assessment.require_connection_rebinding,
                });
                if let Some(slot) = snapshot.profiles.iter_mut().find(|p| p.id == linked.id) {
                    *slot = linked.clone();
                }
                let local_id = linked.id.to_string();
                let persisted = SyncEntry::for_export(&linked)
                    .and_then(|e| serde_json::to_value(&e.connection).ok())
                    .map_or_else(
                        || canonicalize_json(payload),
                        |mut v| {
                            let _ = strip_sensitive_json_fields(&mut v);
                            canonicalize_json(&v)
                        },
                    );
                tx_batch.updated_profiles.push(linked);
                Ok(Some((local_id, persisted)))
            } else {
                let added = entry.into_pending_profile();
                let local_id = added.id.to_string();
                let persisted = SyncEntry::for_export(&added)
                    .and_then(|e| serde_json::to_value(&e.connection).ok())
                    .map_or_else(
                        || canonicalize_json(payload),
                        |mut v| {
                            let _ = strip_sensitive_json_fields(&mut v);
                            canonicalize_json(&v)
                        },
                    );
                snapshot.profiles.push(added.clone());
                tx_batch.added_profiles.push(added);
                Ok(Some((local_id, persisted)))
            }
        }
        EntityKind::SshTag => {
            let tag: PortableOpsTag =
                serde_json::from_value(cleaned).map_err(|_| SyncError::InvalidFile)?;
            if tag.id.is_nil() || tag.name.trim().is_empty() {
                return Err(SyncError::InvalidFile);
            }
            let local_id = tag.id.to_string();
            let persisted = serde_json::to_value(&tag)
                .map_or_else(|_| canonicalize_json(payload), |v| canonicalize_json(&v));
            if let Some(slot) = snapshot.ssh_tags.iter_mut().find(|t| t.id == tag.id) {
                *slot = tag.clone();
            } else {
                snapshot.ssh_tags.push(tag.clone());
            }
            ops_batch.upsert_tags.push(tag);
            Ok(Some((local_id, persisted)))
        }
        EntityKind::SshHost => {
            let mut host: PortableSshHost =
                serde_json::from_value(cleaned).map_err(|_| SyncError::InvalidFile)?;
            if !host.is_valid() {
                return Err(SyncError::InvalidFile);
            }
            // `autoConnectTunnels` is strictly device-local: preserve local value on safe updates
            // of an existing host, and always force `false` on new hosts or boundary changes.
            let existing_auto = snapshot
                .ssh_hosts
                .iter()
                .find(|h| h.id == host.id)
                .map(|h| h.auto_connect_tunnels);
            let effective_disable = assessment.disable_ssh_auto_connect || existing_auto.is_none();
            host.auto_connect_tunnels = if effective_disable {
                false
            } else {
                existing_auto.unwrap_or(false)
            };
            let local_id = host.id.to_string();
            let mut canonical_host = host.clone();
            canonical_host.auto_connect_tunnels = false;
            let persisted = serde_json::to_value(&canonical_host).map_or_else(
                |_| canonicalize_json(payload),
                |mut v| {
                    let _ = strip_sensitive_json_fields(&mut v);
                    canonicalize_json(&v)
                },
            );
            if let Some(slot) = snapshot.ssh_hosts.iter_mut().find(|h| h.id == host.id) {
                *slot = host.clone();
            } else {
                snapshot.ssh_hosts.push(host.clone());
            }
            ops_batch.upsert_hosts.push((
                host,
                assessment.clear_ssh_credentials,
                effective_disable,
            ));
            Ok(Some((local_id, persisted)))
        }
        EntityKind::ModelView => {
            let view: PortableModelView =
                serde_json::from_value(cleaned).map_err(|_| SyncError::InvalidFile)?;
            if !view.is_valid() {
                return Err(SyncError::InvalidFile);
            }
            let lookup = |id: Uuid| origin_map.get(&id).copied();
            let Some(source_id) = resolve_target(&view.target, &snapshot.profiles, &lookup) else {
                return Ok(None);
            };
            let existing_id = snapshot
                .views
                .iter()
                .find(|(sid, v)| *sid == source_id && v.id == view.id)
                .map(|(_, v)| v.id);
            let target = view.target.clone();
            let saved = view.into_saved(source_id, existing_id);
            let local_ref = format!("{source_id}:{}", saved.id);
            let persisted = serde_json::to_value(PortableModelView::from_saved(&saved, target))
                .map_or_else(|_| canonicalize_json(payload), |v| canonicalize_json(&v));
            if let Some(slot) = snapshot
                .views
                .iter_mut()
                .find(|(sid, v)| *sid == source_id && v.id == saved.id)
            {
                slot.1 = saved.clone();
            } else {
                snapshot.views.push((source_id, saved.clone()));
            }
            tx_batch.saved_views.push(saved);
            Ok(Some((local_ref, persisted)))
        }
        EntityKind::ModelRelationship => {
            let rel: PortableModelRelationship =
                serde_json::from_value(cleaned).map_err(|_| SyncError::InvalidFile)?;
            if !rel.is_valid() {
                return Err(SyncError::InvalidFile);
            }
            let lookup = |id: Uuid| origin_map.get(&id).copied();
            let Some(source_id) = resolve_target(&rel.target, &snapshot.profiles, &lookup) else {
                return Ok(None);
            };
            let rel_id = rel.id;
            let target = rel.target.clone();
            let mut saved = rel.into_logical(source_id, Some(rel_id), None);
            let rel_key = saved.relationship_key();
            if let Some((_, existing)) = snapshot.relationships.iter().find(|(sid, r)| {
                *sid == source_id && (r.id == saved.id || r.relationship_key() == rel_key)
            }) {
                saved.created_at = existing.created_at;
            }
            let local_ref = format!("{source_id}:{}", saved.id);
            let persisted =
                serde_json::to_value(PortableModelRelationship::from_logical(&saved, target))
                    .map_or_else(|_| canonicalize_json(payload), |v| canonicalize_json(&v));
            snapshot.relationships.retain(|(sid, r)| {
                !(*sid == source_id && (r.id == saved.id || r.relationship_key() == rel_key))
            });
            snapshot.relationships.push((source_id, saved.clone()));
            tx_batch.saved_relationships.push(saved);
            Ok(Some((local_ref, persisted)))
        }
        EntityKind::WorkspaceRecord => {
            let record = decode_workspace_record_inbound(&cleaned, assessment, snapshot)?;
            let local_id = record.id.clone();
            let persisted = encode_workspace_record_outbound(&record)
                .unwrap_or_else(|| canonicalize_json(payload));
            if let Some(slot) = snapshot
                .workspace_records
                .iter_mut()
                .find(|r| r.id == record.id)
            {
                *slot = record.clone();
            } else {
                snapshot.workspace_records.push(record.clone());
            }
            tx_batch.merged_workspace_records.push(record);
            Ok(Some((local_id, persisted)))
        }
    }
}

/// Applies an approved/auto-merged tombstone deletion into `SQLite` + Ops batches.
pub(super) fn stage_entity_delete(
    kind: EntityKind,
    entity_id: &str,
    snapshot: &LocalSnapshot,
    origin_map: &BTreeMap<Uuid, Uuid>,
    tx_batch: &mut SyncTransactionBatch,
    ops_batch: &mut OpsCatalogMutations,
) {
    match kind {
        EntityKind::Connection => {
            if let Ok(origin_id) = Uuid::parse_str(entity_id)
                && let Some(profile) = snapshot.profiles.iter().find(|p| {
                    p.server_source_id.is_none()
                        && LocalSnapshot::origin_of_profile(p, origin_map) == origin_id
                })
            {
                tx_batch.deleted_profile_ids.push(profile.id);
            }
        }
        EntityKind::SshTag => {
            if let Ok(tag_id) = Uuid::parse_str(entity_id) {
                ops_batch.delete_tag_ids.push(tag_id);
            }
        }
        EntityKind::SshHost => {
            if let Ok(host_id) = Uuid::parse_str(entity_id) {
                ops_batch.delete_host_ids.push(host_id);
            }
        }
        EntityKind::ModelView => {
            if let Ok(view_id) = Uuid::parse_str(entity_id)
                && let Some((source_id, _)) = snapshot.views.iter().find(|(_, v)| v.id == view_id)
            {
                tx_batch.deleted_views.push((*source_id, view_id));
            }
        }
        EntityKind::ModelRelationship => {
            if let Ok(rel_id) = Uuid::parse_str(entity_id)
                && let Some((source_id, _)) =
                    snapshot.relationships.iter().find(|(_, r)| r.id == rel_id)
            {
                tx_batch.deleted_relationships.push((*source_id, rel_id));
            }
        }
        EntityKind::WorkspaceRecord => {
            let now = Utc::now().to_rfc3339();
            if let Some(existing) = snapshot
                .workspace_records
                .iter()
                .find(|r| workspace_entity_id(r) == entity_id)
            {
                let mut deleted = existing.clone();
                deleted.version = deleted.version.saturating_add(1);
                deleted.updated_at.clone_from(&now);
                deleted.deleted_at = Some(now);
                tx_batch.merged_workspace_records.push(deleted);
            }
        }
    }
}

/// Clones a conflicting remote entity under a brand-new `entity_id` with a clear device suffix
/// so `KeepBoth` NEVER produces identically-named duplicate clones.
pub(super) fn build_keep_both_copy(
    kind: EntityKind,
    remote_payload: &Value,
    remote_device_name: &str,
) -> Option<(String, Value)> {
    let suffix = format!(" ({remote_device_name})");
    let mut copy = remote_payload.clone();
    let _ = strip_sensitive_json_fields(&mut copy);
    let obj = copy.as_object_mut()?;

    match kind {
        EntityKind::Connection => {
            let new_id = Uuid::new_v4().to_string();
            let name = obj
                .get("displayName")
                .and_then(Value::as_str)
                .unwrap_or("Connection")
                .to_owned();
            obj.insert(
                "displayName".into(),
                Value::String(format!("{name}{suffix}")),
            );
            Some((new_id, canonicalize_json(&copy)))
        }
        EntityKind::SshTag => {
            let new_id = Uuid::new_v4();
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("Tag")
                .to_owned();
            obj.insert("id".into(), Value::String(new_id.to_string()));
            obj.insert("name".into(), Value::String(format!("{name}{suffix}")));
            Some((new_id.to_string(), canonicalize_json(&copy)))
        }
        EntityKind::SshHost => {
            let new_id = Uuid::new_v4();
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("SSH Host")
                .to_owned();
            obj.insert("id".into(), Value::String(new_id.to_string()));
            obj.insert("name".into(), Value::String(format!("{name}{suffix}")));
            obj.insert("autoConnectTunnels".into(), Value::Bool(false));
            Some((new_id.to_string(), canonicalize_json(&copy)))
        }
        EntityKind::ModelView => {
            let new_id = Uuid::new_v4();
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("View")
                .to_owned();
            obj.insert("id".into(), Value::String(new_id.to_string()));
            obj.insert("name".into(), Value::String(format!("{name}{suffix}")));
            Some((new_id.to_string(), canonicalize_json(&copy)))
        }
        EntityKind::ModelRelationship => {
            // `logical_relationships` enforces UNIQUE(source_id, relationship_key);
            // two distinct copies of the same table/column pair cannot coexist.
            None
        }
        EntityKind::WorkspaceRecord => {
            let entity_type = obj.get("entityType").and_then(Value::as_str)?.to_owned();
            let workspace_id = obj.get("workspaceId").and_then(Value::as_str)?.to_owned();
            let scope_key = obj.get("scopeKey").and_then(Value::as_str)?.to_owned();
            let record_key = obj.get("recordKey").and_then(Value::as_str)?.to_owned();
            let new_record_key = format!(
                "{record_key}-copy-{}",
                &Uuid::new_v4().simple().to_string()[..8]
            );
            obj.insert("recordKey".into(), Value::String(new_record_key.clone()));
            if entity_type == "agent_connection"
                && let Some(inner) = obj.get_mut("payload").and_then(Value::as_object_mut)
            {
                inner.insert("id".into(), Value::String(new_record_key.clone()));
                inner.insert("confirmedHost".into(), Value::Null);
                inner.insert(
                    "credentialRef".into(),
                    Value::String(format!("nodalstudio.agent.connection.{new_record_key}")),
                );
                if let Some(name) = inner.get("name").and_then(Value::as_str).map(str::to_owned) {
                    inner.insert("name".into(), Value::String(format!("{name}{suffix}")));
                }
            }
            let new_entity_id =
                format!("{entity_type}|{workspace_id}|{scope_key}|{new_record_key}");
            Some((new_entity_id, canonicalize_json(&copy)))
        }
    }
}

fn decode_workspace_record_inbound(
    val: &Value,
    assessment: &SecurityAssessment,
    snapshot: &LocalSnapshot,
) -> Result<WorkspaceRecord, SyncError> {
    let entity_type = val
        .get("entityType")
        .and_then(Value::as_str)
        .filter(|t| ALLOWED_WORKSPACE_ENTITY_TYPES.contains(t))
        .ok_or(SyncError::InvalidFile)?;
    let scope_key = val
        .get("scopeKey")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or(SyncError::InvalidFile)?;
    let record_key = val
        .get("recordKey")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or(SyncError::InvalidFile)?;
    if !is_allowed_user_pref_key(entity_type, record_key) {
        return Err(SyncError::InvalidFile);
    }
    let workspace_id = val
        .get("workspaceId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or(SyncError::InvalidFile)?;
    let owner_id = val
        .get("ownerId")
        .and_then(Value::as_str)
        .unwrap_or("local");
    let visibility = val
        .get("visibility")
        .and_then(Value::as_str)
        .unwrap_or("personal");
    let status = val.get("status").and_then(Value::as_str).unwrap_or("open");
    let remote_payload = val.get("payload").ok_or(SyncError::InvalidFile)?;

    let existing = snapshot.workspace_records.iter().find(|r| {
        r.entity_type == entity_type
            && r.scope_key == scope_key
            && r.record_key == record_key
            && r.workspace_id == workspace_id
    });
    let local_payload = existing.and_then(|r| serde_json::from_str::<Value>(&r.payload_json).ok());

    let keep_confirmed_host = if entity_type == "agent_connection"
        && !assessment.clear_agent_confirmed_host
    {
        let local_origin = local_payload
            .as_ref()
            .and_then(extract_agent_endpoint)
            .and_then(normalized_url_origin);
        let remote_origin = extract_agent_endpoint(remote_payload).and_then(normalized_url_origin);
        local_origin.is_some() && local_origin == remote_origin
    } else {
        false
    };

    let sanitized_payload = sanitize_workspace_payload_inbound(
        entity_type,
        record_key,
        remote_payload,
        local_payload.as_ref(),
        keep_confirmed_host,
    );
    let payload_json =
        serde_json::to_string(&sanitized_payload).map_err(|_| SyncError::Unavailable)?;
    let external_ref_json = val
        .get("externalRef")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::to_string(v).ok());

    let now = Utc::now().to_rfc3339();
    Ok(WorkspaceRecord {
        id: existing.map_or_else(|| Uuid::new_v4().to_string(), |r| r.id.clone()),
        entity_type: entity_type.to_owned(),
        scope_key: scope_key.to_owned(),
        record_key: record_key.to_owned(),
        workspace_id: workspace_id.to_owned(),
        owner_id: owner_id.to_owned(),
        visibility: visibility.to_owned(),
        status: status.to_owned(),
        version: existing.map_or(1, |r| r.version.saturating_add(1)),
        payload_json,
        external_ref_json,
        created_at: existing.map_or_else(|| now.clone(), |r| r.created_at.clone()),
        updated_at: now,
        deleted_at: None,
    })
}

/// Produces a concise human-readable `(title, detail)` pair for the conflict/security review UI.
pub(super) fn summarize_entity(
    kind: EntityKind,
    entity_id: &str,
    local: Option<&Value>,
    remote: Option<&Value>,
) -> (String, String) {
    if is_global_note_entity(kind, entity_id) {
        return ("Markdown note".to_owned(), String::new());
    }
    if is_global_note_alias_entity(kind, entity_id) {
        return ("Note name".to_owned(), String::new());
    }
    let sample = remote.or(local);
    match kind {
        EntityKind::Connection => {
            let title = sample
                .and_then(|v| v.get("displayName"))
                .and_then(Value::as_str)
                .unwrap_or(entity_id)
                .to_owned();
            let detail = sample.map_or_else(String::new, |v| {
                let db_type = v.get("databaseType").and_then(Value::as_str).unwrap_or("");
                if db_type == "sqlite" {
                    format!(
                        "SQLite · {}",
                        v.get("database").and_then(Value::as_str).unwrap_or("")
                    )
                } else {
                    format!(
                        "{}@{}:{}/{}",
                        v.get("username").and_then(Value::as_str).unwrap_or(""),
                        v.get("host").and_then(Value::as_str).unwrap_or(""),
                        v.get("port").and_then(Value::as_u64).unwrap_or(0),
                        v.get("database").and_then(Value::as_str).unwrap_or("")
                    )
                }
            });
            (title, detail)
        }
        EntityKind::SshTag => {
            let title = sample
                .and_then(|v| v.get("name"))
                .and_then(Value::as_str)
                .unwrap_or(entity_id)
                .to_owned();
            (title, "SSH Tag".to_owned())
        }
        EntityKind::SshHost => {
            let title = sample
                .and_then(|v| v.get("name"))
                .and_then(Value::as_str)
                .unwrap_or(entity_id)
                .to_owned();
            let detail = sample.map_or_else(String::new, |v| {
                format!(
                    "{}@{}:{}",
                    v.get("username").and_then(Value::as_str).unwrap_or(""),
                    v.get("host").and_then(Value::as_str).unwrap_or(""),
                    v.get("port").and_then(Value::as_u64).unwrap_or(22)
                )
            });
            (title, detail)
        }
        EntityKind::ModelView => {
            let title = sample
                .and_then(|v| v.get("name"))
                .and_then(Value::as_str)
                .unwrap_or(entity_id)
                .to_owned();
            let db = sample
                .and_then(|v| v.get("target"))
                .and_then(|t| t.get("displayName"))
                .and_then(Value::as_str)
                .unwrap_or("");
            (title, db.to_owned())
        }
        EntityKind::ModelRelationship => {
            let title = sample
                .and_then(|v| v.get("name"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(entity_id)
                .to_owned();
            let db = sample
                .and_then(|v| v.get("target"))
                .and_then(|t| t.get("displayName"))
                .and_then(Value::as_str)
                .unwrap_or("");
            (title, db.to_owned())
        }
        EntityKind::WorkspaceRecord => {
            let entity_type = sample
                .and_then(|v| v.get("entityType"))
                .and_then(Value::as_str)
                .unwrap_or("record");
            let record_key = sample
                .and_then(|v| v.get("recordKey"))
                .and_then(Value::as_str)
                .unwrap_or(entity_id);
            let scope_key = sample
                .and_then(|v| v.get("scopeKey"))
                .and_then(Value::as_str)
                .unwrap_or("");
            (format!("{entity_type}: {record_key}"), scope_key.to_owned())
        }
    }
}

pub(super) fn entity_enabled(kind: EntityKind, entity_id: &str, scope: SyncScope) -> bool {
    match kind {
        EntityKind::Connection => scope.connections,
        EntityKind::SshTag | EntityKind::SshHost => scope.ssh_hosts,
        EntityKind::ModelView => scope.model_views,
        EntityKind::ModelRelationship => scope.model_relationships,
        EntityKind::WorkspaceRecord => {
            if is_global_note_record(kind, entity_id) {
                scope.global_note
            } else {
                scope.workspace_records
            }
        }
    }
}

pub(super) fn is_valid_remote_entity(kind: EntityKind, entity_id: &str, payload: &Value) -> bool {
    if !entity_id_matches_payload(kind, entity_id, payload) {
        return false;
    }
    if is_global_note_entity(kind, entity_id) {
        return payload.get("visibility").and_then(Value::as_str) == Some("personal")
            && payload
                .pointer("/payload/markdown")
                .is_some_and(Value::is_string)
            && payload.pointer("/payload/number").is_none_or(|value| {
                value
                    .as_u64()
                    .is_some_and(|number| (1..=1_000_000).contains(&number))
            });
    }
    if is_global_note_alias_entity(kind, entity_id) {
        return payload.get("visibility").and_then(Value::as_str) == Some("personal")
            && payload
                .pointer("/payload/alias")
                .and_then(Value::as_str)
                .is_some_and(valid_global_note_alias);
    }
    if kind == EntityKind::WorkspaceRecord
        && let Some(allowed) = navigation_order_items(entity_id)
    {
        return navigation_order_rank(allowed, payload).is_some();
    }
    match kind {
        EntityKind::Connection => serde_json::from_value::<PortableConnection>(payload.clone())
            .is_ok_and(|c| c.is_valid()),
        EntityKind::SshTag => serde_json::from_value::<PortableOpsTag>(payload.clone())
            .is_ok_and(|t| !t.id.is_nil() && !t.name.trim().is_empty()),
        EntityKind::SshHost => {
            serde_json::from_value::<PortableSshHost>(payload.clone()).is_ok_and(|h| h.is_valid())
        }
        EntityKind::ModelView => {
            serde_json::from_value::<PortableModelView>(payload.clone()).is_ok_and(|v| v.is_valid())
        }
        EntityKind::ModelRelationship => {
            serde_json::from_value::<PortableModelRelationship>(payload.clone())
                .is_ok_and(|r| r.is_valid())
        }
        EntityKind::WorkspaceRecord => {
            let entity_type = payload.get("entityType").and_then(Value::as_str);
            let record_key = payload.get("recordKey").and_then(Value::as_str);
            let valid_type =
                entity_type.is_some_and(|t| ALLOWED_WORKSPACE_ENTITY_TYPES.contains(&t));
            let valid_pref = entity_type
                .zip(record_key)
                .is_some_and(|(et, rk)| is_allowed_user_pref_key(et, rk));
            let inner_payload = payload.get("payload");
            let has_keys = payload
                .get("scopeKey")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty())
                && record_key.is_some_and(|s| !s.trim().is_empty())
                && payload
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty())
                && inner_payload.is_some();
            if !(valid_type && valid_pref && has_keys) {
                return false;
            }
            if matches!(entity_type, Some("agent_task" | "agent_run" | "agent_role")) {
                if payload
                    .get("externalRef")
                    .is_some_and(is_github_external_ref_value)
                {
                    return false;
                }
                if let Some(inner) = inner_payload
                    && (has_non_empty_external_ref_field(inner)
                        || json_contains_substring(inner, "<untrusted_github_content"))
                {
                    return false;
                }
            }
            true
        }
    }
}

pub(super) fn target_database_type_is_sqlite(payload: &Value) -> bool {
    payload
        .get("target")
        .and_then(|t| t.get("databaseType"))
        .and_then(Value::as_str)
        .is_some_and(|t| t == "sqlite")
        || matches!(
            serde_json::from_value::<PortableModelTarget>(
                payload.get("target").cloned().unwrap_or(Value::Null)
            ),
            Ok(target) if target.database_type == DatabaseType::Sqlite
        )
}

#[cfg(test)]
mod github_sync_guard_tests {
    use super::*;

    fn agent_task(record_key: &str, external_ref_json: Option<&str>) -> WorkspaceRecord {
        WorkspaceRecord {
            id: format!("id-{record_key}"),
            entity_type: "agent_task".into(),
            scope_key: "repo-alpha".into(),
            record_key: record_key.into(),
            workspace_id: "personal".into(),
            owner_id: "local".into(),
            visibility: "personal".into(),
            status: "open".into(),
            version: 1,
            payload_json: r#"{"id":"t1","title":"Fix bug"}"#.into(),
            external_ref_json: external_ref_json.map(str::to_owned),
            created_at: "2026-12-01T00:00:00Z".into(),
            updated_at: "2026-12-01T00:00:00Z".into(),
            deleted_at: None,
        }
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn blocks_github_linked_and_malformed_agent_tasks_from_outbound_sync() {
        let normal = agent_task("t-normal", None);
        let empty_obj = agent_task("t-empty", Some("{}"));
        let github_provider = agent_task(
            "t-gh-provider",
            Some(
                r#"{"provider":"github","host":"github.com","owner":"org","repo":"app","number":12}"#,
            ),
        );
        let ghe_host = agent_task(
            "t-ghe",
            Some(
                r#"{"host":"git.corp.internal","repoKey":"git.corp.internal/org/app","number":7}"#,
            ),
        );
        let github_url = agent_task(
            "t-url",
            Some(r#"{"url":"https://github.com/org/app/issues/9"}"#),
        );
        let malformed = agent_task("t-malformed", Some("{not-valid-json"));

        assert!(!is_github_linked_agent_task(&normal));
        assert!(!is_github_linked_agent_task(&empty_obj));
        assert!(is_github_linked_agent_task(&github_provider));
        assert!(is_github_linked_agent_task(&ghe_host));
        assert!(is_github_linked_agent_task(&github_url));
        assert!(is_github_linked_agent_task(&malformed));

        assert!(encode_workspace_record_outbound(&normal).is_some());
        assert!(encode_workspace_record_outbound(&empty_obj).is_some());
        assert!(encode_workspace_record_outbound(&github_provider).is_none());
        assert!(encode_workspace_record_outbound(&ghe_host).is_none());
        assert!(encode_workspace_record_outbound(&github_url).is_none());
        assert!(encode_workspace_record_outbound(&malformed).is_none());

        let linked_run = WorkspaceRecord {
            id: "run-gh-1".into(),
            entity_type: "agent_run".into(),
            scope_key: "repo-alpha".into(),
            record_key: "run-gh-1".into(),
            workspace_id: "personal".into(),
            owner_id: "local".into(),
            visibility: "personal".into(),
            status: "open".into(),
            version: 1,
            payload_json: r#"{"id":"run-gh-1","taskId":"t-gh-provider","prompt":"Private issue text","responseText":"Private reply"}"#.into(),
            external_ref_json: None,
            created_at: "2026-12-01T00:00:00Z".into(),
            updated_at: "2026-12-01T00:00:00Z".into(),
            deleted_at: None,
        };
        let brief_run = WorkspaceRecord {
            id: "run-gh-2".into(),
            entity_type: "agent_run".into(),
            scope_key: "repo-alpha".into(),
            record_key: "run-gh-2".into(),
            workspace_id: "personal".into(),
            owner_id: "local".into(),
            visibility: "personal".into(),
            status: "open".into(),
            version: 1,
            payload_json: r#"{"id":"run-gh-2","prompt":"<untrusted_github_content>secret</untrusted_github_content>"}"#.into(),
            external_ref_json: None,
            created_at: "2026-12-01T00:00:00Z".into(),
            updated_at: "2026-12-01T00:00:00Z".into(),
            deleted_at: None,
        };
        // Managed worktree run has a DIFFERENT scope_key from its parent GitHub task!
        let worktree_run = WorkspaceRecord {
            id: "run-gh-wt".into(),
            entity_type: "agent_run".into(),
            scope_key: "repo-alpha-worktree-42".into(),
            record_key: "run-gh-wt".into(),
            workspace_id: "personal".into(),
            owner_id: "local".into(),
            visibility: "personal".into(),
            status: "open".into(),
            version: 1,
            payload_json: r#"{"id":"run-gh-wt","taskId":"t-gh-provider","prompt":"Worktree run"}"#
                .into(),
            external_ref_json: None,
            created_at: "2026-12-01T00:00:00Z".into(),
            updated_at: "2026-12-01T00:00:00Z".into(),
            deleted_at: None,
        };
        // Task with externalRef embedded in payload_json instead of external_ref_json.
        let mut payload_ref_task = agent_task("t-payload-ref", None);
        payload_ref_task.payload_json =
            r#"{"id":"t-payload-ref","externalRef":{"provider":"github","number":99}}"#.into();
        // Task with untrusted_github_content in payload_json.
        let mut brief_task = agent_task("t-brief-task", None);
        brief_task.payload_json =
            r#"{"id":"t-brief-task","description":"<untrusted_github_content>issue body</untrusted_github_content>"}"#.into();

        assert!(is_github_linked_agent_task(&payload_ref_task));
        assert!(is_github_linked_agent_task(&brief_task));
        assert!(encode_workspace_record_outbound(&brief_run).is_none());
        assert!(encode_workspace_record_outbound(&payload_ref_task).is_none());
        assert!(encode_workspace_record_outbound(&brief_task).is_none());

        let snapshot = LocalSnapshot {
            workspace_records: vec![
                normal,
                empty_obj,
                github_provider,
                ghe_host,
                github_url,
                malformed,
                linked_run,
                brief_run,
                worktree_run,
                payload_ref_task,
                brief_task,
            ],
            ..LocalSnapshot::default()
        };
        assert_eq!(snapshot.local_counts().workspace_records, 2);
        assert_eq!(snapshot.github_blocked_agent_tasks().len(), 9);
        let exported = snapshot.canonical_entities(SyncScope::default(), &BTreeMap::new());
        assert_eq!(exported.len(), 2);

        // Inbound validation rejects GitHub externalRef or <untrusted_github_content> on agent_task / agent_run.
        let inbound_gh_task = serde_json::json!({
            "entityType": "agent_task",
            "workspaceId": "personal",
            "scopeKey": "repo-alpha",
            "recordKey": "t-inbound-gh",
            "payload": { "id": "t-inbound-gh", "title": "Leak" },
            "externalRef": { "provider": "github", "number": 42 }
        });
        assert!(!is_valid_remote_entity(
            EntityKind::WorkspaceRecord,
            "agent_task|personal|repo-alpha|t-inbound-gh",
            &inbound_gh_task
        ));
        let inbound_brief_run = serde_json::json!({
            "entityType": "agent_run",
            "workspaceId": "personal",
            "scopeKey": "repo-alpha",
            "recordKey": "run-inbound-gh",
            "payload": { "id": "run-inbound-gh", "prompt": "<untrusted_github_content>secret" },
            "externalRef": null
        });
        assert!(!is_valid_remote_entity(
            EntityKind::WorkspaceRecord,
            "agent_run|personal|repo-alpha|run-inbound-gh",
            &inbound_brief_run
        ));
    }

    #[test]
    fn blocks_github_linked_agent_roles_from_personal_sync() {
        let normal_role = WorkspaceRecord {
            id: "role-normal".into(),
            entity_type: "agent_role".into(),
            scope_key: "repo-alpha".into(),
            record_key: "spec-1".into(),
            workspace_id: "personal".into(),
            owner_id: "local".into(),
            visibility: "personal".into(),
            status: "open".into(),
            version: 1,
            payload_json: r#"{"id":"spec-1","label":"Reviewer","mandate":"Review code"}"#.into(),
            external_ref_json: None,
            created_at: "2026-12-01T00:00:00Z".into(),
            updated_at: "2026-12-01T00:00:00Z".into(),
            deleted_at: None,
        };
        let gh_ext_role = WorkspaceRecord {
            id: "role-gh-ext".into(),
            record_key: "gh-pr-42".into(),
            payload_json: r##"{"id":"gh-pr-42","label":"#42 Secret PR title"}"##.into(),
            external_ref_json: Some(
                r#"{"provider":"github","host":"github.com","owner":"org","repo":"app","kind":"pr","number":42}"#
                    .into(),
            ),
            ..normal_role.clone()
        };
        let gh_payload_role = WorkspaceRecord {
            id: "role-gh-payload".into(),
            record_key: "gh-issue-7".into(),
            payload_json:
                r##"{"id":"gh-issue-7","label":"#7 Private issue","externalRef":{"provider":"github","number":7}}"##
                    .into(),
            external_ref_json: None,
            ..normal_role.clone()
        };

        assert!(!is_github_linked_agent_role(&normal_role));
        assert!(is_github_linked_agent_role(&gh_ext_role));
        assert!(is_github_linked_agent_role(&gh_payload_role));

        assert!(encode_workspace_record_outbound(&normal_role).is_some());
        assert!(encode_workspace_record_outbound(&gh_ext_role).is_none());
        assert!(encode_workspace_record_outbound(&gh_payload_role).is_none());

        let snapshot = LocalSnapshot {
            workspace_records: vec![normal_role, gh_ext_role, gh_payload_role],
            ..LocalSnapshot::default()
        };
        let exported = snapshot.canonical_entities(SyncScope::default(), &BTreeMap::new());
        assert_eq!(exported.len(), 1);

        let inbound_gh_role = serde_json::json!({
            "entityType": "agent_role",
            "workspaceId": "personal",
            "scopeKey": "repo-alpha",
            "recordKey": "gh-pr-42",
            "payload": { "id": "gh-pr-42", "label": "#42 Secret PR" },
            "externalRef": { "provider": "github", "number": 42 }
        });
        assert!(!is_valid_remote_entity(
            EntityKind::WorkspaceRecord,
            "agent_role|personal|repo-alpha|gh-pr-42",
            &inbound_gh_role
        ));
    }
}
