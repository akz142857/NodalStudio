//! Core entity-level sync models shared between the merge engine, storage, and transport.
use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::hlc::HlcTimestamp;

/// Supported synchronized entity domains. New domains only need an adapter + variant here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EntityKind {
    Connection,
    SshTag,
    SshHost,
    ModelView,
    ModelRelationship,
    WorkspaceRecord,
}

impl EntityKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Connection => "connection",
            Self::SshTag => "ssh_tag",
            Self::SshHost => "ssh_host",
            Self::ModelView => "model_view",
            Self::ModelRelationship => "model_relationship",
            Self::WorkspaceRecord => "workspace_record",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "connection" => Some(Self::Connection),
            "ssh_tag" | "sshTag" => Some(Self::SshTag),
            "ssh_host" | "sshHost" => Some(Self::SshHost),
            "model_view" | "modelView" => Some(Self::ModelView),
            "model_relationship" | "modelRelationship" => Some(Self::ModelRelationship),
            "workspace_record" | "workspaceRecord" => Some(Self::WorkspaceRecord),
            _ => None,
        }
    }
}

/// Entity mutation payload: either an upserted canonical JSON object/value or a tombstone deletion.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum EntityOp {
    Upsert { payload: Value },
    Delete,
}

impl EntityOp {
    pub const fn is_delete(&self) -> bool {
        matches!(self, Self::Delete)
    }

    pub const fn payload(&self) -> Option<&Value> {
        match self {
            Self::Upsert { payload } => Some(payload),
            Self::Delete => None,
        }
    }
}

/// A single immutable entity revision inside a delta batch or checkpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityChange {
    pub kind: EntityKind,
    pub entity_id: String,
    pub rev_id: Uuid,
    #[serde(default)]
    pub parent_revs: Vec<Uuid>,
    pub hlc: HlcTimestamp,
    pub device_id: Uuid,
    pub device_name: String,
    pub op: EntityOp,
}

/// An encrypted delta batch written to the shared sync folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeltaBatch {
    pub library_id: Uuid,
    pub key_epoch: u32,
    pub batch_id: Uuid,
    pub device_id: Uuid,
    pub device_name: String,
    pub created_hlc: HlcTimestamp,
    #[serde(default)]
    pub changes: Vec<EntityChange>,
}

/// A compacted encrypted checkpoint summarizing all live entities and recent tombstones.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Checkpoint {
    pub library_id: Uuid,
    pub key_epoch: u32,
    pub checkpoint_id: Uuid,
    pub created_hlc: HlcTimestamp,
    pub device_id: Uuid,
    pub device_name: String,
    #[serde(default)]
    pub entities: Vec<EntityChange>,
    #[serde(default)]
    pub absorbed_batches: BTreeSet<Uuid>,
    #[serde(default)]
    pub absorbed_checkpoints: BTreeSet<Uuid>,
}

/// Persisted local 3-way merge baseline for one `(kind, entity_id)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityBaseState {
    pub kind: EntityKind,
    pub entity_id: String,
    pub local_ref_id: Option<String>,
    pub base_rev_id: Option<Uuid>,
    pub base_hlc: Option<HlcTimestamp>,
    pub base_payload: Option<Value>,
    pub base_deleted: bool,
    pub head_rev_id: Option<Uuid>,
    pub head_hlc: Option<HlcTimestamp>,
    pub tombstone_at: Option<String>,
}

/// Field-level difference reported for auto-merge inspection and user review dialogs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldDiff {
    pub field: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<Value>,
}

/// Why an incoming change was intercepted instead of auto-merged silently.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReviewReason {
    Conflict,
    SecurityBoundary,
}

/// Per-item user decision in the conflict / security confirmation dialog.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReviewDecision {
    KeepLocal,
    KeepRemote,
    KeepBoth,
}

/// Result of reconciling a single entity against unseen remote revisions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergeOutcome {
    /// Local state already matches remote; advance cursor silently.
    NoOp {
        absorb_rev: Uuid,
        absorb_hlc: HlcTimestamp,
        merged_parents: Vec<Uuid>,
    },
    /// Keep unpublished local edits or deletions intact without overwriting `base_payload`,
    /// `base_deleted`, or `local_ref_id`.
    ///
    /// - When `advance_head_to` is `Some((rev_id, hlc))` (e.g. peer reverted `O -> Y -> O` while
    ///   local edited or deleted `O`), advance `base_rev_id`/`head_rev_id` and `base_hlc`/`head_hlc`
    ///   so the next outbound push fast-forwards cleanly on top of the peer's latest revision.
    /// - When `advance_head_to` is `None` (e.g. an older compacted checkpoint root), leave the
    ///   persisted base state untouched.
    KeepLocal {
        advance_head_to: Option<(Uuid, HlcTimestamp)>,
        merged_parents: Vec<Uuid>,
    },
    /// Deterministic merge succeeded cleanly; must still pass [`crate::assess_security_boundary`].
    AutoApply {
        op: EntityOp,
        remote_rev: Uuid,
        remote_hlc: HlcTimestamp,
        remote_device_name: String,
        merged_parents: Vec<Uuid>,
        needs_merge_commit: bool,
        changed_fields: Vec<FieldDiff>,
    },
    /// Cannot auto-merge cleanly (true concurrent field conflict or edit-vs-delete).
    NeedsReview {
        reason: ReviewReason,
        base: Option<Value>,
        local: Option<Value>,
        remote: Option<Value>,
        local_deleted: bool,
        remote_deleted: bool,
        diffs: Vec<FieldDiff>,
        remote_rev: Uuid,
        remote_hlc: HlcTimestamp,
        remote_device_name: String,
        local_rev: Option<Uuid>,
        merged_parents: Vec<Uuid>,
    },
}
