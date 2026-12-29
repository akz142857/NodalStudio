//! Personal entity-level auto-merging sync over iCloud Drive / Google Drive folders,
//! with HLC 3-way merge, tombstones, checkpoint compaction, `SecurityMergeGate`, and key lifecycle.
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use chrono::{Duration as ChronoDuration, Utc};
use ring::rand::{SecureRandom, SystemRandom};
use schema_model::DataSourceProfile;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use snapshot_store::{
    LocalSnapshotStore, StoredAppliedBatch, StoredPendingReview, StoredSyncEntityState,
    SyncTransactionBatch, WorkspaceRecord,
};
use sync_engine::{
    Checkpoint, DeltaBatch, EntityBaseState, EntityChange, EntityKind, EntityOp, HlcClock,
    HlcTimestamp, MergeConfig, MergeOutcome, ReviewDecision, ReviewReason, SecurityAction,
    SecurityAssessment, assess_security_boundary, canonical_digest, canonicalize_json,
    reconcile_entity, select_entity_heads, strip_sensitive_json_fields,
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{
    MergeAction, PortableConnection, PreviewRow, SyncEntry, SyncError,
    entity_codec::{
        LocalSnapshot, OpsCatalogMutations, PendingSyncReviewItem, build_keep_both_copy,
        collect_github_task_keys, encode_workspace_record_outbound, entity_enabled,
        escalate_global_note_removal_conflict, is_github_blocked_workspace_record,
        is_global_note_alias_entity, is_global_note_entity, is_valid_remote_entity,
        resolve_navigation_order_conflict, stage_entity_delete, stage_entity_upsert,
        summarize_entity, target_database_type_is_sqlite, workspace_entity_id,
    },
    envelope::{
        COMPACT_DELTA_BYTES_THRESHOLD, COMPACT_DELTA_COUNT_THRESHOLD, ConflictCopyPayload,
        FolderCatalog, GC_GRACE_SECS, LEGACY_EXTRA_REVISION_MAGIC, LEGACY_REVISION_MAGIC,
        LibraryManifest, MAX_CHECKPOINT_BYTES, MAX_DELTA_BYTES, MAX_FILES_PER_CYCLE,
        MAX_LEGACY_EXTRA_REVISION_BYTES, MAX_LEGACY_REVISION_BYTES, MAX_MANIFEST_BYTES,
        TOMBSTONE_RETENTION_DAYS, checkpoint_filename, delta_envelope_overhead, delta_filename,
        gc_absorbed_files, gc_old_epochs, gc_superseded_manifests, manifest_filename,
        open_checkpoint_verified, open_delta_verified, open_legacy_library,
        open_legacy_revision_raw, open_manifest_verified, read_bounded, scan_directory,
        seal_checkpoint, seal_delta, seal_manifest, trigger_icloud_downloads,
        try_open_conflict_copy, write_immutable_file,
    },
    extras::{
        ExtraKind, ExtraPreviewRow, PortableModelRelationship, PortableModelTarget,
        PortableModelView, PortableOpsTag, PortableSshHost, PortableWorkspaceRecord,
        SyncConflictStrategy, SyncLocalCounts, SyncScope,
    },
    validate_passphrase,
};
use crate::{
    AppState,
    file_access::{SelectionKind, connection_sync_access},
};

pub(crate) const KEYRING_SERVICE: &str = "com.claycosmos.nodalstudio.connection-sync";
type LibraryKey = Arc<Zeroizing<[u8; 32]>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FolderProvider {
    ICloud,
    GoogleDrive,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FolderBinding {
    path: String,
    provider: FolderProvider,
    library_id: Uuid,
    key_epoch: u32,
    manifest_revision: u64,
    unlock_slot: Uuid,
    device_id: Uuid,
    device_name: String,
    known_libraries: BTreeSet<Uuid>,
    paused: bool,
    #[serde(default = "legacy_folder_scope")]
    scope: SyncScope,
    #[serde(default)]
    conflict_strategy: SyncConflictStrategy,
    #[serde(default)]
    last_hlc: Option<HlcTimestamp>,
    #[serde(default)]
    last_write: Option<String>,
    #[serde(default)]
    last_auto_merged: usize,
    #[serde(default)]
    pending_merge_parents: BTreeMap<String, Vec<Uuid>>,
    #[serde(default)]
    last_checkpoint_id: Option<Uuid>,
    #[serde(default)]
    last_checkpoint_absorbed_batches: BTreeSet<Uuid>,
    #[serde(default)]
    last_checkpoint_absorbed_checkpoints: BTreeSet<Uuid>,
}

// An older binding without a stored scope already synced with these two categories off.
fn legacy_folder_scope() -> SyncScope {
    SyncScope {
        workspace_records: false,
        global_note: false,
        ..SyncScope::default()
    }
}

impl FolderBinding {
    fn new(
        path: String,
        provider: FolderProvider,
        library_id: Uuid,
        key_epoch: u32,
        manifest_revision: u64,
        scope: SyncScope,
        conflict_strategy: SyncConflictStrategy,
    ) -> Self {
        Self {
            path,
            provider,
            library_id,
            key_epoch,
            manifest_revision,
            unlock_slot: Uuid::new_v4(),
            device_id: Uuid::new_v4(),
            device_name: default_device_name(),
            known_libraries: BTreeSet::from([library_id]),
            paused: false,
            scope,
            conflict_strategy,
            last_hlc: None,
            last_write: None,
            last_auto_merged: 0,
            pending_merge_parents: BTreeMap::new(),
            last_checkpoint_id: None,
            last_checkpoint_absorbed_batches: BTreeSet::new(),
            last_checkpoint_absorbed_checkpoints: BTreeSet::new(),
        }
    }
}

fn default_device_name() -> String {
    for key in ["COMPUTERNAME", "HOSTNAME", "HOST"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return trimmed.to_owned();
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        "Mac".to_owned()
    }
    #[cfg(target_os = "windows")]
    {
        "Windows PC".to_owned()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        "This Device".to_owned()
    }
}

fn entity_state_key(kind: EntityKind, entity_id: &str) -> String {
    format!("{}|{entity_id}", kind.as_str())
}

fn hash_json<T: Serialize + ?Sized>(data: &T) -> Result<String, SyncError> {
    let mut digest = Sha256::new();
    serde_json::to_writer(&mut digest, data).map_err(|_| SyncError::Unavailable)?;
    Ok(format!("{:x}", digest.finalize()))
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderStatus {
    pub folder: Option<String>,
    pub provider: Option<FolderProvider>,
    pub library: Option<Uuid>,
    pub paused: bool,
    pub queued: usize,
    pub pending: usize,
    pub pending_id: Option<String>,
    pub last_write: Option<String>,
    pub last_check: Option<String>,
    pub problem: Option<SyncError>,
    pub scope: SyncScope,
    pub conflict_strategy: SyncConflictStrategy,
    pub local_counts: SyncLocalCounts,
    pub conflict_count: usize,
    pub security_count: usize,
    pub last_auto_merged: usize,
    pub waiting_downloads: usize,
    pub ignored_corrupt_files: usize,
    pub key_epoch: Option<u32>,
    pub device_name: Option<String>,
    pub legacy_upgrade_required: bool,
    pub legacy_folder: Option<String>,
    pub legacy_library: Option<Uuid>,
    pub legacy_provider: Option<FolderProvider>,
}

impl FolderStatus {
    fn from_binding(binding: &FolderBinding) -> Self {
        Self {
            folder: Some(binding.path.clone()),
            provider: Some(binding.provider),
            library: Some(binding.library_id),
            paused: binding.paused,
            last_write: binding.last_write.clone(),
            scope: binding.scope,
            conflict_strategy: binding.conflict_strategy,
            last_auto_merged: binding.last_auto_merged,
            key_epoch: Some(binding.key_epoch),
            device_name: Some(binding.device_name.clone()),
            ..Self::default()
        }
    }

    fn from_legacy_binding(legacy: &LegacyBinding) -> Self {
        Self {
            paused: legacy.paused,
            last_write: legacy.last_write.clone(),
            problem: Some(SyncError::LegacyUpgradeRequired),
            scope: legacy.scope,
            conflict_strategy: legacy.conflict_strategy,
            legacy_upgrade_required: true,
            legacy_folder: Some(legacy.path.clone()),
            legacy_library: Some(legacy.library),
            legacy_provider: Some(legacy.provider),
            ..Self::default()
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LegacyRevision {
    library: Uuid,
    id: Uuid,
    parent: Option<Uuid>,
    entry: SyncEntry,
}

#[derive(Clone, Serialize, Deserialize)]
struct LegacyLink {
    revision: Uuid,
    origin: Uuid,
    digest: String,
}

#[derive(Serialize, Deserialize)]
struct LegacyQueuedRevision {
    profile: Uuid,
    link: LegacyLink,
    sealed: Vec<u8>,
    #[serde(default)]
    server_scoped: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct LegacyExtraLink {
    revision: Uuid,
    digest: String,
}

#[derive(Serialize, Deserialize)]
struct LegacyQueuedExtraRevision {
    stream: String,
    link: LegacyExtraLink,
    sealed: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
enum LegacyExtraPayload {
    SshCatalog {
        #[serde(default)]
        tags: Vec<PortableOpsTag>,
        #[serde(default)]
        hosts: Vec<PortableSshHost>,
    },
    ModelViews {
        target: PortableModelTarget,
        #[serde(default)]
        views: Vec<PortableModelView>,
    },
    ModelRelationships {
        target: PortableModelTarget,
        #[serde(default)]
        relationships: Vec<PortableModelRelationship>,
    },
    WorkspaceRecords {
        entity_type: String,
        #[serde(default)]
        records: Vec<PortableWorkspaceRecord>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LegacyExtraRevision {
    library: Uuid,
    id: Uuid,
    parent: Option<Uuid>,
    payload: LegacyExtraPayload,
}

#[derive(Serialize, Deserialize)]
struct LegacyBinding {
    path: String,
    provider: FolderProvider,
    library: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unlock_slot: Option<Uuid>,
    manifest_digest: String,
    known_libraries: BTreeSet<Uuid>,
    paused: bool,
    #[serde(default = "legacy_folder_scope")]
    scope: SyncScope,
    #[serde(default)]
    conflict_strategy: SyncConflictStrategy,
    links: BTreeMap<Uuid, LegacyLink>,
    seen: BTreeSet<Uuid>,
    outbox: Vec<LegacyQueuedRevision>,
    #[serde(default)]
    extra_links: BTreeMap<String, LegacyExtraLink>,
    #[serde(default)]
    extra_outbox: Vec<LegacyQueuedExtraRevision>,
    last_write: Option<String>,
}

impl LegacyBinding {
    fn keychain_slot(&self) -> Uuid {
        self.unlock_slot.unwrap_or(self.library)
    }
}

async fn load_legacy_binding(
    store: &LocalSnapshotStore,
) -> Result<Option<LegacyBinding>, SyncError> {
    store
        .connection_folder_state()
        .await
        .map_err(|_| SyncError::Unavailable)?
        .map(|json| serde_json::from_str(&json).map_err(|_| SyncError::Unavailable))
        .transpose()
}

#[derive(Default)]
pub struct FolderRuntime {
    gate: Mutex<()>,
    key: RwLock<Option<(Uuid, u32, LibraryKey)>>,
    status: RwLock<FolderStatus>,
    default_scope: RwLock<SyncScope>,
    default_conflict_strategy: RwLock<SyncConflictStrategy>,
}

impl FolderRuntime {
    pub(crate) async fn lock_note_write(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.gate.lock().await
    }
}

async fn load_binding(store: &LocalSnapshotStore) -> Result<Option<FolderBinding>, SyncError> {
    store
        .load_sync_folder_binding()
        .await
        .map_err(|_| SyncError::Unavailable)?
        .map(|json| serde_json::from_str(&json).map_err(|_| SyncError::Unavailable))
        .transpose()
}

pub(super) async fn effective_scope(
    store: &LocalSnapshotStore,
    runtime: &FolderRuntime,
) -> Result<SyncScope, SyncError> {
    if let Some(binding) = load_binding(store).await? {
        Ok(binding.scope)
    } else {
        Ok(*runtime.default_scope.read().await)
    }
}

pub(super) async fn effective_conflict_strategy(
    store: &LocalSnapshotStore,
    runtime: &FolderRuntime,
) -> Result<SyncConflictStrategy, SyncError> {
    if let Some(binding) = load_binding(store).await? {
        Ok(binding.conflict_strategy)
    } else {
        Ok(*runtime.default_conflict_strategy.read().await)
    }
}

async fn background<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, SyncError> + Send + 'static,
) -> Result<T, SyncError> {
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|_| SyncError::Unavailable)?
}

fn keyring_entry(slot: Uuid) -> Result<keyring::Entry, SyncError> {
    keyring::Entry::new(KEYRING_SERVICE, &slot.to_string()).map_err(|_| SyncError::Locked)
}

async fn load_key(
    runtime: &FolderRuntime,
    binding: &FolderBinding,
) -> Result<LibraryKey, SyncError> {
    let slot = binding.unlock_slot;
    let epoch = binding.key_epoch;
    if let Some((cached_slot, cached_epoch, key)) = &*runtime.key.read().await
        && *cached_slot == slot
        && *cached_epoch == epoch
    {
        return Ok(Arc::clone(key));
    }
    let key = background(move || {
        let raw = Zeroizing::new(
            keyring_entry(slot)?
                .get_secret()
                .map_err(|_| SyncError::Locked)?,
        );
        let bytes: [u8; 32] = raw.as_slice().try_into().map_err(|_| SyncError::Locked)?;
        Ok(Arc::new(Zeroizing::new(bytes)))
    })
    .await?;
    *runtime.key.write().await = Some((slot, epoch, Arc::clone(&key)));
    Ok(key)
}

fn delete_unlock_key(slot: Uuid) -> Result<(), SyncError> {
    match keyring_entry(slot)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err(SyncError::Locked),
    }
}

/// Preparation must be reversible. Dropping the guard on rollback only releases
/// the gate, keeping both the current key and the folder permissions intact.
pub(crate) struct FolderReset<'a> {
    _gate: tokio::sync::MutexGuard<'a, ()>,
    runtime: &'a FolderRuntime,
    slots: Vec<Uuid>,
    paths: Vec<String>,
}

impl FolderReset<'_> {
    pub(crate) fn slots(&self) -> &[Uuid] {
        &self.slots
    }

    pub(crate) async fn finish(self) -> bool {
        *self.runtime.key.write().await = None;
        *self.runtime.status.write().await = FolderStatus::default();
        *self.runtime.default_scope.write().await = SyncScope::default();
        *self.runtime.default_conflict_strategy.write().await = SyncConflictStrategy::default();
        let mut cleared = true;
        for path in self.paths {
            cleared &= crate::file_access::forget(Path::new(&path)).is_ok();
        }
        cleared
    }
}

pub(crate) async fn prepare_factory_reset<'a>(
    runtime: &'a FolderRuntime,
    store: &LocalSnapshotStore,
) -> Result<FolderReset<'a>, String> {
    let guard = runtime
        .gate
        .try_lock()
        .map_err(|_| "Wait for the connection sync operation to finish before resetting.")?;
    let mut reset = FolderReset {
        _gate: guard,
        runtime,
        slots: Vec::new(),
        paths: Vec::new(),
    };
    if let Some(binding) = load_binding(store)
        .await
        .map_err(|_| "Unable to load local connection sync settings.")?
    {
        reset.slots.push(binding.unlock_slot);
        reset.paths.push(binding.path);
    }
    if let Some(legacy) = load_legacy_binding(store)
        .await
        .map_err(|_| "Unable to load legacy connection sync settings.")?
    {
        reset.slots.push(legacy.keychain_slot());
        reset.paths.push(legacy.path);
    }
    Ok(reset)
}

async fn require_online(store: &LocalSnapshotStore) -> Result<(), SyncError> {
    let settings = crate::effective_settings(store, None)
        .await
        .map_err(|_| SyncError::Unavailable)?;
    if settings.app.privacy.offline_mode {
        return Err(SyncError::Offline);
    }
    Ok(())
}

fn stored_to_base_state(stored: &StoredSyncEntityState) -> Option<EntityBaseState> {
    let kind = EntityKind::parse(&stored.entity_kind)?;
    let base_rev_id = stored
        .base_rev_id
        .as_deref()
        .and_then(|s| Uuid::parse_str(s).ok());
    let base_hlc = stored
        .base_hlc
        .as_deref()
        .and_then(HlcTimestamp::from_sortable_str);
    let base_payload = stored
        .base_payload_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let head_rev_id = stored
        .head_rev_id
        .as_deref()
        .and_then(|s| Uuid::parse_str(s).ok());
    let head_hlc = stored
        .head_hlc
        .as_deref()
        .and_then(HlcTimestamp::from_sortable_str);
    Some(EntityBaseState {
        kind,
        entity_id: stored.entity_id.clone(),
        local_ref_id: stored.local_ref_id.clone(),
        base_rev_id,
        base_hlc,
        base_payload,
        base_deleted: stored.base_deleted,
        head_rev_id,
        head_hlc,
        tombstone_at: stored.tombstone_at.clone(),
    })
}

fn base_to_stored_state(state: &EntityBaseState) -> StoredSyncEntityState {
    StoredSyncEntityState {
        entity_kind: state.kind.as_str().to_owned(),
        entity_id: state.entity_id.clone(),
        local_ref_id: state.local_ref_id.clone(),
        base_rev_id: state.base_rev_id.map(|id| id.to_string()),
        base_hlc: state.base_hlc.map(HlcTimestamp::to_sortable_string),
        base_payload_json: state
            .base_payload
            .as_ref()
            .and_then(|v| serde_json::to_string(v).ok()),
        base_deleted: state.base_deleted,
        head_rev_id: state.head_rev_id.map(|id| id.to_string()),
        head_hlc: state.head_hlc.map(HlcTimestamp::to_sortable_string),
        tombstone_at: state.tombstone_at.clone(),
        updated_at: Utc::now().to_rfc3339(),
    }
}

fn origin_map_from_states(
    states: &BTreeMap<(EntityKind, String), EntityBaseState>,
    profiles: &[DataSourceProfile],
) -> BTreeMap<Uuid, Uuid> {
    let mut map = BTreeMap::new();
    for ((kind, entity_id), state) in states {
        if *kind == EntityKind::Connection
            && let Some(local_ref) = &state.local_ref_id
            && let Ok(local_id) = Uuid::parse_str(local_ref)
            && let Ok(origin_id) = Uuid::parse_str(entity_id)
        {
            map.insert(local_id, origin_id);
        }
    }
    for profile in profiles {
        if let Some(identity) = profile.connection_sync {
            map.entry(profile.id).or_insert(identity.origin_id);
        }
    }
    map
}

struct ScannedRemote {
    latest_manifest_revision: u64,
    latest_manifest_epoch: u32,
    changes: Vec<EntityChange>,
    new_applied_batches: Vec<(Uuid, String)>,
    ignored_corrupt_files: usize,
    unabsorbed_delta_count: usize,
    unabsorbed_delta_bytes: u64,
    latest_checkpoint_id: Option<Uuid>,
    absorbed_batches: BTreeSet<Uuid>,
    absorbed_checkpoints: BTreeSet<Uuid>,
    absorbed_conflict_copies: BTreeSet<PathBuf>,
    waiting_downloads: usize,
    has_more_files: bool,
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
fn scan_remote_folder(
    path: &Path,
    library_id: Uuid,
    key_epoch: u32,
    min_manifest_revision: u64,
    known_libraries: &BTreeSet<Uuid>,
    key: &[u8; 32],
    applied_batch_ids: &BTreeSet<Uuid>,
    known_absorbed_batches: &BTreeSet<Uuid>,
    known_absorbed_checkpoints: &BTreeSet<Uuid>,
) -> Result<(FolderCatalog, ScannedRemote), SyncError> {
    let _scope = crate::file_access::access(path).map_err(|_| SyncError::InvalidSelection)?;
    let catalog = scan_directory(path)?;

    if !catalog.libraries.contains(&library_id) {
        return Err(SyncError::FolderChanged);
    }
    if !catalog.libraries.is_subset(known_libraries) {
        return Err(SyncError::ChooseLibrary);
    }
    let (latest_manifest_rev, latest_manifest_epoch, latest_manifest_evicted) = {
        let latest = catalog
            .latest_manifest(library_id)
            .ok_or(SyncError::FolderChanged)?;
        (latest.manifest_revision, latest.key_epoch, latest.evicted)
    };

    if latest_manifest_evicted {
        trigger_icloud_downloads(&catalog.evicted_paths);
        return Err(SyncError::FolderWaiting);
    }
    if latest_manifest_epoch > key_epoch {
        return Err(SyncError::KeyRotationRequired);
    }
    if latest_manifest_epoch < key_epoch
        || (latest_manifest_epoch == key_epoch && latest_manifest_rev < min_manifest_revision)
    {
        return Err(SyncError::FolderChanged);
    }

    let checkpoints: Vec<_> = catalog
        .epoch_checkpoints(library_id, key_epoch)
        .into_iter()
        .cloned()
        .collect();
    let deltas: Vec<_> = catalog
        .epoch_deltas(library_id, key_epoch)
        .into_iter()
        .cloned()
        .collect();

    let mut needed_evicted: Vec<PathBuf> = Vec::new();
    for ckpt in &checkpoints {
        if !applied_batch_ids.contains(&ckpt.id)
            && !known_absorbed_checkpoints.contains(&ckpt.id)
            && ckpt.evicted
        {
            needed_evicted.push(ckpt.path.clone());
        }
    }
    for delta in &deltas {
        if !applied_batch_ids.contains(&delta.id)
            && !known_absorbed_batches.contains(&delta.id)
            && delta.evicted
        {
            needed_evicted.push(delta.path.clone());
        }
    }
    if !needed_evicted.is_empty() {
        trigger_icloud_downloads(&needed_evicted);
        let unabsorbed_delta_count = deltas
            .iter()
            .filter(|d| !known_absorbed_batches.contains(&d.id))
            .count();
        let unabsorbed_delta_bytes = deltas
            .iter()
            .filter(|d| !known_absorbed_batches.contains(&d.id))
            .map(|d| d.size)
            .sum();
        return Ok((
            catalog,
            ScannedRemote {
                latest_manifest_revision: latest_manifest_rev,
                latest_manifest_epoch,
                changes: Vec::new(),
                new_applied_batches: Vec::new(),
                ignored_corrupt_files: 0,
                unabsorbed_delta_count,
                unabsorbed_delta_bytes,
                latest_checkpoint_id: None,
                absorbed_batches: known_absorbed_batches.clone(),
                absorbed_checkpoints: known_absorbed_checkpoints.clone(),
                absorbed_conflict_copies: BTreeSet::new(),
                waiting_downloads: needed_evicted.len(),
                has_more_files: false,
            },
        ));
    }

    let mut changes: Vec<EntityChange> = Vec::new();
    let mut new_applied: Vec<(Uuid, String)> = Vec::new();
    let mut covered_batches = applied_batch_ids.clone();
    let mut absorbed_batches = known_absorbed_batches.clone();
    let mut absorbed_checkpoints = known_absorbed_checkpoints.clone();
    let mut absorbed_conflict_copies: BTreeSet<PathBuf> = BTreeSet::new();
    let mut latest_checkpoint_id: Option<Uuid> = None;
    let mut ignored_corrupt_files = 0_usize;
    let mut files_processed = 0_usize;
    let mut has_more_files = false;

    // Open ALL unapplied non-absorbed checkpoints (newest first) so concurrent compactions
    // never cause missed entities and a single spoofed/corrupt file cannot DoS sync.
    for ckpt_entry in &checkpoints {
        if covered_batches.contains(&ckpt_entry.id) || absorbed_checkpoints.contains(&ckpt_entry.id)
        {
            if latest_checkpoint_id.is_none() {
                latest_checkpoint_id = Some(ckpt_entry.id);
            }
            continue;
        }
        if files_processed >= MAX_FILES_PER_CYCLE {
            has_more_files = true;
            break;
        }
        files_processed += 1;
        let bytes = match read_bounded(&ckpt_entry.path, MAX_CHECKPOINT_BYTES) {
            Ok(b) => b,
            Err(SyncError::FolderWaiting) => return Err(SyncError::FolderWaiting),
            Err(_) => {
                ignored_corrupt_files += 1;
                continue;
            }
        };
        let Ok(ckpt) = open_checkpoint_verified(&bytes, key, ckpt_entry) else {
            ignored_corrupt_files += 1;
            continue;
        };
        if latest_checkpoint_id.is_none() {
            latest_checkpoint_id = Some(ckpt.checkpoint_id);
        }
        covered_batches.insert(ckpt.checkpoint_id);
        new_applied.push((ckpt.checkpoint_id, "checkpoint".to_owned()));
        for absorbed in &ckpt.absorbed_batches {
            absorbed_batches.insert(*absorbed);
            if covered_batches.insert(*absorbed) {
                new_applied.push((*absorbed, "delta".to_owned()));
            }
        }
        for absorbed_ckpt in &ckpt.absorbed_checkpoints {
            absorbed_checkpoints.insert(*absorbed_ckpt);
            if covered_batches.insert(*absorbed_ckpt) {
                new_applied.push((*absorbed_ckpt, "checkpoint".to_owned()));
            }
        }
        changes.extend(ckpt.entities);
    }

    for delta_entry in &deltas {
        if covered_batches.contains(&delta_entry.id) || absorbed_batches.contains(&delta_entry.id) {
            continue;
        }
        if files_processed >= MAX_FILES_PER_CYCLE {
            has_more_files = true;
            break;
        }
        files_processed += 1;
        let bytes = match read_bounded(&delta_entry.path, MAX_DELTA_BYTES) {
            Ok(b) => b,
            Err(SyncError::FolderWaiting) => return Err(SyncError::FolderWaiting),
            Err(_) => {
                ignored_corrupt_files += 1;
                continue;
            }
        };
        let Ok(batch) = open_delta_verified(&bytes, key, delta_entry) else {
            ignored_corrupt_files += 1;
            continue;
        };
        covered_batches.insert(batch.batch_id);
        new_applied.push((batch.batch_id, "delta".to_owned()));
        changes.extend(batch.changes);
    }

    // Cloud-drive conflict copies: opportunistically absorb valid unapplied payloads;
    // ignore duplicates or corrupt files so they NEVER brick sync.
    for copy_path in &catalog.conflict_copies {
        if files_processed >= MAX_FILES_PER_CYCLE {
            has_more_files = true;
            break;
        }
        files_processed += 1;
        match try_open_conflict_copy(copy_path, key, library_id, key_epoch) {
            ConflictCopyPayload::Delta(batch) => {
                absorbed_conflict_copies.insert(copy_path.clone());
                if covered_batches.insert(batch.batch_id) {
                    new_applied.push((batch.batch_id, "delta".to_owned()));
                    changes.extend(batch.changes);
                }
            }
            ConflictCopyPayload::Checkpoint(ckpt) => {
                absorbed_conflict_copies.insert(copy_path.clone());
                if covered_batches.insert(ckpt.checkpoint_id) {
                    new_applied.push((ckpt.checkpoint_id, "checkpoint".to_owned()));
                    for absorbed in &ckpt.absorbed_batches {
                        absorbed_batches.insert(*absorbed);
                        if covered_batches.insert(*absorbed) {
                            new_applied.push((*absorbed, "delta".to_owned()));
                        }
                    }
                    for absorbed_ckpt in &ckpt.absorbed_checkpoints {
                        absorbed_checkpoints.insert(*absorbed_ckpt);
                        if covered_batches.insert(*absorbed_ckpt) {
                            new_applied.push((*absorbed_ckpt, "checkpoint".to_owned()));
                        }
                    }
                    changes.extend(ckpt.entities);
                }
            }
            ConflictCopyPayload::Ignored => {
                ignored_corrupt_files += 1;
            }
        }
    }

    let unabsorbed_delta_count = deltas
        .iter()
        .filter(|d| !absorbed_batches.contains(&d.id))
        .count();
    let unabsorbed_delta_bytes = deltas
        .iter()
        .filter(|d| !absorbed_batches.contains(&d.id))
        .map(|d| d.size)
        .sum();
    let result = ScannedRemote {
        latest_manifest_revision: latest_manifest_rev,
        latest_manifest_epoch,
        changes,
        new_applied_batches: new_applied,
        ignored_corrupt_files,
        unabsorbed_delta_count,
        unabsorbed_delta_bytes,
        latest_checkpoint_id,
        absorbed_batches,
        absorbed_checkpoints,
        absorbed_conflict_copies,
        waiting_downloads: 0,
        has_more_files,
    };
    Ok((catalog, result))
}

fn load_pending_reviews_parsed(rows: &[StoredPendingReview]) -> Vec<PendingSyncReviewItem> {
    rows.iter()
        .filter_map(|row| serde_json::from_str::<PendingSyncReviewItem>(&row.payload_json).ok())
        .collect()
}

fn count_pending_by_reason(reviews: &[PendingSyncReviewItem]) -> (usize, usize) {
    let mut conflicts = 0;
    let mut security = 0;
    for item in reviews {
        match item.reason {
            ReviewReason::Conflict => conflicts += 1,
            ReviewReason::SecurityBoundary => security += 1,
        }
    }
    (conflicts, security)
}

fn pending_id_for_reviews(reviews: &[PendingSyncReviewItem]) -> Result<Option<String>, SyncError> {
    if reviews.is_empty() {
        return Ok(None);
    }
    let ids: Vec<&str> = reviews.iter().map(|r| r.review_id.as_str()).collect();
    hash_json(&ids).map(Some)
}

fn entity_kind_priority(kind: EntityKind) -> u8 {
    match kind {
        EntityKind::Connection => 0,
        EntityKind::SshTag => 1,
        EntityKind::SshHost => 2,
        EntityKind::ModelView => 3,
        EntityKind::ModelRelationship => 4,
        EntityKind::WorkspaceRecord => 5,
    }
}

struct OutboundItem {
    change: EntityChange,
    next_state: EntityBaseState,
    cleared_merge_key: Option<String>,
}

struct OutboundChunk {
    batch: DeltaBatch,
    items: Vec<OutboundItem>,
}

#[allow(clippy::too_many_lines)]
fn build_outbound_changes(
    binding: &FolderBinding,
    clock: &mut HlcClock,
    local_entities: &BTreeMap<(EntityKind, String), (Option<String>, Value)>,
    entity_states: &BTreeMap<(EntityKind, String), EntityBaseState>,
    pending_keys: &BTreeSet<(EntityKind, String)>,
    capped_live_runs: &BTreeSet<String>,
    github_blocked_tasks: &BTreeSet<String>,
) -> Vec<OutboundItem> {
    let mut items = Vec::new();
    let mut seen_merge_keys = BTreeSet::new();
    let now_rfc3339 = Utc::now().to_rfc3339();

    // 1. Detect new, modified, or merge-commit-pending local entities.
    for ((kind, entity_id), (local_ref, payload)) in local_entities {
        if pending_keys.contains(&(*kind, entity_id.clone())) {
            continue;
        }
        let merge_key = entity_state_key(*kind, entity_id);
        let pending_parents = binding.pending_merge_parents.get(&merge_key);
        let prev = entity_states.get(&(*kind, entity_id.clone()));

        let changed = match prev {
            None => true,
            Some(state) if state.base_deleted => true,
            Some(state) => state
                .base_payload
                .as_ref()
                .is_none_or(|base| canonical_digest(base) != canonical_digest(payload)),
        };

        if !changed && pending_parents.is_none() {
            continue;
        }

        let rev_id = Uuid::new_v4();
        let hlc = clock.now_tick();
        let (parent_revs, cleared_merge_key) = if let Some(parents) = pending_parents {
            seen_merge_keys.insert(merge_key.clone());
            (parents.clone(), Some(merge_key))
        } else {
            (
                prev.and_then(|s| s.head_rev_id.or(s.base_rev_id))
                    .into_iter()
                    .collect(),
                None,
            )
        };

        items.push(OutboundItem {
            change: EntityChange {
                kind: *kind,
                entity_id: entity_id.clone(),
                rev_id,
                parent_revs,
                hlc,
                device_id: binding.device_id,
                device_name: binding.device_name.clone(),
                op: EntityOp::Upsert {
                    payload: payload.clone(),
                },
            },
            next_state: EntityBaseState {
                kind: *kind,
                entity_id: entity_id.clone(),
                local_ref_id: local_ref.clone(),
                base_rev_id: Some(rev_id),
                base_hlc: Some(hlc),
                base_payload: Some(payload.clone()),
                base_deleted: false,
                head_rev_id: Some(rev_id),
                head_hlc: Some(hlc),
                tombstone_at: None,
            },
            cleared_merge_key,
        });
    }

    // 2. Detect locally deleted entities that were previously materialized locally -> emit Tombstones!
    // Never tombstone out-of-scope or deferred entities (`local_ref_id.is_none()`), live `agent_run`
    // records omitted only because of the per-repo cap, or GitHub-linked `agent_task` records.
    for ((kind, entity_id), state) in entity_states {
        if !entity_enabled(*kind, entity_id, binding.scope)
            || state.base_deleted
            || state.local_ref_id.is_none()
            || pending_keys.contains(&(*kind, entity_id.clone()))
            || local_entities.contains_key(&(*kind, entity_id.clone()))
            || (*kind == EntityKind::WorkspaceRecord
                && (capped_live_runs.contains(entity_id)
                    || github_blocked_tasks.contains(entity_id)))
        {
            continue;
        }
        let merge_key = entity_state_key(*kind, entity_id);
        let (parent_revs, cleared_merge_key) =
            if let Some(parents) = binding.pending_merge_parents.get(&merge_key) {
                seen_merge_keys.insert(merge_key.clone());
                (parents.clone(), Some(merge_key))
            } else {
                (
                    state
                        .head_rev_id
                        .or(state.base_rev_id)
                        .into_iter()
                        .collect(),
                    None,
                )
            };
        let rev_id = Uuid::new_v4();
        let hlc = clock.now_tick();
        items.push(OutboundItem {
            change: EntityChange {
                kind: *kind,
                entity_id: entity_id.clone(),
                rev_id,
                parent_revs,
                hlc,
                device_id: binding.device_id,
                device_name: binding.device_name.clone(),
                op: EntityOp::Delete,
            },
            next_state: EntityBaseState {
                kind: *kind,
                entity_id: entity_id.clone(),
                local_ref_id: None,
                base_rev_id: Some(rev_id),
                base_hlc: Some(hlc),
                base_payload: None,
                base_deleted: true,
                head_rev_id: Some(rev_id),
                head_hlc: Some(hlc),
                tombstone_at: Some(now_rfc3339.clone()),
            },
            cleared_merge_key,
        });
    }

    // 3. Emit merge commits for resolved KeepLocal deletions where both base & local are deleted.
    for (merge_key, parents) in &binding.pending_merge_parents {
        if seen_merge_keys.contains(merge_key) {
            continue;
        }
        let Some((kind_str, entity_id)) = merge_key.split_once('|') else {
            continue;
        };
        let Some(kind) = EntityKind::parse(kind_str) else {
            continue;
        };
        if !entity_enabled(kind, entity_id, binding.scope)
            || pending_keys.contains(&(kind, entity_id.to_owned()))
            || (kind == EntityKind::WorkspaceRecord
                && (capped_live_runs.contains(entity_id)
                    || github_blocked_tasks.contains(entity_id)))
        {
            continue;
        }
        if !local_entities.contains_key(&(kind, entity_id.to_owned())) {
            let rev_id = Uuid::new_v4();
            let hlc = clock.now_tick();
            seen_merge_keys.insert(merge_key.clone());
            items.push(OutboundItem {
                change: EntityChange {
                    kind,
                    entity_id: entity_id.to_owned(),
                    rev_id,
                    parent_revs: parents.clone(),
                    hlc,
                    device_id: binding.device_id,
                    device_name: binding.device_name.clone(),
                    op: EntityOp::Delete,
                },
                next_state: EntityBaseState {
                    kind,
                    entity_id: entity_id.to_owned(),
                    local_ref_id: None,
                    base_rev_id: Some(rev_id),
                    base_hlc: Some(hlc),
                    base_payload: None,
                    base_deleted: true,
                    head_rev_id: Some(rev_id),
                    head_hlc: Some(hlc),
                    tombstone_at: Some(now_rfc3339.clone()),
                },
                cleared_merge_key: Some(merge_key.clone()),
            });
        }
    }

    items
}

fn empty_delta_batch_bytes(batch: &DeltaBatch) -> Result<usize, SyncError> {
    let payload_len = serde_json::to_vec(batch)
        .map_err(|_| SyncError::Unavailable)?
        .len();
    Ok(delta_envelope_overhead() + payload_len)
}

fn partition_outbound_batches(
    binding: &FolderBinding,
    clock: &mut HlcClock,
    items: Vec<OutboundItem>,
) -> Result<(Vec<OutboundChunk>, Vec<OutboundItem>), SyncError> {
    let mut chunks: Vec<OutboundChunk> = Vec::new();
    let mut oversized: Vec<OutboundItem> = Vec::new();
    let mut current: Option<(DeltaBatch, Vec<OutboundItem>, usize)> = None;

    for item in items {
        let item_len = serde_json::to_vec(&item.change)
            .map_err(|_| SyncError::Unavailable)?
            .len();

        // Check if this item fits inside the currently accumulating chunk.
        if let Some((ref mut batch, ref mut batch_items, ref mut batch_bytes)) = current
            && batch_bytes.saturating_add(1).saturating_add(item_len) <= MAX_DELTA_BYTES
        {
            batch.changes.push(item.change.clone());
            batch_items.push(item);
            *batch_bytes += 1 + item_len;
            continue;
        }

        // Start a fresh candidate batch and check whether this item fits on its own.
        let candidate_hlc = clock.now_tick();
        let mut candidate = DeltaBatch {
            library_id: binding.library_id,
            key_epoch: binding.key_epoch,
            batch_id: Uuid::new_v4(),
            device_id: binding.device_id,
            device_name: binding.device_name.clone(),
            created_hlc: candidate_hlc,
            changes: Vec::new(),
        };
        let base_bytes = empty_delta_batch_bytes(&candidate)?;
        if base_bytes.saturating_add(item_len) > MAX_DELTA_BYTES {
            oversized.push(item);
            continue;
        }

        if let Some((prev_batch, prev_items, _)) = current.take() {
            chunks.push(OutboundChunk {
                batch: prev_batch,
                items: prev_items,
            });
        }
        candidate.changes.push(item.change.clone());
        current = Some((candidate, vec![item], base_bytes + item_len));
    }

    if let Some((last_batch, last_items, _)) = current {
        chunks.push(OutboundChunk {
            batch: last_batch,
            items: last_items,
        });
    }

    Ok((chunks, oversized))
}

fn build_checkpoint_entities(
    binding: &FolderBinding,
    states: &[EntityBaseState],
    fallback_hlc: HlcTimestamp,
) -> Vec<EntityChange> {
    let cutoff = Utc::now() - ChronoDuration::days(TOMBSTONE_RETENTION_DAYS);
    let mut entities = Vec::new();
    for state in states {
        let Some(rev_id) = state.head_rev_id.or(state.base_rev_id) else {
            continue;
        };
        let hlc = state.head_hlc.or(state.base_hlc).unwrap_or(fallback_hlc);
        if state.base_deleted {
            let keep_tombstone = state
                .tombstone_at
                .as_deref()
                .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
                .is_none_or(|dt| dt.with_timezone(&Utc) >= cutoff);
            if !keep_tombstone {
                continue;
            }
            entities.push(EntityChange {
                kind: state.kind,
                entity_id: state.entity_id.clone(),
                rev_id,
                parent_revs: Vec::new(),
                hlc,
                device_id: binding.device_id,
                device_name: binding.device_name.clone(),
                op: EntityOp::Delete,
            });
        } else if let Some(payload) = &state.base_payload {
            entities.push(EntityChange {
                kind: state.kind,
                entity_id: state.entity_id.clone(),
                rev_id,
                parent_revs: Vec::new(),
                hlc,
                device_id: binding.device_id,
                device_name: binding.device_name.clone(),
                op: EntityOp::Upsert {
                    payload: payload.clone(),
                },
            });
        }
    }
    entities
}

struct SyncCycleOutcome {
    status: FolderStatus,
    has_more_files: bool,
    absorbed_conflict_copies: BTreeSet<PathBuf>,
}

async fn sync_cycle(
    runtime: &FolderRuntime,
    store: &LocalSnapshotStore,
    app: Option<&AppHandle>,
) -> Result<FolderStatus, SyncError> {
    Ok(sync_cycle_detailed(runtime, store, app).await?.status)
}

#[allow(clippy::too_many_lines)]
async fn sync_cycle_detailed(
    runtime: &FolderRuntime,
    store: &LocalSnapshotStore,
    app: Option<&AppHandle>,
) -> Result<SyncCycleOutcome, SyncError> {
    let mut snapshot = LocalSnapshot::load(store, app).await?;
    let Some(mut binding) = load_binding(store).await? else {
        let mut status = if let Some(legacy) = load_legacy_binding(store).await? {
            FolderStatus::from_legacy_binding(&legacy)
        } else {
            FolderStatus {
                scope: *runtime.default_scope.read().await,
                conflict_strategy: *runtime.default_conflict_strategy.read().await,
                ..FolderStatus::default()
            }
        };
        status.local_counts = snapshot.local_counts();
        *runtime.status.write().await = status.clone();
        return Ok(SyncCycleOutcome {
            status,
            has_more_files: false,
            absorbed_conflict_copies: BTreeSet::new(),
        });
    };

    let mut status = FolderStatus::from_binding(&binding);
    status.local_counts = snapshot.local_counts();
    let prev_last_check = {
        let prev = runtime.status.read().await;
        prev.last_check
            .clone()
            .filter(|_| prev.library == status.library)
    };

    let stored_reviews = store
        .list_sync_pending_reviews()
        .await
        .map_err(|_| SyncError::Unavailable)?;
    let existing_reviews = load_pending_reviews_parsed(&stored_reviews);
    let (conflicts, security) = count_pending_by_reason(&existing_reviews);
    status.pending = existing_reviews.len();
    status.conflict_count = conflicts;
    status.security_count = security;
    status.pending_id = pending_id_for_reviews(&existing_reviews)?;

    if binding.paused {
        status.last_check = prev_last_check;
        *runtime.status.write().await = status.clone();
        return Ok(SyncCycleOutcome {
            status,
            has_more_files: false,
            absorbed_conflict_copies: BTreeSet::new(),
        });
    }

    #[allow(clippy::items_after_statements)]
    struct CycleSuccess {
        waiting_downloads: usize,
        ignored_corrupt_files: usize,
        has_more_files: bool,
        absorbed_conflict_copies: BTreeSet<PathBuf>,
        oversized_count: usize,
    }

    let cycle_result: Result<CycleSuccess, SyncError> = async {
        require_online(store).await?;
        let key = load_key(runtime, &binding).await?;
        let applied_rows = store
            .list_sync_applied_batches_for_epoch(
                &binding.library_id.to_string(),
                i64::from(binding.key_epoch),
            )
            .await
            .map_err(|_| SyncError::Unavailable)?;
        let applied_ids: BTreeSet<Uuid> = applied_rows
            .iter()
            .filter_map(|r| Uuid::parse_str(&r.batch_id).ok())
            .collect();

        // 1. PULL: scan folder, check manifest epoch/revision, decrypt unseen checkpoints + deltas + conflict copies.
        let path_owned = binding.path.clone();
        let lib_id = binding.library_id;
        let epoch = binding.key_epoch;
        let min_rev = binding.manifest_revision;
        let known_libs = binding.known_libraries.clone();
        let key_clone = Arc::clone(&key);
        let applied_clone = applied_ids.clone();
        let known_absorbed_batches = binding.last_checkpoint_absorbed_batches.clone();
        let known_absorbed_ckpts = binding.last_checkpoint_absorbed_checkpoints.clone();
        let (catalog, scanned) = background(move || {
            scan_remote_folder(
                Path::new(&path_owned),
                lib_id,
                epoch,
                min_rev,
                &known_libs,
                key_clone.as_ref(),
                &applied_clone,
                &known_absorbed_batches,
                &known_absorbed_ckpts,
            )
        })
        .await?;

        if scanned.waiting_downloads > 0 {
            return Ok(CycleSuccess {
                waiting_downloads: scanned.waiting_downloads,
                ignored_corrupt_files: scanned.ignored_corrupt_files,
                has_more_files: scanned.has_more_files,
                absorbed_conflict_copies: scanned.absorbed_conflict_copies,
                oversized_count: 0,
            });
        }

        if scanned.latest_manifest_revision > binding.manifest_revision
            && scanned.latest_manifest_epoch == binding.key_epoch
        {
            binding.manifest_revision = scanned.latest_manifest_revision;
        }
        if let Some(ckpt_id) = scanned.latest_checkpoint_id {
            binding.last_checkpoint_id = Some(ckpt_id);
        }
        binding
            .last_checkpoint_absorbed_batches
            .extend(&scanned.absorbed_batches);
        binding
            .last_checkpoint_absorbed_checkpoints
            .extend(&scanned.absorbed_checkpoints);

        let mut clock = HlcClock::new(binding.device_id, binding.last_hlc);
        for change in &scanned.changes {
            clock.observe_now(change.hlc);
        }

        // Load per-entity base states & current canonical local snapshot.
        let stored_states = store
            .list_sync_entity_states()
            .await
            .map_err(|_| SyncError::Unavailable)?;
        let mut entity_states: BTreeMap<(EntityKind, String), EntityBaseState> = stored_states
            .iter()
            .filter_map(stored_to_base_state)
            .map(|s| ((s.kind, s.entity_id.clone()), s))
            .collect();
        let mut origin_map = origin_map_from_states(&entity_states, &snapshot.profiles);
        let local_entities = snapshot.canonical_entities(binding.scope, &origin_map);

        // Group valid remote changes by (kind, entity_id), Connections first.
        // Out-of-scope entities are tracked in `out_of_scope_grouped` so compaction/key rotation
        // preserves them instead of wiping other devices' enabled domains.
        let mut grouped: BTreeMap<(u8, EntityKind, String), Vec<EntityChange>> = BTreeMap::new();
        let mut out_of_scope_grouped: BTreeMap<(EntityKind, String), Vec<EntityChange>> =
            BTreeMap::new();
        for change in scanned.changes {
            if let EntityOp::Upsert { payload } = &change.op
                && !is_valid_remote_entity(change.kind, &change.entity_id, payload)
            {
                continue;
            }
            if !entity_enabled(change.kind, &change.entity_id, binding.scope) {
                out_of_scope_grouped
                    .entry((change.kind, change.entity_id.clone()))
                    .or_default()
                    .push(change);
                continue;
            }
            // Skip revisions already known as our base or head when already materialized.
            if let Some(state) = entity_states.get(&(change.kind, change.entity_id.clone()))
                && (state.base_deleted || state.local_ref_id.is_some())
                && (state.base_rev_id == Some(change.rev_id)
                    || state.head_rev_id == Some(change.rev_id))
            {
                continue;
            }
            grouped
                .entry((
                    entity_kind_priority(change.kind),
                    change.kind,
                    change.entity_id.clone(),
                ))
                .or_default()
                .push(change);
        }

        let github_blocked_local = snapshot.github_blocked_agent_tasks();

        // Hydrate any previously deferred or newly-in-scope remote entities (`local_ref_id.is_none()`)
        // that are not already awaiting review, GitHub-blocked locally, or superseded by incoming changes.
        let open_review_keys: BTreeSet<(EntityKind, String)> = existing_reviews
            .iter()
            .map(|r| (r.entity_kind, r.entity_id.clone()))
            .collect();
        for ((kind, entity_id), state) in &entity_states {
            let group_key = (entity_kind_priority(*kind), *kind, entity_id.clone());
            if !entity_enabled(*kind, entity_id, binding.scope)
                || (*kind == EntityKind::WorkspaceRecord
                    && github_blocked_local.contains(entity_id))
                || state.base_deleted
                || state.local_ref_id.is_some()
                || open_review_keys.contains(&(*kind, entity_id.clone()))
                || grouped.contains_key(&group_key)
            {
                continue;
            }
            if let (Some(payload), Some(rev_id), Some(hlc)) = (
                state.base_payload.clone(),
                state.head_rev_id.or(state.base_rev_id),
                state.head_hlc.or(state.base_hlc),
            ) {
                grouped.entry(group_key).or_default().push(EntityChange {
                    kind: *kind,
                    entity_id: entity_id.clone(),
                    rev_id,
                    parent_revs: Vec::new(),
                    hlc,
                    device_id: binding.device_id,
                    device_name: binding.device_name.clone(),
                    op: EntityOp::Upsert { payload },
                });
            }
        }

        let merge_config = MergeConfig::nodal_defaults();
        let mut tx_batch = SyncTransactionBatch::default();
        let mut ops_batch = OpsCatalogMutations::default();
        let mut auto_merged = 0_usize;
        let now_str = Utc::now().to_rfc3339();

        // Preserve out-of-scope remote entity states without touching local business tables.
        for ((kind, entity_id), changes) in out_of_scope_grouped {
            let Some(primary) = select_entity_heads(&changes).into_iter().next() else {
                continue;
            };
            let prev = entity_states.get(&(kind, entity_id.clone()));
            let should_advance = prev.is_none_or(|state| {
                state
                    .head_hlc
                    .or(state.base_hlc)
                    .is_none_or(|prev_hlc| primary.hlc >= prev_hlc)
            });
            if !should_advance {
                continue;
            }
            let next_state = match &primary.op {
                EntityOp::Upsert { payload } => EntityBaseState {
                    kind,
                    entity_id: entity_id.clone(),
                    local_ref_id: None,
                    base_rev_id: Some(primary.rev_id),
                    base_hlc: Some(primary.hlc),
                    base_payload: Some(canonicalize_json(payload)),
                    base_deleted: false,
                    head_rev_id: Some(primary.rev_id),
                    head_hlc: Some(primary.hlc),
                    tombstone_at: None,
                },
                EntityOp::Delete => EntityBaseState {
                    kind,
                    entity_id: entity_id.clone(),
                    local_ref_id: None,
                    base_rev_id: Some(primary.rev_id),
                    base_hlc: Some(primary.hlc),
                    base_payload: None,
                    base_deleted: true,
                    head_rev_id: Some(primary.rev_id),
                    head_hlc: Some(primary.hlc),
                    tombstone_at: Some(now_str.clone()),
                },
            };
            tx_batch
                .upsert_entity_states
                .push(base_to_stored_state(&next_state));
            entity_states.insert((kind, entity_id), next_state);
        }

        // 2. RECONCILE + SECURITY MERGE GATE
        for ((_, kind, entity_id), changes) in grouped {
            if kind == EntityKind::WorkspaceRecord && github_blocked_local.contains(&entity_id) {
                if let Some(primary) = select_entity_heads(&changes).into_iter().next() {
                    let prev = entity_states.get(&(kind, entity_id.clone()));
                    let preserved_local_ref = prev.and_then(|s| s.local_ref_id.clone());
                    let should_advance = prev.is_none_or(|state| {
                        state
                            .head_hlc
                            .or(state.base_hlc)
                            .is_none_or(|prev_hlc| primary.hlc >= prev_hlc)
                    });
                    if should_advance {
                        let next_state = match &primary.op {
                            EntityOp::Upsert { payload } => EntityBaseState {
                                kind,
                                entity_id: entity_id.clone(),
                                local_ref_id: preserved_local_ref,
                                base_rev_id: Some(primary.rev_id),
                                base_hlc: Some(primary.hlc),
                                base_payload: Some(canonicalize_json(payload)),
                                base_deleted: false,
                                head_rev_id: Some(primary.rev_id),
                                head_hlc: Some(primary.hlc),
                                tombstone_at: None,
                            },
                            EntityOp::Delete => EntityBaseState {
                                kind,
                                entity_id: entity_id.clone(),
                                local_ref_id: preserved_local_ref,
                                base_rev_id: Some(primary.rev_id),
                                base_hlc: Some(primary.hlc),
                                base_payload: None,
                                base_deleted: true,
                                head_rev_id: Some(primary.rev_id),
                                head_hlc: Some(primary.hlc),
                                tombstone_at: Some(now_str.clone()),
                            },
                        };
                        tx_batch
                            .upsert_entity_states
                            .push(base_to_stored_state(&next_state));
                        entity_states.insert((kind, entity_id.clone()), next_state);
                    }
                    for rev in existing_reviews
                        .iter()
                        .filter(|r| r.entity_kind == kind && r.entity_id == entity_id)
                    {
                        tx_batch
                            .delete_pending_review_ids
                            .push(rev.review_id.clone());
                    }
                }
                continue;
            }
            let raw_base_state = entity_states.get(&(kind, entity_id.clone())).cloned();
            let is_deferred_hydrate = raw_base_state
                .as_ref()
                .is_some_and(|s| s.local_ref_id.is_none() && !s.base_deleted);
            let reconcile_base = if is_deferred_hydrate {
                None
            } else {
                raw_base_state.as_ref()
            };
            let local_entry = local_entities.get(&(kind, entity_id.clone()));
            let local_val = local_entry.map(|(_, v)| v);
            let local_ref = local_entry.and_then(|(r, _)| r.clone());

            let Some(outcome) =
                reconcile_entity(reconcile_base, local_val, &changes, &merge_config)
            else {
                continue;
            };
            let outcome = resolve_navigation_order_conflict(kind, &entity_id, &changes, outcome);
            let outcome = escalate_global_note_removal_conflict(
                kind,
                &entity_id,
                reconcile_base,
                local_val,
                &changes,
                outcome,
            );

            let existing_review = existing_reviews
                .iter()
                .find(|r| r.entity_kind == kind && r.entity_id == entity_id);
            let incoming_supersedes_review = existing_review.is_some_and(|rev| {
                changes.iter().any(|c| {
                    c.rev_id == rev.remote_rev_id || c.parent_revs.contains(&rev.remote_rev_id)
                })
            });

            match outcome {
                MergeOutcome::NoOp {
                    absorb_rev,
                    absorb_hlc,
                    ..
                } => {
                    let next_state = EntityBaseState {
                        kind,
                        entity_id: entity_id.clone(),
                        local_ref_id: local_ref.or_else(|| {
                            raw_base_state.as_ref().and_then(|s| s.local_ref_id.clone())
                        }),
                        base_rev_id: Some(absorb_rev),
                        base_hlc: Some(absorb_hlc),
                        base_payload: local_val.cloned(),
                        base_deleted: local_val.is_none(),
                        head_rev_id: Some(absorb_rev),
                        head_hlc: Some(absorb_hlc),
                        tombstone_at: local_val.is_none().then(|| now_str.clone()),
                    };
                    tx_batch
                        .upsert_entity_states
                        .push(base_to_stored_state(&next_state));
                    entity_states.insert((kind, entity_id.clone()), next_state);
                    if let Some(rev) = existing_review {
                        tx_batch
                            .delete_pending_review_ids
                            .push(rev.review_id.clone());
                    }
                }
                MergeOutcome::KeepLocal {
                    advance_head_to, ..
                } => {
                    if let Some((rev_id, hlc)) = advance_head_to
                        && let Some(prev) = raw_base_state
                    {
                        let next_state = EntityBaseState {
                            base_rev_id: Some(rev_id),
                            base_hlc: Some(hlc),
                            head_rev_id: Some(rev_id),
                            head_hlc: Some(hlc),
                            ..prev
                        };
                        tx_batch
                            .upsert_entity_states
                            .push(base_to_stored_state(&next_state));
                        entity_states.insert((kind, entity_id.clone()), next_state);
                    }
                    if advance_head_to.is_some()
                        && incoming_supersedes_review
                        && let Some(rev) = existing_review
                    {
                        tx_batch
                            .delete_pending_review_ids
                            .push(rev.review_id.clone());
                    }
                }
                MergeOutcome::AutoApply {
                    op,
                    remote_rev,
                    remote_hlc,
                    remote_device_name,
                    merged_parents,
                    needs_merge_commit,
                    changed_fields,
                } => {
                    let assessment =
                        assess_security_boundary(kind, local_val, op.payload(), &changed_fields);
                    if assessment.action == SecurityAction::AutoApplySafe {
                        match &op {
                            EntityOp::Upsert { payload } => {
                                let staged = stage_entity_upsert(
                                    kind,
                                    &entity_id,
                                    payload,
                                    &assessment,
                                    &mut snapshot,
                                    &origin_map,
                                    &mut tx_batch,
                                    &mut ops_batch,
                                )?;
                                let (applied_ref, persisted_payload) = match staged {
                                    Some((ref_id, canonical)) => {
                                        if kind == EntityKind::Connection
                                            && let (Ok(local_uuid), Ok(origin_uuid)) = (
                                                Uuid::parse_str(&ref_id),
                                                Uuid::parse_str(&entity_id),
                                            )
                                        {
                                            origin_map.insert(local_uuid, origin_uuid);
                                        }
                                        (Some(ref_id), canonical)
                                    }
                                    None => {
                                        // Parent connection not present on this device yet: preserve
                                        // remote state with `local_ref_id = None` so it hydrates
                                        // automatically once the parent connection arrives.
                                        (None, canonicalize_json(payload))
                                    }
                                };
                                let materialized = applied_ref.is_some();
                                let next_state = EntityBaseState {
                                    kind,
                                    entity_id: entity_id.clone(),
                                    local_ref_id: applied_ref,
                                    base_rev_id: Some(remote_rev),
                                    base_hlc: Some(remote_hlc),
                                    base_payload: Some(persisted_payload),
                                    base_deleted: false,
                                    head_rev_id: Some(remote_rev),
                                    head_hlc: Some(remote_hlc),
                                    tombstone_at: None,
                                };
                                tx_batch
                                    .upsert_entity_states
                                    .push(base_to_stored_state(&next_state));
                                entity_states.insert((kind, entity_id.clone()), next_state);
                                if !materialized {
                                    continue;
                                }
                            }
                            EntityOp::Delete => {
                                stage_entity_delete(
                                    kind,
                                    &entity_id,
                                    &snapshot,
                                    &origin_map,
                                    &mut tx_batch,
                                    &mut ops_batch,
                                );
                                let next_state = EntityBaseState {
                                    kind,
                                    entity_id: entity_id.clone(),
                                    local_ref_id: None,
                                    base_rev_id: Some(remote_rev),
                                    base_hlc: Some(remote_hlc),
                                    base_payload: None,
                                    base_deleted: true,
                                    head_rev_id: Some(remote_rev),
                                    head_hlc: Some(remote_hlc),
                                    tombstone_at: Some(now_str.clone()),
                                };
                                tx_batch
                                    .upsert_entity_states
                                    .push(base_to_stored_state(&next_state));
                                entity_states.insert((kind, entity_id.clone()), next_state);
                            }
                        }
                        if needs_merge_commit {
                            binding
                                .pending_merge_parents
                                .insert(entity_state_key(kind, &entity_id), merged_parents);
                        }
                        if let Some(rev) = existing_review
                            && incoming_supersedes_review
                        {
                            tx_batch
                                .delete_pending_review_ids
                                .push(rev.review_id.clone());
                        }
                        auto_merged += 1;
                    } else {
                        let (title, detail) =
                            summarize_entity(kind, &entity_id, local_val, op.payload());
                        let review = PendingSyncReviewItem {
                            review_id: Uuid::new_v4().to_string(),
                            entity_kind: kind,
                            entity_id: entity_id.clone(),
                            title,
                            detail,
                            reason: ReviewReason::SecurityBoundary,
                            warnings: assessment.warnings.clone(),
                            assessment,
                            remote_device_name,
                            remote_hlc,
                            remote_rev_id: remote_rev,
                            local_rev_id: raw_base_state.as_ref().and_then(|s| s.head_rev_id),
                            merged_parents,
                            needs_merge_commit,
                            local_deleted: local_val.is_none(),
                            remote_deleted: op.is_delete(),
                            base_payload: raw_base_state.and_then(|s| s.base_payload),
                            local_payload: local_val.cloned(),
                            remote_payload: op.payload().cloned(),
                            diffs: changed_fields,
                        };
                        let payload_json =
                            serde_json::to_string(&review).map_err(|_| SyncError::Unavailable)?;
                        tx_batch.upsert_pending_reviews.push(StoredPendingReview {
                            review_id: review.review_id,
                            entity_kind: kind.as_str().to_owned(),
                            entity_id: entity_id.clone(),
                            payload_json,
                            created_at: now_str.clone(),
                        });
                    }
                }
                MergeOutcome::NeedsReview {
                    reason,
                    base,
                    local,
                    remote,
                    local_deleted,
                    remote_deleted,
                    diffs,
                    remote_rev,
                    remote_hlc,
                    remote_device_name,
                    local_rev,
                    merged_parents,
                } => {
                    let assessment =
                        assess_security_boundary(kind, local.as_ref(), remote.as_ref(), &diffs);
                    let (title, detail) =
                        summarize_entity(kind, &entity_id, local.as_ref(), remote.as_ref());
                    let needs_merge_commit = merged_parents.len() > 1;
                    let review = PendingSyncReviewItem {
                        review_id: Uuid::new_v4().to_string(),
                        entity_kind: kind,
                        entity_id: entity_id.clone(),
                        title,
                        detail,
                        reason,
                        warnings: assessment.warnings.clone(),
                        assessment,
                        remote_device_name,
                        remote_hlc,
                        remote_rev_id: remote_rev,
                        local_rev_id: local_rev,
                        merged_parents,
                        needs_merge_commit,
                        local_deleted,
                        remote_deleted,
                        base_payload: base,
                        local_payload: local,
                        remote_payload: remote,
                        diffs,
                    };
                    let payload_json =
                        serde_json::to_string(&review).map_err(|_| SyncError::Unavailable)?;
                    tx_batch.upsert_pending_reviews.push(StoredPendingReview {
                        review_id: review.review_id,
                        entity_kind: kind.as_str().to_owned(),
                        entity_id: entity_id.clone(),
                        payload_json,
                        created_at: now_str.clone(),
                    });
                }
            }
        }

        for (batch_id, batch_kind) in &scanned.new_applied_batches {
            tx_batch.applied_batches.push(StoredAppliedBatch {
                batch_id: batch_id.to_string(),
                library_id: binding.library_id.to_string(),
                key_epoch: i64::from(binding.key_epoch),
                kind: batch_kind.clone(),
                applied_at: now_str.clone(),
            });
        }

        if auto_merged > 0 {
            binding.last_auto_merged = auto_merged;
        }
        binding.last_hlc = Some(clock.last());
        let has_pull_commit = !scanned.new_applied_batches.is_empty()
            || !tx_batch.upsert_entity_states.is_empty()
            || !tx_batch.upsert_pending_reviews.is_empty()
            || !tx_batch.delete_pending_review_ids.is_empty()
            || !ops_batch.is_empty()
            || auto_merged > 0;
        if has_pull_commit {
            tx_batch.binding_json =
                Some(serde_json::to_string(&binding).map_err(|_| SyncError::Unavailable)?);
            ops_batch.apply(app)?;
            store
                .apply_sync_transaction(&tx_batch)
                .await
                .map_err(|_| SyncError::Unavailable)?;
            if auto_merged > 0
                && let Some(app_handle) = app
            {
                let _ = app_handle.emit("nodalstudio:sync-auto-merged", auto_merged);
            }
        }

        // 3. PUSH: only non-conflicting entities (never push entities with open pending reviews!).
        snapshot = LocalSnapshot::load(store, app).await?;
        let current_reviews = load_pending_reviews_parsed(
            &store
                .list_sync_pending_reviews()
                .await
                .map_err(|_| SyncError::Unavailable)?,
        );
        let pending_keys: BTreeSet<(EntityKind, String)> = current_reviews
            .iter()
            .map(|r| (r.entity_kind, r.entity_id.clone()))
            .collect();
        let fresh_states: BTreeMap<(EntityKind, String), EntityBaseState> = store
            .list_sync_entity_states()
            .await
            .map_err(|_| SyncError::Unavailable)?
            .iter()
            .filter_map(stored_to_base_state)
            .map(|s| ((s.kind, s.entity_id.clone()), s))
            .collect();
        let fresh_origins = origin_map_from_states(&fresh_states, &snapshot.profiles);
        let fresh_local = snapshot.canonical_entities(binding.scope, &fresh_origins);
        let capped_live_runs = snapshot.capped_live_agent_runs();
        let github_blocked_tasks = snapshot.github_blocked_agent_tasks();

        let outgoing_items = build_outbound_changes(
            &binding,
            &mut clock,
            &fresh_local,
            &fresh_states,
            &pending_keys,
            &capped_live_runs,
            &github_blocked_tasks,
        );

        let mut unabsorbed_delta_count = scanned.unabsorbed_delta_count;
        let mut unabsorbed_delta_bytes = scanned.unabsorbed_delta_bytes;
        let mut oversized_count = 0_usize;

        if !outgoing_items.is_empty() {
            let (chunks, oversized) =
                partition_outbound_batches(&binding, &mut clock, outgoing_items)?;
            oversized_count = oversized.len();

            for chunk in chunks {
                let batch_id = chunk.batch.batch_id;
                let created_hlc = chunk.batch.created_hlc;
                let sealed = seal_delta(&chunk.batch, key.as_ref())?;
                let sealed_len = sealed.len() as u64;
                let file_name =
                    delta_filename(binding.library_id, binding.key_epoch, created_hlc, batch_id);
                let root = catalog.root.clone();
                let path_for_access = binding.path.clone();
                background(move || {
                    let _scope = crate::file_access::access(Path::new(&path_for_access))
                        .map_err(|_| SyncError::InvalidSelection)?;
                    write_immutable_file(&root, &file_name, &sealed)
                })
                .await?;

                unabsorbed_delta_count += 1;
                unabsorbed_delta_bytes += sealed_len;
                let mut next_states = Vec::with_capacity(chunk.items.len());
                for item in chunk.items {
                    if let Some(mk) = item.cleared_merge_key {
                        binding.pending_merge_parents.remove(&mk);
                    }
                    next_states.push(base_to_stored_state(&item.next_state));
                }
                binding.last_hlc = Some(clock.last());
                binding.last_write = Some(Utc::now().to_rfc3339());

                let push_tx = SyncTransactionBatch {
                    binding_json: Some(
                        serde_json::to_string(&binding).map_err(|_| SyncError::Unavailable)?,
                    ),
                    upsert_entity_states: next_states,
                    applied_batches: vec![StoredAppliedBatch {
                        batch_id: batch_id.to_string(),
                        library_id: binding.library_id.to_string(),
                        key_epoch: i64::from(binding.key_epoch),
                        kind: "delta".to_owned(),
                        applied_at: Utc::now().to_rfc3339(),
                    }],
                    ..SyncTransactionBatch::default()
                };
                store
                    .apply_sync_transaction(&push_tx)
                    .await
                    .map_err(|_| SyncError::Unavailable)?;
            }
        }

        // 4. COMPACTION / OPPORTUNISTIC GC: only compact based on UNABSORBED deltas so absorbed
        // files sitting in the 24h GC grace window NEVER trigger repeated compactions.
        if current_reviews.is_empty()
            && (unabsorbed_delta_count >= COMPACT_DELTA_COUNT_THRESHOLD
                || unabsorbed_delta_bytes >= COMPACT_DELTA_BYTES_THRESHOLD)
        {
            let _ = compact_library_internal(store, &mut binding, &mut clock, &key, GC_GRACE_SECS)
                .await;
        } else if let Some(latest_ckpt_id) = binding.last_checkpoint_id
            && (!binding.last_checkpoint_absorbed_batches.is_empty()
                || !binding.last_checkpoint_absorbed_checkpoints.is_empty()
                || !catalog.conflict_copies.is_empty())
        {
            let gc_path = binding.path.clone();
            let gc_lib = binding.library_id;
            let gc_epoch = binding.key_epoch;
            let gc_batches = binding.last_checkpoint_absorbed_batches.clone();
            let gc_ckpts = binding.last_checkpoint_absorbed_checkpoints.clone();
            let _ = background(move || {
                let path = Path::new(&gc_path);
                let _scope =
                    crate::file_access::access(path).map_err(|_| SyncError::InvalidSelection)?;
                gc_absorbed_files(
                    &catalog,
                    gc_lib,
                    gc_epoch,
                    latest_ckpt_id,
                    &gc_batches,
                    &gc_ckpts,
                    GC_GRACE_SECS,
                );
                Ok(())
            })
            .await;
        }

        Ok(CycleSuccess {
            waiting_downloads: 0,
            ignored_corrupt_files: scanned.ignored_corrupt_files,
            has_more_files: scanned.has_more_files,
            absorbed_conflict_copies: scanned.absorbed_conflict_copies,
            oversized_count,
        })
    }
    .await;

    // Refresh final status cleanly from persisted DB state.
    let final_snapshot = LocalSnapshot::load(store, app).await?;
    let final_binding = load_binding(store).await?.unwrap_or(binding);
    let final_reviews = load_pending_reviews_parsed(
        &store
            .list_sync_pending_reviews()
            .await
            .map_err(|_| SyncError::Unavailable)?,
    );
    let (conflicts, security) = count_pending_by_reason(&final_reviews);
    status = FolderStatus::from_binding(&final_binding);
    status.local_counts = final_snapshot.local_counts();
    status.pending = final_reviews.len();
    status.conflict_count = conflicts;
    status.security_count = security;
    status.pending_id = pending_id_for_reviews(&final_reviews)?;
    let (has_more_files, absorbed_conflict_copies) = match cycle_result {
        Ok(success) => {
            status.waiting_downloads = success.waiting_downloads;
            status.ignored_corrupt_files = success.ignored_corrupt_files;
            status.queued = success.oversized_count;
            status.problem = if success.waiting_downloads > 0 {
                Some(SyncError::FolderWaiting)
            } else if success.oversized_count > 0 {
                Some(SyncError::TooLarge)
            } else {
                None
            };
            status.last_check = Some(Utc::now().to_rfc3339());
            (success.has_more_files, success.absorbed_conflict_copies)
        }
        Err(err) => {
            status.problem = Some(err);
            status.last_check = prev_last_check;
            (false, BTreeSet::new())
        }
    };
    *runtime.status.write().await = status.clone();
    Ok(SyncCycleOutcome {
        status,
        has_more_files,
        absorbed_conflict_copies,
    })
}

async fn compact_library_internal(
    store: &LocalSnapshotStore,
    binding: &mut FolderBinding,
    clock: &mut HlcClock,
    key: &LibraryKey,
    gc_grace_secs: u64,
) -> Result<Uuid, SyncError> {
    let all_states: Vec<EntityBaseState> = store
        .list_sync_entity_states()
        .await
        .map_err(|_| SyncError::Unavailable)?
        .iter()
        .filter_map(stored_to_base_state)
        .collect();
    let applied = store
        .list_sync_applied_batches_for_epoch(
            &binding.library_id.to_string(),
            i64::from(binding.key_epoch),
        )
        .await
        .map_err(|_| SyncError::Unavailable)?;
    let mut absorbed_batches = binding.last_checkpoint_absorbed_batches.clone();
    let mut absorbed_checkpoints = binding.last_checkpoint_absorbed_checkpoints.clone();
    for row in &applied {
        if let Ok(id) = Uuid::parse_str(&row.batch_id) {
            if row.kind == "checkpoint" {
                absorbed_checkpoints.insert(id);
            } else {
                absorbed_batches.insert(id);
            }
        }
    }

    let ckpt_id = Uuid::new_v4();
    let created_hlc = clock.now_tick();
    let entities = build_checkpoint_entities(binding, &all_states, created_hlc);
    let checkpoint = Checkpoint {
        library_id: binding.library_id,
        key_epoch: binding.key_epoch,
        checkpoint_id: ckpt_id,
        created_hlc,
        device_id: binding.device_id,
        device_name: binding.device_name.clone(),
        entities,
        absorbed_batches: absorbed_batches.clone(),
        absorbed_checkpoints: absorbed_checkpoints.clone(),
    };
    let sealed = seal_checkpoint(&checkpoint, key.as_ref())?;
    let file_name =
        checkpoint_filename(binding.library_id, binding.key_epoch, created_hlc, ckpt_id);
    let path_owned = binding.path.clone();
    let lib_id = binding.library_id;
    let epoch = binding.key_epoch;
    let gc_batches = absorbed_batches.clone();
    let gc_ckpts = absorbed_checkpoints.clone();
    background(move || {
        let path = Path::new(&path_owned);
        let _scope = crate::file_access::access(path).map_err(|_| SyncError::InvalidSelection)?;
        let catalog = scan_directory(path)?;
        write_immutable_file(&catalog.root, &file_name, &sealed)?;
        gc_absorbed_files(
            &catalog,
            lib_id,
            epoch,
            ckpt_id,
            &gc_batches,
            &gc_ckpts,
            gc_grace_secs,
        );
        Ok(())
    })
    .await?;

    binding.last_hlc = Some(clock.last());
    binding.last_checkpoint_id = Some(ckpt_id);
    binding.last_checkpoint_absorbed_batches = absorbed_batches;
    binding.last_checkpoint_absorbed_checkpoints = absorbed_checkpoints;
    let tx = SyncTransactionBatch {
        binding_json: Some(serde_json::to_string(binding).map_err(|_| SyncError::Unavailable)?),
        applied_batches: vec![StoredAppliedBatch {
            batch_id: ckpt_id.to_string(),
            library_id: binding.library_id.to_string(),
            key_epoch: i64::from(binding.key_epoch),
            kind: "checkpoint".to_owned(),
            applied_at: Utc::now().to_rfc3339(),
        }],
        ..SyncTransactionBatch::default()
    };
    store
        .apply_sync_transaction(&tx)
        .await
        .map_err(|_| SyncError::Unavailable)?;
    Ok(ckpt_id)
}

pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(10));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            if !crate::purchase::can_use_paid_features(
                &app.state::<crate::purchase::PurchaseState>(),
            ) {
                continue;
            }
            let runtime = app.state::<FolderRuntime>();
            let Ok(_operation) = runtime.gate.try_lock() else {
                continue;
            };
            let _ = sync_cycle(&runtime, &app.state::<AppState>().store, Some(&app)).await;
        }
    });
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderInspection {
    pub libraries: BTreeSet<Uuid>,
    pub legacy_libraries: Vec<Uuid>,
}

#[tauri::command]
pub async fn inspect_connection_folder(
    folder: String,
    app: State<'_, AppState>,
) -> Result<FolderInspection, SyncError> {
    require_online(&app.store).await?;
    background(move || {
        let path = Path::new(&folder);
        let _scope = connection_sync_access(path, SelectionKind::ConnectionSyncFolder)
            .map_err(|_| SyncError::InvalidSelection)?;
        let catalog = scan_directory(path)?;
        if !catalog.evicted_paths.is_empty() {
            trigger_icloud_downloads(&catalog.evicted_paths);
        }
        Ok(FolderInspection {
            libraries: catalog.libraries,
            legacy_libraries: catalog.legacy_libraries.into_iter().collect(),
        })
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupInput {
    pub folder: String,
    pub provider: FolderProvider,
    pub library: Option<Uuid>,
    pub passphrase: String,
    #[serde(default)]
    pub scope: Option<SyncScope>,
    #[serde(default)]
    pub conflict_strategy: Option<SyncConflictStrategy>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderPreview {
    pub token: String,
    pub rows: Vec<PreviewRow>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_rows: Vec<ExtraPreviewRow>,
    pub outgoing: usize,
    pub creates_library: bool,
    pub deferred_incoming: bool,
}

type SelectedManifest = (LibraryManifest, Option<Zeroizing<Vec<u8>>>);

fn select_or_create_manifest(
    catalog: &FolderCatalog,
    library: Option<Uuid>,
    passphrase: &str,
    create_manifest: bool,
) -> Result<SelectedManifest, SyncError> {
    if let Some(id) = library {
        let entry = catalog
            .latest_manifest(id)
            .ok_or(SyncError::FolderChanged)?;
        if entry.evicted {
            trigger_icloud_downloads(&catalog.evicted_paths);
            return Err(SyncError::FolderWaiting);
        }
        let bytes = read_bounded(&entry.path, MAX_MANIFEST_BYTES)?;
        let manifest = open_manifest_verified(
            &bytes,
            passphrase,
            id,
            entry.key_epoch,
            entry.manifest_revision,
        )?;
        Ok((manifest, None))
    } else {
        if !catalog.libraries.is_empty() {
            return Err(SyncError::ChooseLibrary);
        }
        if !catalog.legacy_libraries.is_empty() {
            return Err(SyncError::LegacyUpgradeRequired);
        }
        let mut key = [0_u8; 32];
        SystemRandom::new()
            .fill(&mut key)
            .map_err(|_| SyncError::Unavailable)?;
        let manifest = LibraryManifest {
            library_id: Uuid::new_v4(),
            manifest_revision: 1,
            key_epoch: 1,
            current_key: key,
            rotated_at: Utc::now().to_rfc3339(),
        };
        let sealed = if create_manifest {
            Some(Zeroizing::new(seal_manifest(&manifest, passphrase)?))
        } else {
            Some(Zeroizing::new(Vec::new()))
        };
        Ok((manifest, sealed))
    }
}

fn build_setup_preview_rows(
    changes: &[EntityChange],
    scope: SyncScope,
) -> (Vec<PreviewRow>, Vec<ExtraPreviewRow>) {
    let mut rows = Vec::new();
    let mut extra_rows = Vec::new();
    let mut grouped: BTreeMap<(u8, EntityKind, String), Vec<EntityChange>> = BTreeMap::new();
    for change in changes {
        if !entity_enabled(change.kind, &change.entity_id, scope) {
            continue;
        }
        grouped
            .entry((
                entity_kind_priority(change.kind),
                change.kind,
                change.entity_id.clone(),
            ))
            .or_default()
            .push(change.clone());
    }
    for ((_, kind, entity_id), entity_changes) in grouped {
        let Some(primary) = select_entity_heads(&entity_changes).into_iter().next() else {
            continue;
        };
        let EntityOp::Upsert { payload } = &primary.op else {
            continue;
        };
        match kind {
            EntityKind::Connection => {
                if let Ok(conn) = serde_json::from_value::<PortableConnection>(payload.clone()) {
                    rows.push(PreviewRow {
                        connection: conn,
                        action: MergeAction::Add,
                        existing: None,
                    });
                }
            }
            EntityKind::SshHost => {
                let (title, detail) = summarize_entity(kind, &entity_id, None, Some(payload));
                extra_rows.push(ExtraPreviewRow {
                    kind: ExtraKind::SshHost,
                    title,
                    detail,
                    action: MergeAction::Add,
                });
            }
            EntityKind::ModelView => {
                let (title, detail) = summarize_entity(kind, &entity_id, None, Some(payload));
                extra_rows.push(ExtraPreviewRow {
                    kind: ExtraKind::ModelView,
                    title,
                    detail,
                    action: MergeAction::Add,
                });
            }
            EntityKind::ModelRelationship => {
                let (title, detail) = summarize_entity(kind, &entity_id, None, Some(payload));
                extra_rows.push(ExtraPreviewRow {
                    kind: ExtraKind::ModelRelationship,
                    title,
                    detail,
                    action: MergeAction::Add,
                });
            }
            EntityKind::WorkspaceRecord => {
                let (title, detail) = summarize_entity(kind, &entity_id, None, Some(payload));
                extra_rows.push(ExtraPreviewRow {
                    kind: ExtraKind::WorkspaceRecord,
                    title,
                    detail,
                    action: MergeAction::Add,
                });
            }
            EntityKind::SshTag => {}
        }
    }
    (rows, extra_rows)
}

#[allow(clippy::too_many_arguments)]
fn setup_preview_token(
    folder: &str,
    provider: FolderProvider,
    library: Option<Uuid>,
    scope: SyncScope,
    strategy: SyncConflictStrategy,
    catalog: &FolderCatalog,
    manifest: &LibraryManifest,
    creates_library: bool,
) -> Result<String, SyncError> {
    let ckpt_ids: Vec<Uuid> = catalog
        .epoch_checkpoints(manifest.library_id, manifest.key_epoch)
        .into_iter()
        .map(|c| c.id)
        .collect();
    let delta_ids: Vec<Uuid> = catalog
        .epoch_deltas(manifest.library_id, manifest.key_epoch)
        .into_iter()
        .map(|d| d.id)
        .collect();
    hash_json(&(
        folder,
        provider,
        library,
        scope,
        strategy,
        &catalog.libraries,
        creates_library,
        manifest.key_epoch,
        manifest.manifest_revision,
        ckpt_ids,
        delta_ids,
    ))
}

#[tauri::command]
pub async fn preview_connection_folder_setup(
    input: SetupInput,
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderPreview, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    require_online(&app.store).await?;
    let previous_binding = load_binding(&app.store).await?;
    let scope = input
        .scope
        .or_else(|| previous_binding.as_ref().map(|b| b.scope))
        .unwrap_or(*runtime.default_scope.read().await);
    let strategy = input
        .conflict_strategy
        .or_else(|| previous_binding.as_ref().map(|b| b.conflict_strategy))
        .unwrap_or(*runtime.default_conflict_strategy.read().await);
    let snapshot = LocalSnapshot::load(&app.store, Some(&app_handle)).await?;
    let outgoing = snapshot.canonical_entities(scope, &BTreeMap::new()).len();
    let passphrase = Zeroizing::new(input.passphrase);
    let folder = input.folder;
    let provider = input.provider;
    let library = input.library;

    background(move || {
        validate_passphrase(&passphrase)?;
        let path = Path::new(&folder);
        let _scope = connection_sync_access(path, SelectionKind::ConnectionSyncFolder)
            .map_err(|_| SyncError::InvalidSelection)?;
        let catalog = scan_directory(path)?;
        let (manifest, new_manifest) =
            select_or_create_manifest(&catalog, library, &passphrase, false)?;
        let creates_library = new_manifest.is_some();
        let (rows, extra_rows) = if creates_library {
            (Vec::new(), Vec::new())
        } else {
            let (_cat, scanned) = scan_remote_folder(
                path,
                manifest.library_id,
                manifest.key_epoch,
                manifest.manifest_revision,
                &catalog.libraries,
                &manifest.current_key,
                &BTreeSet::new(),
                &BTreeSet::new(),
                &BTreeSet::new(),
            )?;
            if scanned.waiting_downloads > 0 {
                return Err(SyncError::FolderWaiting);
            }
            build_setup_preview_rows(&scanned.changes, scope)
        };
        let token = setup_preview_token(
            &folder,
            provider,
            library,
            scope,
            strategy,
            &catalog,
            &manifest,
            creates_library,
        )?;
        Ok(FolderPreview {
            token,
            rows,
            extra_rows,
            outgoing,
            creates_library,
            deferred_incoming: false,
        })
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_lines)]
pub async fn enable_connection_folder(
    input: SetupInput,
    token: String,
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderStatus, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    require_online(&app.store).await?;
    let previous_binding = load_binding(&app.store).await?;
    let scope = input
        .scope
        .or_else(|| previous_binding.as_ref().map(|b| b.scope))
        .unwrap_or(*runtime.default_scope.read().await);
    let strategy = input
        .conflict_strategy
        .or_else(|| previous_binding.as_ref().map(|b| b.conflict_strategy))
        .unwrap_or(*runtime.default_conflict_strategy.read().await);
    let passphrase = Zeroizing::new(input.passphrase);
    let folder = input.folder.clone();
    let provider = input.provider;
    let library = input.library;

    let (binding, key) = background(move || {
        validate_passphrase(&passphrase)?;
        let path = Path::new(&folder);
        let _scope = connection_sync_access(path, SelectionKind::ConnectionSyncFolder)
            .map_err(|_| SyncError::InvalidSelection)?;
        let catalog = scan_directory(path)?;
        let (manifest, new_manifest) =
            select_or_create_manifest(&catalog, library, &passphrase, true)?;
        let creates_library = new_manifest.is_some();
        let expected_token = setup_preview_token(
            &folder,
            provider,
            library,
            scope,
            strategy,
            &catalog,
            &manifest,
            creates_library,
        )?;
        if expected_token != token {
            return Err(SyncError::StalePreview);
        }
        crate::file_access::remember(path).map_err(|_| SyncError::InvalidSelection)?;

        if let Some(sealed_manifest) = new_manifest {
            match fs::create_dir(&catalog.root) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(SyncError::CannotWrite),
            }
            let recheck = scan_directory(path)?;
            if !recheck.libraries.is_empty() {
                return Err(SyncError::StalePreview);
            }
            if !recheck.legacy_libraries.is_empty() {
                return Err(SyncError::LegacyUpgradeRequired);
            }
            let file_name = manifest_filename(
                manifest.library_id,
                manifest.key_epoch,
                manifest.manifest_revision,
            );
            write_immutable_file(&recheck.root, &file_name, &sealed_manifest)?;
        }

        let mut new_binding = FolderBinding::new(
            folder,
            provider,
            manifest.library_id,
            manifest.key_epoch,
            manifest.manifest_revision,
            scope,
            strategy,
        );
        new_binding.known_libraries.extend(catalog.libraries);
        keyring_entry(new_binding.unlock_slot)?
            .set_secret(&manifest.current_key)
            .map_err(|_| SyncError::Locked)?;
        let key = Arc::new(Zeroizing::new(manifest.current_key));
        Ok((new_binding, key))
    })
    .await?;

    let switching_library = previous_binding
        .as_ref()
        .is_some_and(|prev| prev.library_id != binding.library_id);
    if switching_library {
        app.store
            .clear_sync_folder_state()
            .await
            .map_err(|_| SyncError::Unavailable)?;
    }
    let binding_json = serde_json::to_string(&binding).map_err(|_| SyncError::Unavailable)?;
    if let Err(err) = app.store.save_sync_folder_binding(&binding_json).await {
        let slot = binding.unlock_slot;
        let _ = background(move || delete_unlock_key(slot)).await;
        let _ = err;
        return Err(SyncError::Unavailable);
    }

    *runtime.default_scope.write().await = binding.scope;
    *runtime.default_conflict_strategy.write().await = binding.conflict_strategy;
    *runtime.key.write().await = Some((binding.unlock_slot, binding.key_epoch, key));
    if let Some(prev) = previous_binding
        && prev.unlock_slot != binding.unlock_slot
    {
        let prev_slot = prev.unlock_slot;
        let _ = background(move || delete_unlock_key(prev_slot)).await;
    }

    sync_cycle(&runtime, &app.store, Some(&app_handle)).await
}

#[tauri::command]
pub async fn get_connection_folder_status(
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderStatus, SyncError> {
    let snapshot = LocalSnapshot::load(&app.store, Some(&app_handle)).await?;
    let binding = load_binding(&app.store).await?;
    let reviews = load_pending_reviews_parsed(
        &app.store
            .list_sync_pending_reviews()
            .await
            .map_err(|_| SyncError::Unavailable)?,
    );
    let (conflicts, security) = count_pending_by_reason(&reviews);
    let mut status = runtime.status.read().await.clone();
    if let Some(bound) = &binding {
        if status.folder.is_none() || status.library != Some(bound.library_id) {
            status = FolderStatus::from_binding(bound);
        }
        status.paused = bound.paused;
        status.scope = bound.scope;
        status.conflict_strategy = bound.conflict_strategy;
        status.key_epoch = Some(bound.key_epoch);
        status.device_name = Some(bound.device_name.clone());
        status.last_auto_merged = bound.last_auto_merged;
    } else if let Some(legacy) = load_legacy_binding(&app.store).await? {
        status = FolderStatus::from_legacy_binding(&legacy);
    } else {
        status = FolderStatus {
            scope: *runtime.default_scope.read().await,
            conflict_strategy: *runtime.default_conflict_strategy.read().await,
            ..FolderStatus::default()
        };
    }
    status.pending = reviews.len();
    status.conflict_count = conflicts;
    status.security_count = security;
    status.pending_id = pending_id_for_reviews(&reviews)?;
    status.local_counts = snapshot.local_counts();
    Ok(status)
}

#[tauri::command]
pub async fn check_connection_folder(
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderStatus, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    sync_cycle(&runtime, &app.store, Some(&app_handle)).await
}

#[tauri::command]
pub async fn set_connection_folder_paused(
    paused: bool,
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderStatus, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    let Some(mut binding) = load_binding(&app.store).await? else {
        return Err(SyncError::InvalidSelection);
    };
    binding.paused = paused;
    let json = serde_json::to_string(&binding).map_err(|_| SyncError::Unavailable)?;
    app.store
        .save_sync_folder_binding(&json)
        .await
        .map_err(|_| SyncError::Unavailable)?;
    if !paused {
        return sync_cycle(&runtime, &app.store, Some(&app_handle)).await;
    }
    let mut status = runtime.status.write().await;
    if status.library != Some(binding.library_id) {
        *status = FolderStatus::from_binding(&binding);
    }
    status.paused = paused;
    status.problem = None;
    Ok(status.clone())
}

#[tauri::command]
pub async fn set_connection_folder_scope(
    scope: SyncScope,
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderStatus, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    *runtime.default_scope.write().await = scope;
    let Some(mut binding) = load_binding(&app.store).await? else {
        let snapshot = LocalSnapshot::load(&app.store, Some(&app_handle)).await?;
        let mut status = runtime.status.write().await;
        status.scope = scope;
        status.local_counts = snapshot.local_counts();
        return Ok(status.clone());
    };
    binding.scope = scope;
    let json = serde_json::to_string(&binding).map_err(|_| SyncError::Unavailable)?;
    app.store
        .save_sync_folder_binding(&json)
        .await
        .map_err(|_| SyncError::Unavailable)?;
    if !binding.paused {
        return sync_cycle(&runtime, &app.store, Some(&app_handle)).await;
    }
    let mut status = runtime.status.write().await;
    status.scope = scope;
    Ok(status.clone())
}

#[tauri::command]
pub async fn set_connection_folder_conflict_strategy(
    strategy: SyncConflictStrategy,
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderStatus, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    *runtime.default_conflict_strategy.write().await = strategy;
    let Some(mut binding) = load_binding(&app.store).await? else {
        let snapshot = LocalSnapshot::load(&app.store, Some(&app_handle)).await?;
        let mut status = runtime.status.write().await;
        status.conflict_strategy = strategy;
        status.local_counts = snapshot.local_counts();
        return Ok(status.clone());
    };
    binding.conflict_strategy = strategy;
    let json = serde_json::to_string(&binding).map_err(|_| SyncError::Unavailable)?;
    app.store
        .save_sync_folder_binding(&json)
        .await
        .map_err(|_| SyncError::Unavailable)?;
    if !binding.paused {
        return sync_cycle(&runtime, &app.store, Some(&app_handle)).await;
    }
    let mut status = runtime.status.write().await;
    status.conflict_strategy = strategy;
    Ok(status.clone())
}

#[tauri::command]
pub async fn list_sync_pending_reviews(
    app: State<'_, AppState>,
) -> Result<Vec<PendingSyncReviewItem>, SyncError> {
    let rows = app
        .store
        .list_sync_pending_reviews()
        .await
        .map_err(|_| SyncError::Unavailable)?;
    Ok(load_pending_reviews_parsed(&rows))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReviewResolution {
    pub review_id: String,
    pub decision: ReviewDecision,
}

#[tauri::command]
pub async fn resolve_sync_pending_reviews(
    resolutions: Vec<SyncReviewResolution>,
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderStatus, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    resolve_sync_pending_reviews_locked(resolutions, Some(&app_handle), &app.store, &runtime).await
}

#[allow(clippy::too_many_lines)]
async fn resolve_sync_pending_reviews_locked(
    resolutions: Vec<SyncReviewResolution>,
    app_handle: Option<&AppHandle>,
    store: &LocalSnapshotStore,
    runtime: &FolderRuntime,
) -> Result<FolderStatus, SyncError> {
    let Some(mut binding) = load_binding(store).await? else {
        return Err(SyncError::InvalidSelection);
    };
    if binding.paused {
        return Err(SyncError::Paused);
    }
    let stored_reviews = store
        .list_sync_pending_reviews()
        .await
        .map_err(|_| SyncError::Unavailable)?;
    let all_reviews = load_pending_reviews_parsed(&stored_reviews);
    let mut snapshot = LocalSnapshot::load(store, app_handle).await?;
    let stored_states = store
        .list_sync_entity_states()
        .await
        .map_err(|_| SyncError::Unavailable)?;
    let entity_states: BTreeMap<(EntityKind, String), EntityBaseState> = stored_states
        .iter()
        .filter_map(stored_to_base_state)
        .map(|s| ((s.kind, s.entity_id.clone()), s))
        .collect();
    let mut origin_map = origin_map_from_states(&entity_states, &snapshot.profiles);
    let current_local = snapshot.canonical_entities(binding.scope, &origin_map);
    let github_blocked_local = snapshot.github_blocked_agent_tasks();

    // Pair and sort resolutions so parent Connections are resolved before child Views/Relationships.
    let mut ordered: Vec<(u8, SyncReviewResolution, &PendingSyncReviewItem)> = resolutions
        .into_iter()
        .filter_map(|res| {
            let review = all_reviews.iter().find(|r| r.review_id == res.review_id)?;
            Some((entity_kind_priority(review.entity_kind), res, review))
        })
        .collect();
    ordered.sort_by_key(|(prio, _, _)| *prio);

    let mut tx_batch = SyncTransactionBatch::default();
    let mut ops_batch = OpsCatalogMutations::default();
    let now_str = Utc::now().to_rfc3339();

    for (_, resolution, review) in ordered {
        let key = entity_state_key(review.entity_kind, &review.entity_id);
        let prev_state = entity_states.get(&(review.entity_kind, review.entity_id.clone()));

        if review.entity_kind == EntityKind::WorkspaceRecord
            && github_blocked_local.contains(&review.entity_id)
        {
            let next_state = EntityBaseState {
                kind: review.entity_kind,
                entity_id: review.entity_id.clone(),
                local_ref_id: prev_state.and_then(|s| s.local_ref_id.clone()),
                base_rev_id: Some(review.remote_rev_id),
                base_hlc: Some(review.remote_hlc),
                base_payload: if review.remote_deleted {
                    None
                } else {
                    review.remote_payload.as_ref().map(canonicalize_json)
                },
                base_deleted: review.remote_deleted,
                head_rev_id: Some(review.remote_rev_id),
                head_hlc: Some(review.remote_hlc),
                tombstone_at: review.remote_deleted.then(|| now_str.clone()),
            };
            tx_batch
                .upsert_entity_states
                .push(base_to_stored_state(&next_state));
            binding.pending_merge_parents.remove(&key);
            tx_batch
                .delete_pending_review_ids
                .push(review.review_id.clone());
            continue;
        }

        match resolution.decision {
            ReviewDecision::KeepLocal => {
                // Keep local state intact, advance base to remote_rev and schedule 2-parent merge commit.
                let next_state = EntityBaseState {
                    kind: review.entity_kind,
                    entity_id: review.entity_id.clone(),
                    local_ref_id: prev_state.and_then(|s| s.local_ref_id.clone()),
                    base_rev_id: Some(review.remote_rev_id),
                    base_hlc: Some(review.remote_hlc),
                    base_payload: review.remote_payload.clone(),
                    base_deleted: review.remote_deleted,
                    head_rev_id: review.local_rev_id.or(Some(review.remote_rev_id)),
                    head_hlc: Some(review.remote_hlc),
                    tombstone_at: review.local_deleted.then(|| now_str.clone()),
                };
                tx_batch
                    .upsert_entity_states
                    .push(base_to_stored_state(&next_state));
                binding
                    .pending_merge_parents
                    .insert(key, review.merged_parents.clone());
            }
            ReviewDecision::KeepRemote => {
                if review.remote_deleted {
                    stage_entity_delete(
                        review.entity_kind,
                        &review.entity_id,
                        &snapshot,
                        &origin_map,
                        &mut tx_batch,
                        &mut ops_batch,
                    );
                    let next_state = EntityBaseState {
                        kind: review.entity_kind,
                        entity_id: review.entity_id.clone(),
                        local_ref_id: None,
                        base_rev_id: Some(review.remote_rev_id),
                        base_hlc: Some(review.remote_hlc),
                        base_payload: None,
                        base_deleted: true,
                        head_rev_id: Some(review.remote_rev_id),
                        head_hlc: Some(review.remote_hlc),
                        tombstone_at: Some(now_str.clone()),
                    };
                    tx_batch
                        .upsert_entity_states
                        .push(base_to_stored_state(&next_state));
                } else if let Some(remote_payload) = &review.remote_payload {
                    // Re-evaluate security boundary against CURRENT local state (never trust stale snapshot alone).
                    let fresh_local_val = current_local
                        .get(&(review.entity_kind, review.entity_id.clone()))
                        .map(|(_, v)| v);
                    let effective_assessment = assess_security_boundary(
                        review.entity_kind,
                        fresh_local_val,
                        Some(remote_payload),
                        &review.diffs,
                    )
                    .merge_conservative(&review.assessment);

                    let staged = stage_entity_upsert(
                        review.entity_kind,
                        &review.entity_id,
                        remote_payload,
                        &effective_assessment,
                        &mut snapshot,
                        &origin_map,
                        &mut tx_batch,
                        &mut ops_batch,
                    )?;
                    let (applied_ref, persisted_payload) = match staged {
                        Some((ref_id, canonical)) => {
                            if review.entity_kind == EntityKind::Connection
                                && let (Ok(local_uuid), Ok(origin_uuid)) =
                                    (Uuid::parse_str(&ref_id), Uuid::parse_str(&review.entity_id))
                            {
                                origin_map.insert(local_uuid, origin_uuid);
                            }
                            (Some(ref_id), canonical)
                        }
                        None => (None, canonicalize_json(remote_payload)),
                    };
                    let next_state = EntityBaseState {
                        kind: review.entity_kind,
                        entity_id: review.entity_id.clone(),
                        local_ref_id: applied_ref,
                        base_rev_id: Some(review.remote_rev_id),
                        base_hlc: Some(review.remote_hlc),
                        base_payload: Some(persisted_payload),
                        base_deleted: false,
                        head_rev_id: Some(review.remote_rev_id),
                        head_hlc: Some(review.remote_hlc),
                        tombstone_at: None,
                    };
                    tx_batch
                        .upsert_entity_states
                        .push(base_to_stored_state(&next_state));
                }
                if review.needs_merge_commit || review.merged_parents.len() > 1 {
                    binding
                        .pending_merge_parents
                        .insert(key, review.merged_parents.clone());
                }
            }
            ReviewDecision::KeepBoth => {
                if review.local_deleted
                    || review.remote_deleted
                    || review.entity_kind == EntityKind::ModelRelationship
                    || is_global_note_alias_entity(review.entity_kind, &review.entity_id)
                {
                    return Err(SyncError::InvalidSelection);
                }
                if let Some(remote_payload) = &review.remote_payload
                    && let Some((copy_id, copy_payload)) =
                        if is_global_note_entity(review.entity_kind, &review.entity_id) {
                            let local = current_local
                                .get(&(review.entity_kind, review.entity_id.clone()))
                                .map(|(_, payload)| payload)
                                .or(review.local_payload.as_ref());
                            merge_global_note_versions(local, remote_payload)
                                .map(|payload| (review.entity_id.clone(), payload))
                        } else {
                            build_keep_both_copy(
                                review.entity_kind,
                                remote_payload,
                                &review.remote_device_name,
                            )
                        }
                {
                    let strict_new_assessment = SecurityAssessment {
                        action: SecurityAction::AutoApplySafe,
                        warnings: Vec::new(),
                        require_connection_rebinding: review.entity_kind == EntityKind::Connection,
                        clear_ssh_credentials: review.entity_kind == EntityKind::SshHost,
                        disable_ssh_auto_connect: review.entity_kind == EntityKind::SshHost,
                        clear_agent_confirmed_host: review.entity_kind
                            == EntityKind::WorkspaceRecord,
                    };
                    let _ = stage_entity_upsert(
                        review.entity_kind,
                        &copy_id,
                        &copy_payload,
                        &strict_new_assessment,
                        &mut snapshot,
                        &origin_map,
                        &mut tx_batch,
                        &mut ops_batch,
                    )?;
                }
                // Converge original entity's DAG on the local version so the branch settles cleanly.
                let next_state = EntityBaseState {
                    kind: review.entity_kind,
                    entity_id: review.entity_id.clone(),
                    local_ref_id: prev_state.and_then(|s| s.local_ref_id.clone()),
                    base_rev_id: Some(review.remote_rev_id),
                    base_hlc: Some(review.remote_hlc),
                    base_payload: review.remote_payload.clone(),
                    base_deleted: review.remote_deleted,
                    head_rev_id: review.local_rev_id.or(Some(review.remote_rev_id)),
                    head_hlc: Some(review.remote_hlc),
                    tombstone_at: review.local_deleted.then(|| now_str.clone()),
                };
                tx_batch
                    .upsert_entity_states
                    .push(base_to_stored_state(&next_state));
                binding
                    .pending_merge_parents
                    .insert(key, review.merged_parents.clone());
            }
        }
        tx_batch
            .delete_pending_review_ids
            .push(review.review_id.clone());
    }

    tx_batch.binding_json =
        Some(serde_json::to_string(&binding).map_err(|_| SyncError::Unavailable)?);
    ops_batch.apply(app_handle)?;
    store
        .apply_sync_transaction(&tx_batch)
        .await
        .map_err(|_| SyncError::Unavailable)?;

    sync_cycle(runtime, store, app_handle).await
}

fn merge_global_note_versions(
    local: Option<&serde_json::Value>,
    remote: &serde_json::Value,
) -> Option<serde_json::Value> {
    let remote_text = remote.pointer("/payload/markdown")?.as_str()?;
    let local_text = local
        .and_then(|value| value.pointer("/payload/markdown"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let markdown = if local_text.trim().is_empty() {
        remote_text.to_owned()
    } else if remote_text.trim().is_empty() || local_text == remote_text {
        local_text.to_owned()
    } else {
        format!("{local_text}\n\n---\n\n{remote_text}")
    };
    let mut merged = remote.clone();
    if let Some(object) = merged.as_object_mut() {
        object.insert(
            "status".into(),
            serde_json::Value::String("open".to_owned()),
        );
    }
    *merged.pointer_mut("/payload/markdown")? = serde_json::Value::String(markdown);
    if let Some(number) = local.and_then(|value| value.pointer("/payload/number")) {
        merged
            .pointer_mut("/payload")?
            .as_object_mut()?
            .insert("number".into(), number.clone());
    }
    Some(merged)
}

/// Compatibility preview command summarizing current pending review items.
#[tauri::command]
pub async fn preview_connection_folder_updates(
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderPreview, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    let rows = app
        .store
        .list_sync_pending_reviews()
        .await
        .map_err(|_| SyncError::Unavailable)?;
    let reviews = load_pending_reviews_parsed(&rows);
    let token = pending_id_for_reviews(&reviews)?.unwrap_or_default();
    let mut conn_rows = Vec::new();
    let mut extra_rows = Vec::new();
    for item in &reviews {
        let action = match item.reason {
            ReviewReason::Conflict => MergeAction::Conflict,
            ReviewReason::SecurityBoundary => MergeAction::Update,
        };
        if item.entity_kind == EntityKind::Connection {
            if let Some(remote) = &item.remote_payload
                && let Ok(conn) = serde_json::from_value::<PortableConnection>(remote.clone())
            {
                let existing = item
                    .local_payload
                    .as_ref()
                    .and_then(|v| serde_json::from_value::<PortableConnection>(v.clone()).ok());
                conn_rows.push(PreviewRow {
                    connection: conn,
                    action,
                    existing,
                });
            }
        } else {
            let kind = match item.entity_kind {
                EntityKind::SshHost | EntityKind::SshTag => ExtraKind::SshHost,
                EntityKind::ModelView => ExtraKind::ModelView,
                EntityKind::ModelRelationship => ExtraKind::ModelRelationship,
                EntityKind::WorkspaceRecord | EntityKind::Connection => ExtraKind::WorkspaceRecord,
            };
            extra_rows.push(ExtraPreviewRow {
                kind,
                title: item.title.clone(),
                detail: item.detail.clone(),
                action,
            });
        }
    }
    Ok(FolderPreview {
        token,
        rows: conn_rows,
        extra_rows,
        outgoing: 0,
        creates_library: false,
        deferred_incoming: false,
    })
}

/// Compatibility bulk-apply command applying the binding's default conflict strategy ONLY to
/// non-security conflict items. Security-boundary items are never bulk-approved here and MUST
/// be explicitly reviewed per item via `resolve_sync_pending_reviews`.
#[tauri::command]
pub async fn apply_connection_folder_updates(
    token: String,
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderStatus, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    apply_connection_folder_updates_locked(&token, Some(&app_handle), &app.store, &runtime).await
}

async fn apply_connection_folder_updates_locked(
    token: &str,
    app_handle: Option<&AppHandle>,
    store: &LocalSnapshotStore,
    runtime: &FolderRuntime,
) -> Result<FolderStatus, SyncError> {
    let Some(binding) = load_binding(store).await? else {
        return Err(SyncError::InvalidSelection);
    };
    let rows = store
        .list_sync_pending_reviews()
        .await
        .map_err(|_| SyncError::Unavailable)?;
    let reviews = load_pending_reviews_parsed(&rows);
    let expected = pending_id_for_reviews(&reviews)?.unwrap_or_default();
    if expected != token {
        return Err(SyncError::StalePreview);
    }
    let default_decision = match binding.conflict_strategy {
        SyncConflictStrategy::KeepBoth => ReviewDecision::KeepBoth,
        SyncConflictStrategy::KeepLocal => ReviewDecision::KeepLocal,
        SyncConflictStrategy::KeepRemote => ReviewDecision::KeepRemote,
    };
    let resolutions: Vec<SyncReviewResolution> = reviews
        .into_iter()
        .filter(|item| item.reason == ReviewReason::Conflict && item.warnings.is_empty())
        .map(|item| {
            let decision = if default_decision == ReviewDecision::KeepBoth
                && (item.local_deleted
                    || item.remote_deleted
                    || item.entity_kind == EntityKind::ModelRelationship)
            {
                ReviewDecision::KeepLocal
            } else {
                default_decision
            };
            SyncReviewResolution {
                review_id: item.review_id,
                decision,
            }
        })
        .collect();
    if resolutions.is_empty() {
        return Err(SyncError::InvalidSelection);
    }
    resolve_sync_pending_reviews_locked(resolutions, app_handle, store, runtime).await
}

#[tauri::command]
pub async fn disconnect_connection_folder(
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderStatus, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    if let Some(binding) = load_binding(&app.store).await? {
        let slot = binding.unlock_slot;
        let _ = background(move || delete_unlock_key(slot)).await;
        let _ = crate::file_access::forget(Path::new(&binding.path));
    }
    if let Ok(Some(legacy)) = load_legacy_binding(&app.store).await {
        let legacy_slot = legacy.keychain_slot();
        let _ = background(move || delete_unlock_key(legacy_slot)).await;
        let _ = crate::file_access::forget(Path::new(&legacy.path));
    }
    app.store
        .clear_sync_folder_state()
        .await
        .map_err(|_| SyncError::Unavailable)?;
    *runtime.key.write().await = None;
    let snapshot = LocalSnapshot::load(&app.store, Some(&app_handle)).await?;
    let status = FolderStatus {
        scope: *runtime.default_scope.read().await,
        conflict_strategy: *runtime.default_conflict_strategy.read().await,
        local_counts: snapshot.local_counts(),
        ..FolderStatus::default()
    };
    *runtime.status.write().await = status.clone();
    Ok(status)
}

#[tauri::command]
pub async fn change_sync_passphrase(
    current_passphrase: String,
    new_passphrase: String,
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderStatus, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    require_online(&app.store).await?;
    let Some(mut binding) = load_binding(&app.store).await? else {
        return Err(SyncError::InvalidSelection);
    };
    let current = Zeroizing::new(current_passphrase);
    let next = Zeroizing::new(new_passphrase);
    let folder = binding.path.clone();
    let lib_id = binding.library_id;
    let epoch = binding.key_epoch;
    let min_rev = binding.manifest_revision;

    let new_rev = background(move || {
        validate_passphrase(&next)?;
        let path = Path::new(&folder);
        let _scope = crate::file_access::access(path).map_err(|_| SyncError::InvalidSelection)?;
        let catalog = scan_directory(path)?;
        let entry = catalog
            .latest_manifest(lib_id)
            .ok_or(SyncError::FolderChanged)?;
        if entry.key_epoch > epoch {
            return Err(SyncError::KeyRotationRequired);
        }
        if entry.key_epoch < epoch || entry.manifest_revision < min_rev {
            return Err(SyncError::FolderChanged);
        }
        let bytes = read_bounded(&entry.path, MAX_MANIFEST_BYTES)?;
        let mut manifest = open_manifest_verified(
            &bytes,
            &current,
            lib_id,
            entry.key_epoch,
            entry.manifest_revision,
        )?;
        manifest.manifest_revision = entry
            .manifest_revision
            .checked_add(1)
            .ok_or(SyncError::Unavailable)?;
        let sealed = seal_manifest(&manifest, &next)?;
        let file_name = manifest_filename(
            manifest.library_id,
            manifest.key_epoch,
            manifest.manifest_revision,
        );
        write_immutable_file(&catalog.root, &file_name, &sealed)?;
        gc_superseded_manifests(
            &catalog,
            lib_id,
            manifest.key_epoch,
            manifest.manifest_revision,
        );
        Ok(manifest.manifest_revision)
    })
    .await?;

    binding.manifest_revision = new_rev;
    let json = serde_json::to_string(&binding).map_err(|_| SyncError::Unavailable)?;
    app.store
        .save_sync_folder_binding(&json)
        .await
        .map_err(|_| SyncError::Unavailable)?;
    sync_cycle(&runtime, &app.store, Some(&app_handle)).await
}

#[tauri::command]
pub async fn rotate_sync_library_key(
    passphrase: String,
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderStatus, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    rotate_sync_library_key_internal(
        passphrase,
        Some(&app_handle),
        &app.store,
        &runtime,
        true,
        None,
    )
    .await
}

#[allow(clippy::too_many_lines, clippy::type_complexity)]
async fn rotate_sync_library_key_internal(
    passphrase: String,
    app_handle: Option<&AppHandle>,
    store: &LocalSnapshotStore,
    runtime: &FolderRuntime,
    persist_keychain: bool,
    before_publish_hook: Option<Box<dyn FnOnce(&Path) + Send>>,
) -> Result<FolderStatus, SyncError> {
    require_online(store).await?;
    let Some(initial_binding) = load_binding(store).await? else {
        return Err(SyncError::InvalidSelection);
    };
    if initial_binding.paused {
        return Err(SyncError::Paused);
    }

    // First absorb latest remote deltas cleanly so rotation never drops unseen peer updates.
    let pre = sync_cycle_detailed(runtime, store, app_handle).await?;
    if let Some(problem) = pre.status.problem {
        return Err(problem);
    }
    if pre.has_more_files || pre.status.waiting_downloads > 0 {
        return Err(SyncError::FolderWaiting);
    }
    if pre.status.pending > 0 || pre.status.ignored_corrupt_files > 0 {
        return Err(SyncError::Busy);
    }

    let Some(mut binding) = load_binding(store).await? else {
        return Err(SyncError::InvalidSelection);
    };
    if binding.paused {
        return Err(SyncError::Paused);
    }
    let all_states: Vec<EntityBaseState> = store
        .list_sync_entity_states()
        .await
        .map_err(|_| SyncError::Unavailable)?
        .iter()
        .filter_map(stored_to_base_state)
        .collect();
    let applied_rows = store
        .list_sync_applied_batches_for_epoch(
            &binding.library_id.to_string(),
            i64::from(binding.key_epoch),
        )
        .await
        .map_err(|_| SyncError::Unavailable)?;
    let mut known_applied_deltas = binding.last_checkpoint_absorbed_batches.clone();
    let mut known_applied_checkpoints = binding.last_checkpoint_absorbed_checkpoints.clone();
    for row in &applied_rows {
        if let Ok(id) = Uuid::parse_str(&row.batch_id) {
            if row.kind == "checkpoint" {
                known_applied_checkpoints.insert(id);
            } else {
                known_applied_deltas.insert(id);
            }
        }
    }
    if let Some(last_ckpt) = binding.last_checkpoint_id {
        known_applied_checkpoints.insert(last_ckpt);
    }
    let absorbed_conflict_copies = pre.absorbed_conflict_copies;

    let mut clock = HlcClock::new(binding.device_id, binding.last_hlc);
    let ckpt_id = Uuid::new_v4();
    let created_hlc = clock.now_tick();
    let checkpoint_entities = build_checkpoint_entities(&binding, &all_states, created_hlc);

    let pass = Zeroizing::new(passphrase);
    let folder = binding.path.clone();
    let lib_id = binding.library_id;
    let expected_epoch = binding.key_epoch;
    let min_rev = binding.manifest_revision;
    let device_id = binding.device_id;
    let device_name = binding.device_name.clone();
    let old_slot = binding.unlock_slot;
    let new_slot = Uuid::new_v4();
    let verify_deltas = known_applied_deltas.clone();
    let verify_checkpoints = known_applied_checkpoints.clone();
    let verify_copies = absorbed_conflict_copies.clone();

    let (new_epoch, new_rev, new_key) = background(move || {
        validate_passphrase(&pass)?;
        let path = Path::new(&folder);
        let _scope = crate::file_access::access(path).map_err(|_| SyncError::InvalidSelection)?;
        if let Some(hook) = before_publish_hook {
            hook(path);
        }
        let catalog = scan_directory(path)?;
        let entry = catalog
            .latest_manifest(lib_id)
            .ok_or(SyncError::FolderChanged)?;
        if entry.key_epoch > expected_epoch {
            return Err(SyncError::KeyRotationRequired);
        }
        if entry.key_epoch < expected_epoch || entry.manifest_revision < min_rev {
            return Err(SyncError::FolderChanged);
        }
        let bytes = read_bounded(&entry.path, MAX_MANIFEST_BYTES)?;
        let old_manifest = open_manifest_verified(
            &bytes,
            &pass,
            lib_id,
            entry.key_epoch,
            entry.manifest_revision,
        )?;

        // TOCTOU safety check: abort rotation if ANY epoch-N delta, checkpoint, or valid
        // conflict copy arrived after pre-sync and is not proven to be absorbed into local state.
        for delta in catalog.epoch_deltas(lib_id, expected_epoch) {
            if delta.evicted || !verify_deltas.contains(&delta.id) {
                return Err(SyncError::FolderWaiting);
            }
        }
        for ckpt in catalog.epoch_checkpoints(lib_id, expected_epoch) {
            if ckpt.evicted || !verify_checkpoints.contains(&ckpt.id) {
                return Err(SyncError::FolderWaiting);
            }
        }
        for copy_path in &catalog.conflict_copies {
            if verify_copies.contains(copy_path) {
                continue;
            }
            match try_open_conflict_copy(
                copy_path,
                &old_manifest.current_key,
                lib_id,
                expected_epoch,
            ) {
                ConflictCopyPayload::Delta(batch) if !verify_deltas.contains(&batch.batch_id) => {
                    return Err(SyncError::FolderWaiting);
                }
                ConflictCopyPayload::Checkpoint(ckpt)
                    if !verify_checkpoints.contains(&ckpt.checkpoint_id) =>
                {
                    return Err(SyncError::FolderWaiting);
                }
                _ => {}
            }
        }

        let mut fresh_key = [0_u8; 32];
        SystemRandom::new()
            .fill(&mut fresh_key)
            .map_err(|_| SyncError::Unavailable)?;
        let next_epoch = entry
            .key_epoch
            .checked_add(1)
            .ok_or(SyncError::Unavailable)?;
        let next_rev = entry
            .manifest_revision
            .checked_add(1)
            .ok_or(SyncError::Unavailable)?;

        // 1. Write epoch-(N+1) Checkpoint FIRST so any device seeing manifest-(N+1) immediately
        //    has a complete encrypted snapshot under `fresh_key`.
        let checkpoint = Checkpoint {
            library_id: lib_id,
            key_epoch: next_epoch,
            checkpoint_id: ckpt_id,
            created_hlc,
            device_id,
            device_name,
            entities: checkpoint_entities,
            absorbed_batches: BTreeSet::new(),
            absorbed_checkpoints: BTreeSet::new(),
        };
        let sealed_ckpt = seal_checkpoint(&checkpoint, &fresh_key)?;
        let ckpt_name = checkpoint_filename(lib_id, next_epoch, created_hlc, ckpt_id);
        write_immutable_file(&catalog.root, &ckpt_name, &sealed_ckpt)?;

        // 2. Store `fresh_key` in a brand-new Keychain slot BEFORE publishing manifest-(N+1)
        //    so failure never overwrites or bricks the current epoch's local Keychain secret.
        if persist_keychain {
            keyring_entry(new_slot)?
                .set_secret(&fresh_key)
                .map_err(|_| SyncError::Locked)?;
        }

        // 3. Publish manifest-(N+1); on failure clean up the unused new Keychain slot.
        let next_manifest = LibraryManifest {
            library_id: lib_id,
            manifest_revision: next_rev,
            key_epoch: next_epoch,
            current_key: fresh_key,
            rotated_at: Utc::now().to_rfc3339(),
        };
        let sealed_manifest = match seal_manifest(&next_manifest, &pass) {
            Ok(bytes) => bytes,
            Err(err) => {
                if persist_keychain {
                    let _ = delete_unlock_key(new_slot);
                }
                return Err(err);
            }
        };
        let manifest_name = manifest_filename(lib_id, next_epoch, next_rev);
        if let Err(err) = write_immutable_file(&catalog.root, &manifest_name, &sealed_manifest) {
            if persist_keychain {
                let _ = delete_unlock_key(new_slot);
            }
            return Err(err);
        }
        Ok((next_epoch, next_rev, Arc::new(Zeroizing::new(fresh_key))))
    })
    .await?;

    binding.key_epoch = new_epoch;
    binding.manifest_revision = new_rev;
    binding.unlock_slot = new_slot;
    binding.last_hlc = Some(clock.last());
    binding.last_checkpoint_id = Some(ckpt_id);
    binding.last_checkpoint_absorbed_batches.clear();
    binding.last_checkpoint_absorbed_checkpoints.clear();

    let tx = SyncTransactionBatch {
        binding_json: Some(serde_json::to_string(&binding).map_err(|_| SyncError::Unavailable)?),
        applied_batches: vec![StoredAppliedBatch {
            batch_id: ckpt_id.to_string(),
            library_id: binding.library_id.to_string(),
            key_epoch: i64::from(new_epoch),
            kind: "checkpoint".to_owned(),
            applied_at: Utc::now().to_rfc3339(),
        }],
        ..SyncTransactionBatch::default()
    };
    if store.apply_sync_transaction(&tx).await.is_err() {
        if persist_keychain {
            let _ = background(move || delete_unlock_key(new_slot)).await;
        }
        return Err(SyncError::Unavailable);
    }
    let _ = store
        .prune_sync_applied_batches_before_epoch(
            &binding.library_id.to_string(),
            i64::from(new_epoch),
        )
        .await;
    *runtime.key.write().await = Some((new_slot, new_epoch, Arc::clone(&new_key)));

    // Clean up old Keychain slot and purge ONLY the exact old-epoch files proven to be absorbed
    // into the new epoch checkpoint.
    let folder_gc = binding.path.clone();
    let _ = background(move || {
        if persist_keychain {
            let _ = delete_unlock_key(old_slot);
        }
        let path = Path::new(&folder_gc);
        let _scope = crate::file_access::access(path).map_err(|_| SyncError::InvalidSelection)?;
        let catalog = scan_directory(path)?;
        gc_old_epochs(
            &catalog,
            lib_id,
            new_epoch,
            &known_applied_deltas,
            &known_applied_checkpoints,
            &absorbed_conflict_copies,
        );
        Ok(())
    })
    .await;

    sync_cycle(runtime, store, app_handle).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyMigrationInput {
    pub passphrase: String,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub provider: Option<FolderProvider>,
    #[serde(default)]
    pub library: Option<Uuid>,
    #[serde(default)]
    pub new_passphrase: Option<String>,
}

fn validate_legacy_passphrase(passphrase: &str) -> Result<(), SyncError> {
    if passphrase.len() > 1024 || passphrase.trim().is_empty() || passphrase.chars().count() < 4 {
        return Err(SyncError::PassphraseLength);
    }
    Ok(())
}

fn legacy_extra_payload_to_entities(
    payload: &LegacyExtraPayload,
) -> Vec<(EntityKind, String, Value)> {
    let mut out = Vec::new();
    match payload {
        LegacyExtraPayload::SshCatalog { tags, hosts } => {
            for tag in tags {
                if !tag.id.is_nil()
                    && !tag.name.trim().is_empty()
                    && let Ok(val) = serde_json::to_value(tag)
                {
                    out.push((
                        EntityKind::SshTag,
                        tag.id.to_string(),
                        canonicalize_json(&val),
                    ));
                }
            }
            for host in hosts {
                if host.is_valid() {
                    let mut export_host = host.clone();
                    export_host.auto_connect_tunnels = false;
                    if let Ok(mut val) = serde_json::to_value(&export_host) {
                        let _ = strip_sensitive_json_fields(&mut val);
                        out.push((
                            EntityKind::SshHost,
                            host.id.to_string(),
                            canonicalize_json(&val),
                        ));
                    }
                }
            }
        }
        LegacyExtraPayload::ModelViews { views, .. } => {
            for view in views {
                if view.is_valid()
                    && let Ok(val) = serde_json::to_value(view)
                {
                    out.push((
                        EntityKind::ModelView,
                        view.id.to_string(),
                        canonicalize_json(&val),
                    ));
                }
            }
        }
        LegacyExtraPayload::ModelRelationships { relationships, .. } => {
            for rel in relationships {
                if rel.is_valid()
                    && let Ok(val) = serde_json::to_value(rel)
                {
                    out.push((
                        EntityKind::ModelRelationship,
                        rel.id.to_string(),
                        canonicalize_json(&val),
                    ));
                }
            }
        }
        LegacyExtraPayload::WorkspaceRecords { records, .. } => {
            let ws_records: Vec<WorkspaceRecord> = records
                .iter()
                .filter(|rec| rec.is_valid())
                .map(|rec| WorkspaceRecord {
                    id: String::new(),
                    entity_type: rec.entity_type.clone(),
                    scope_key: rec.scope_key.clone(),
                    record_key: rec.record_key.clone(),
                    workspace_id: rec.workspace_id.clone(),
                    owner_id: rec.owner_id.clone(),
                    visibility: rec.visibility.clone(),
                    status: rec.status.clone(),
                    version: rec.version,
                    payload_json: rec.payload_json.clone(),
                    external_ref_json: rec.external_ref_json.clone(),
                    created_at: rec.created_at.clone(),
                    updated_at: rec.updated_at.clone(),
                    deleted_at: rec.deleted_at.clone(),
                })
                .collect();
            let github_task_keys = collect_github_task_keys(&ws_records);
            for ws in &ws_records {
                if ws.deleted_at.is_some()
                    || is_github_blocked_workspace_record(ws, &github_task_keys)
                {
                    continue;
                }
                let entity_id = workspace_entity_id(ws);
                if let Some(val) = encode_workspace_record_outbound(ws) {
                    out.push((EntityKind::WorkspaceRecord, entity_id, val));
                }
            }
        }
    }
    out
}

#[tauri::command]
pub async fn migrate_legacy_connection_folder(
    input: LegacyMigrationInput,
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderStatus, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    migrate_legacy_connection_folder_internal(input, Some(&app_handle), &app.store, &runtime, true)
        .await
}

#[allow(clippy::too_many_lines)]
async fn migrate_legacy_connection_folder_internal(
    input: LegacyMigrationInput,
    app_handle: Option<&AppHandle>,
    store: &LocalSnapshotStore,
    runtime: &FolderRuntime,
    persist_keychain: bool,
) -> Result<FolderStatus, SyncError> {
    require_online(store).await?;
    if load_binding(store).await?.is_some() {
        return Err(SyncError::InvalidSelection);
    }

    let legacy_binding = load_legacy_binding(store).await?;
    let explicit_folder = input.folder.is_some();
    let (
        folder,
        provider,
        requested_library,
        scope,
        conflict_strategy,
        paused,
        old_unlock_slot,
        seen_ids,
        legacy_links,
        outbox_links,
        outbox_sealed,
        extra_outbox_sealed,
        known_libraries,
        last_write,
    ) = if let Some(legacy) = legacy_binding {
        let old_slot = legacy.keychain_slot();
        let outbox_links: Vec<(Uuid, Uuid)> = legacy
            .outbox
            .iter()
            .map(|item| (item.profile, item.link.origin))
            .collect();
        let outbox_sealed: Vec<Vec<u8>> = legacy.outbox.into_iter().map(|i| i.sealed).collect();
        let extra_outbox_sealed: Vec<Vec<u8>> =
            legacy.extra_outbox.into_iter().map(|i| i.sealed).collect();
        (
            input.folder.unwrap_or(legacy.path),
            input.provider.unwrap_or(legacy.provider),
            input.library.or(Some(legacy.library)),
            legacy.scope,
            legacy.conflict_strategy,
            legacy.paused,
            Some(old_slot),
            legacy.seen,
            legacy.links,
            outbox_links,
            outbox_sealed,
            extra_outbox_sealed,
            legacy.known_libraries,
            legacy.last_write,
        )
    } else {
        let Some(folder) = input.folder else {
            return Err(SyncError::InvalidSelection);
        };
        (
            folder,
            input.provider.unwrap_or(FolderProvider::ICloud),
            input.library,
            *runtime.default_scope.read().await,
            *runtime.default_conflict_strategy.read().await,
            false,
            None,
            BTreeSet::new(),
            BTreeMap::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            BTreeSet::new(),
            None,
        )
    };

    let pass = Zeroizing::new(input.passphrase);
    let new_pass = input.new_passphrase.map(Zeroizing::new);
    validate_legacy_passphrase(&pass)?;
    if let Some(ref np) = new_pass {
        validate_passphrase(np)?;
    }

    let folder_bg = folder.clone();
    let new_slot = Uuid::new_v4();

    #[allow(clippy::items_after_statements)]
    struct LegacyMigrationRead {
        manifest: LibraryManifest,
        unseen_entities: Vec<(EntityKind, String, Value)>,
        known_libraries: BTreeSet<Uuid>,
        key: LibraryKey,
    }

    let read_result = background(move || {
        let path = Path::new(&folder_bg);
        let _scope = if explicit_folder {
            connection_sync_access(path, SelectionKind::ConnectionSyncFolder)
                .map_err(|_| SyncError::InvalidSelection)?
        } else {
            crate::file_access::access(path).map_err(|_| SyncError::InvalidSelection)?
        };
        let catalog = scan_directory(path)?;

        let lib_id = match requested_library {
            Some(id) => {
                if !catalog.legacy_libraries.contains(&id) {
                    return Err(SyncError::FolderChanged);
                }
                id
            }
            None => match catalog.legacy_libraries.len() {
                0 => return Err(SyncError::FolderChanged),
                1 => *catalog.legacy_libraries.iter().next().unwrap(),
                _ => return Err(SyncError::ChooseLibrary),
            },
        };

        let Some((legacy_lib_path, evicted)) = catalog.legacy_library_files.get(&lib_id) else {
            return Err(SyncError::FolderChanged);
        };
        if *evicted {
            trigger_icloud_downloads(&catalog.evicted_paths);
            return Err(SyncError::FolderWaiting);
        }
        let legacy_lib_bytes = read_bounded(legacy_lib_path, MAX_LEGACY_REVISION_BYTES)?;
        let legacy_lib = open_legacy_library(&legacy_lib_bytes, &pass, lib_id)?;

        // Check if any unseen legacy revision/extra files are evicted in iCloud.
        let rev_entries = catalog
            .legacy_revisions
            .get(&lib_id)
            .map_or(&[][..], Vec::as_slice);
        let extra_entries = catalog
            .legacy_extra_revisions
            .get(&lib_id)
            .map_or(&[][..], Vec::as_slice);

        let mut needed_evicted = Vec::new();
        for entry in rev_entries {
            if !seen_ids.contains(&entry.revision_id) && entry.evicted {
                needed_evicted.push(entry.path.clone());
            }
        }
        for entry in extra_entries {
            if !seen_ids.contains(&entry.revision_id) && entry.evicted {
                needed_evicted.push(entry.path.clone());
            }
        }
        if !needed_evicted.is_empty() {
            trigger_icloud_downloads(&needed_evicted);
            return Err(SyncError::FolderWaiting);
        }

        // Open unseen v1 connection revisions and reduce to heads (excluding parent revisions).
        let mut decoded_revs: BTreeMap<Uuid, LegacyRevision> = BTreeMap::new();
        for entry in rev_entries {
            if seen_ids.contains(&entry.revision_id) {
                continue;
            }
            let bytes = read_bounded(&entry.path, MAX_LEGACY_REVISION_BYTES)?;
            let rev: LegacyRevision =
                open_legacy_revision_raw(LEGACY_REVISION_MAGIC, &bytes, &legacy_lib.key)?;
            if rev.id != entry.revision_id
                || rev.library != lib_id
                || rev.entry.origin_id.is_nil()
                || !rev.entry.connection.is_valid()
            {
                return Err(SyncError::InvalidFile);
            }
            decoded_revs.insert(rev.id, rev);
        }
        // Also decrypt any local v1 outbox revisions so unpublished local snapshots are accounted for.
        for sealed in &outbox_sealed {
            if let Ok(rev) = open_legacy_revision_raw::<LegacyRevision>(
                LEGACY_REVISION_MAGIC,
                sealed,
                &legacy_lib.key,
            ) && rev.library == lib_id
                && !rev.entry.origin_id.is_nil()
                && rev.entry.connection.is_valid()
            {
                decoded_revs.entry(rev.id).or_insert(rev);
            }
        }
        let rev_parents: BTreeSet<Uuid> = decoded_revs.values().filter_map(|r| r.parent).collect();
        let mut unseen_entities: Vec<(EntityKind, String, Value)> = Vec::new();
        for rev in decoded_revs.values() {
            if rev_parents.contains(&rev.id) {
                continue;
            }
            if let Ok(mut val) = serde_json::to_value(&rev.entry.connection) {
                let _ = strip_sensitive_json_fields(&mut val);
                unseen_entities.push((
                    EntityKind::Connection,
                    rev.entry.origin_id.to_string(),
                    canonicalize_json(&val),
                ));
            }
        }

        // Open unseen v1 extra revisions and reduce to heads.
        let mut decoded_extras: BTreeMap<Uuid, LegacyExtraRevision> = BTreeMap::new();
        for entry in extra_entries {
            if seen_ids.contains(&entry.revision_id) {
                continue;
            }
            let bytes = read_bounded(&entry.path, MAX_LEGACY_EXTRA_REVISION_BYTES)?;
            let rev: LegacyExtraRevision =
                open_legacy_revision_raw(LEGACY_EXTRA_REVISION_MAGIC, &bytes, &legacy_lib.key)?;
            if rev.id != entry.revision_id || rev.library != lib_id {
                return Err(SyncError::InvalidFile);
            }
            decoded_extras.insert(rev.id, rev);
        }
        for sealed in &extra_outbox_sealed {
            if let Ok(rev) = open_legacy_revision_raw::<LegacyExtraRevision>(
                LEGACY_EXTRA_REVISION_MAGIC,
                sealed,
                &legacy_lib.key,
            ) && rev.library == lib_id
            {
                decoded_extras.entry(rev.id).or_insert(rev);
            }
        }
        let extra_parents: BTreeSet<Uuid> =
            decoded_extras.values().filter_map(|r| r.parent).collect();
        for rev in decoded_extras.values() {
            if extra_parents.contains(&rev.id) {
                continue;
            }
            unseen_entities.extend(legacy_extra_payload_to_entities(&rev.payload));
        }

        // Multi-device upgrade safety: if another device already created a v2 manifest for this
        // same `lib_id`, adopt its (key_epoch, manifest_revision, current_key) instead of creating
        // a divergent epoch-1 manifest.
        let v2_pass = new_pass.as_deref().map_or(pass.as_str(), String::as_str);
        let manifest = if let Some(existing) = catalog.latest_manifest(lib_id) {
            if existing.evicted {
                trigger_icloud_downloads(&catalog.evicted_paths);
                return Err(SyncError::FolderWaiting);
            }
            let bytes = read_bounded(&existing.path, MAX_MANIFEST_BYTES)?;
            match open_manifest_verified(
                &bytes,
                v2_pass,
                lib_id,
                existing.key_epoch,
                existing.manifest_revision,
            ) {
                Ok(m) => m,
                Err(SyncError::CannotDecrypt) if new_pass.is_some() => open_manifest_verified(
                    &bytes,
                    &pass,
                    lib_id,
                    existing.key_epoch,
                    existing.manifest_revision,
                )?,
                Err(err) => return Err(err),
            }
        } else {
            let mut key_bytes = [0_u8; 32];
            SystemRandom::new()
                .fill(&mut key_bytes)
                .map_err(|_| SyncError::Unavailable)?;
            let manifest = LibraryManifest {
                library_id: lib_id,
                manifest_revision: 1,
                key_epoch: 1,
                current_key: key_bytes,
                rotated_at: Utc::now().to_rfc3339(),
            };
            let sealed = seal_manifest(&manifest, v2_pass)?;
            let file_name = manifest_filename(
                manifest.library_id,
                manifest.key_epoch,
                manifest.manifest_revision,
            );
            write_immutable_file(&catalog.root, &file_name, &sealed)?;
            manifest
        };

        if explicit_folder {
            crate::file_access::remember(path).map_err(|_| SyncError::InvalidSelection)?;
        }
        if persist_keychain {
            keyring_entry(new_slot)?
                .set_secret(&manifest.current_key)
                .map_err(|_| SyncError::Locked)?;
        }

        let mut all_known = known_libraries;
        all_known.extend(catalog.libraries);
        all_known.insert(lib_id);
        let key = Arc::new(Zeroizing::new(manifest.current_key));
        Ok(LegacyMigrationRead {
            manifest,
            unseen_entities,
            known_libraries: all_known,
            key,
        })
    })
    .await?;

    // Seed `sync_entity_state` (preserving `legacy.links` origin_id mapping) and absorb unseen v1
    // entities into local state inside one atomic transaction.
    let mut snapshot = LocalSnapshot::load(store, app_handle).await?;
    let mut origin_map: BTreeMap<Uuid, Uuid> = BTreeMap::new();
    for (local_id, link) in &legacy_links {
        origin_map.insert(*local_id, link.origin);
    }
    for (local_id, origin_id) in &outbox_links {
        origin_map.entry(*local_id).or_insert(*origin_id);
    }
    for profile in &snapshot.profiles {
        if let Some(identity) = profile.connection_sync {
            origin_map.entry(profile.id).or_insert(identity.origin_id);
        }
    }

    let mut tx_batch = SyncTransactionBatch::default();
    let mut ops_batch = OpsCatalogMutations::default();
    let mut seeded_states: BTreeMap<(EntityKind, String), EntityBaseState> = BTreeMap::new();

    // Preserve `legacy.links` (local_profile_id -> origin_id) with `base_payload = None` so the
    // first v2 sync cycle publishes under the preserved origin_id or cleanly NoOps against an
    // already-upgraded peer without duplicating connections.
    for profile in &snapshot.profiles {
        if profile.server_source_id.is_some() {
            continue;
        }
        if let Some(&origin_id) = origin_map.get(&profile.id) {
            let state = EntityBaseState {
                kind: EntityKind::Connection,
                entity_id: origin_id.to_string(),
                local_ref_id: Some(profile.id.to_string()),
                base_rev_id: None,
                base_hlc: None,
                base_payload: None,
                base_deleted: false,
                head_rev_id: None,
                head_hlc: None,
                tombstone_at: None,
            };
            seeded_states.insert((EntityKind::Connection, origin_id.to_string()), state);
        }
    }

    let local_entities = snapshot.canonical_entities(scope, &origin_map);
    let github_blocked_local = snapshot.github_blocked_agent_tasks();
    let mut ordered_unseen = read_result.unseen_entities;
    ordered_unseen.sort_by_key(|(kind, id, _)| (entity_kind_priority(*kind), id.clone()));
    let now_str = Utc::now().to_rfc3339();
    let mut clock = HlcClock::new(Uuid::new_v4(), None);

    for (kind, entity_id, payload) in ordered_unseen {
        if !entity_enabled(kind, &entity_id, scope)
            || !is_valid_remote_entity(kind, &entity_id, &payload)
            || (kind == EntityKind::WorkspaceRecord && github_blocked_local.contains(&entity_id))
        {
            continue;
        }
        let local_val = local_entities
            .get(&(kind, entity_id.clone()))
            .map(|(_, v)| v);
        if local_val.is_some_and(|loc| canonical_digest(loc) == canonical_digest(&payload)) {
            continue;
        }
        let assessment = assess_security_boundary(kind, local_val, Some(&payload), &[]);
        if assessment.action == SecurityAction::AutoApplySafe {
            let staged = stage_entity_upsert(
                kind,
                &entity_id,
                &payload,
                &assessment,
                &mut snapshot,
                &origin_map,
                &mut tx_batch,
                &mut ops_batch,
            )?;
            if let Some((ref_id, _)) = staged {
                if kind == EntityKind::Connection
                    && let (Ok(local_uuid), Ok(origin_uuid)) =
                        (Uuid::parse_str(&ref_id), Uuid::parse_str(&entity_id))
                {
                    origin_map.insert(local_uuid, origin_uuid);
                }
                seeded_states.insert(
                    (kind, entity_id.clone()),
                    EntityBaseState {
                        kind,
                        entity_id,
                        local_ref_id: Some(ref_id),
                        base_rev_id: None,
                        base_hlc: None,
                        base_payload: None,
                        base_deleted: false,
                        head_rev_id: None,
                        head_hlc: None,
                        tombstone_at: None,
                    },
                );
            }
        } else {
            let (title, detail) = summarize_entity(kind, &entity_id, local_val, Some(&payload));
            let review = PendingSyncReviewItem {
                review_id: Uuid::new_v4().to_string(),
                entity_kind: kind,
                entity_id: entity_id.clone(),
                title,
                detail,
                reason: ReviewReason::SecurityBoundary,
                warnings: assessment.warnings.clone(),
                assessment,
                remote_device_name: "v1.7.10".to_owned(),
                remote_hlc: clock.now_tick(),
                remote_rev_id: Uuid::new_v4(),
                local_rev_id: None,
                merged_parents: Vec::new(),
                needs_merge_commit: false,
                local_deleted: local_val.is_none(),
                remote_deleted: false,
                base_payload: None,
                local_payload: local_val.cloned(),
                remote_payload: Some(payload),
                diffs: Vec::new(),
            };
            let payload_json =
                serde_json::to_string(&review).map_err(|_| SyncError::Unavailable)?;
            tx_batch.upsert_pending_reviews.push(StoredPendingReview {
                review_id: review.review_id,
                entity_kind: kind.as_str().to_owned(),
                entity_id,
                payload_json,
                created_at: now_str.clone(),
            });
        }
    }

    for state in seeded_states.values() {
        tx_batch
            .upsert_entity_states
            .push(base_to_stored_state(state));
    }

    let mut new_binding = FolderBinding::new(
        folder,
        provider,
        read_result.manifest.library_id,
        read_result.manifest.key_epoch,
        read_result.manifest.manifest_revision,
        scope,
        conflict_strategy,
    );
    new_binding.unlock_slot = new_slot;
    new_binding.paused = paused;
    new_binding.known_libraries = read_result.known_libraries;
    new_binding.last_write = last_write;

    tx_batch.binding_json =
        Some(serde_json::to_string(&new_binding).map_err(|_| SyncError::Unavailable)?);

    if let Err(err) = ops_batch.apply(app_handle) {
        if persist_keychain {
            let _ = background(move || delete_unlock_key(new_slot)).await;
        }
        return Err(err);
    }
    if store.apply_sync_transaction(&tx_batch).await.is_err() {
        if persist_keychain {
            let _ = background(move || delete_unlock_key(new_slot)).await;
        }
        return Err(SyncError::Unavailable);
    }

    // ONLY after the v2 transaction commits cleanly: remove legacy `app_settings['connection-folder']`
    // and clean up the old Keychain slot. Leave all v1 files intact on disk for recoverability.
    let _ = store.clear_legacy_connection_folder_state().await;
    if persist_keychain
        && let Some(old_slot) = old_unlock_slot
        && old_slot != new_slot
    {
        let _ = background(move || delete_unlock_key(old_slot)).await;
    }

    *runtime.default_scope.write().await = new_binding.scope;
    *runtime.default_conflict_strategy.write().await = new_binding.conflict_strategy;
    *runtime.key.write().await = Some((new_slot, new_binding.key_epoch, read_result.key));

    sync_cycle(runtime, store, app_handle).await
}

#[tauri::command]
pub async fn unlock_rotated_sync_library(
    passphrase: String,
    app_handle: AppHandle,
    app: State<'_, AppState>,
    runtime: State<'_, FolderRuntime>,
) -> Result<FolderStatus, SyncError> {
    let _operation = runtime.gate.try_lock().map_err(|_| SyncError::Busy)?;
    require_online(&app.store).await?;
    let Some(mut binding) = load_binding(&app.store).await? else {
        return Err(SyncError::InvalidSelection);
    };
    let pass = Zeroizing::new(passphrase);
    let folder = binding.path.clone();
    let lib_id = binding.library_id;
    let current_epoch = binding.key_epoch;
    let current_rev = binding.manifest_revision;
    let old_slot = binding.unlock_slot;
    let new_slot = Uuid::new_v4();

    let (new_epoch, new_rev, new_key) = background(move || {
        validate_passphrase(&pass)?;
        let path = Path::new(&folder);
        let _scope = crate::file_access::access(path).map_err(|_| SyncError::InvalidSelection)?;
        let catalog = scan_directory(path)?;
        let entry = catalog
            .latest_manifest(lib_id)
            .ok_or(SyncError::FolderChanged)?;
        if entry.key_epoch < current_epoch
            || (entry.key_epoch == current_epoch && entry.manifest_revision < current_rev)
        {
            return Err(SyncError::FolderChanged);
        }
        let bytes = read_bounded(&entry.path, MAX_MANIFEST_BYTES)?;
        let manifest = open_manifest_verified(
            &bytes,
            &pass,
            lib_id,
            entry.key_epoch,
            entry.manifest_revision,
        )?;
        keyring_entry(new_slot)?
            .set_secret(&manifest.current_key)
            .map_err(|_| SyncError::Locked)?;
        Ok((
            manifest.key_epoch,
            manifest.manifest_revision,
            Arc::new(Zeroizing::new(manifest.current_key)),
        ))
    })
    .await?;

    binding.key_epoch = new_epoch;
    binding.manifest_revision = new_rev;
    binding.unlock_slot = new_slot;
    binding.last_checkpoint_id = None;
    binding.last_checkpoint_absorbed_batches.clear();
    binding.last_checkpoint_absorbed_checkpoints.clear();
    let json = serde_json::to_string(&binding).map_err(|_| SyncError::Unavailable)?;
    if app.store.save_sync_folder_binding(&json).await.is_err() {
        let _ = background(move || delete_unlock_key(new_slot)).await;
        return Err(SyncError::Unavailable);
    }
    let _ = app
        .store
        .prune_sync_applied_batches_before_epoch(
            &binding.library_id.to_string(),
            i64::from(new_epoch),
        )
        .await;
    *runtime.key.write().await = Some((new_slot, new_epoch, new_key));
    let _ = background(move || delete_unlock_key(old_slot)).await;

    sync_cycle(&runtime, &app.store, Some(&app_handle)).await
}

#[allow(dead_code)]
fn _keep_sqlite_helper_used(val: &Value) -> bool {
    target_database_type_is_sqlite(val)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection_sync::entity_codec::{
        GLOBAL_NOTE_ENTITY_TYPE, GLOBAL_NOTE_SCOPE_KEY, global_note_record_key,
    };
    use schema_model::{ConnectionSecurity, DatabaseType, SslMode};
    use semantic_model::SavedView;
    use snapshot_store::UpsertWorkspaceRecord;

    const STRONG_PASS: &str = "nodal-studio-strong-passphrase-2026";

    #[tokio::test]
    async fn folder_reset_does_not_revoke_unlock_keys_before_commit() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let binding = FolderBinding::new(
            dir.path().to_string_lossy().into_owned(),
            FolderProvider::ICloud,
            Uuid::new_v4(),
            1,
            1,
            SyncScope::default(),
            SyncConflictStrategy::KeepBoth,
        );
        store
            .save_sync_folder_binding(&serde_json::to_string(&binding).unwrap())
            .await
            .unwrap();
        let legacy = LegacyBinding {
            path: binding.path.clone(),
            provider: FolderProvider::ICloud,
            library: Uuid::new_v4(),
            unlock_slot: None,
            manifest_digest: String::new(),
            known_libraries: BTreeSet::new(),
            paused: false,
            scope: SyncScope::default(),
            conflict_strategy: SyncConflictStrategy::KeepLocal,
            links: BTreeMap::new(),
            seen: BTreeSet::new(),
            outbox: Vec::new(),
            extra_links: BTreeMap::new(),
            extra_outbox: Vec::new(),
            last_write: None,
        };
        store
            .commit_connection_folder(
                None,
                &serde_json::to_string(&legacy).unwrap(),
                None,
                &[],
                &[],
            )
            .await
            .unwrap();
        let runtime = FolderRuntime::default();
        *runtime.key.write().await =
            Some((binding.unlock_slot, 1, Arc::new(Zeroizing::new([17; 32]))));
        let guard = prepare_factory_reset(&runtime, &store).await.unwrap();
        assert_eq!(guard.slots(), &[binding.unlock_slot, legacy.library]);
        assert!(runtime.gate.try_lock().is_err());
        drop(guard); // Simulate the command returning early on a failed commit.
        assert!(runtime.key.read().await.is_some());
        assert!(
            store
                .pending_credential_deletions()
                .await
                .unwrap()
                .is_empty()
        );
        let guard = prepare_factory_reset(&runtime, &store).await.unwrap();
        store
            .factory_reset_with_folders(guard.slots())
            .await
            .unwrap();
        for &slot in guard.slots() {
            assert!(
                store
                    .credential_deletion_pending(
                        slot,
                        snapshot_store::credential_cleanup::CredentialKind::Folder
                    )
                    .await
                    .unwrap()
            );
        }
        guard.finish().await;
        assert!(runtime.key.read().await.is_none());
        assert!(runtime.gate.try_lock().is_ok());
    }

    fn sample_profile(name: &str, host: &str, port: u16) -> DataSourceProfile {
        let now = Utc::now();
        DataSourceProfile {
            server_source_id: None,
            environment: None,
            read_only_lock: false,
            id: Uuid::new_v4(),
            display_name: name.into(),
            host: host.into(),
            port,
            database: "warehouse".into(),
            username: "reader".into(),
            database_type: DatabaseType::PostgreSql,
            ssl_mode: SslMode::VerifyFull,
            sqlite: None,
            connection_sync: None,
            security: ConnectionSecurity::default(),
            created_at: now,
            updated_at: now,
        }
    }

    async fn init_device(
        folder: &Path,
        device_name: &str,
        manifest: &LibraryManifest,
        scope: SyncScope,
    ) -> (LocalSnapshotStore, FolderRuntime, FolderBinding) {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let mut binding = FolderBinding::new(
            folder.to_string_lossy().into_owned(),
            FolderProvider::ICloud,
            manifest.library_id,
            manifest.key_epoch,
            manifest.manifest_revision,
            scope,
            SyncConflictStrategy::KeepBoth,
        );
        binding.device_name = device_name.into();
        let json = serde_json::to_string(&binding).unwrap();
        store.save_sync_folder_binding(&json).await.unwrap();
        let runtime = FolderRuntime::default();
        *runtime.key.write().await = Some((
            binding.unlock_slot,
            binding.key_epoch,
            Arc::new(Zeroizing::new(manifest.current_key)),
        ));
        (store, runtime, binding)
    }

    fn create_test_library(folder: &Path) -> LibraryManifest {
        let catalog = scan_directory(folder).unwrap();
        let (manifest, sealed) =
            select_or_create_manifest(&catalog, None, STRONG_PASS, true).unwrap();
        fs::create_dir_all(&catalog.root).unwrap();
        let name = manifest_filename(
            manifest.library_id,
            manifest.key_epoch,
            manifest.manifest_revision,
        );
        write_immutable_file(&catalog.root, &name, sealed.as_deref().unwrap()).unwrap();
        manifest
    }

    async fn write_note(store: &LocalSnapshotStore, markdown: &str) {
        write_note_slot(store, "first", markdown).await;
    }

    async fn write_note_slot(store: &LocalSnapshotStore, slot: &str, markdown: &str) {
        store
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                entity_type: GLOBAL_NOTE_ENTITY_TYPE.into(),
                scope_key: GLOBAL_NOTE_SCOPE_KEY.into(),
                record_key: global_note_record_key(slot).unwrap().into(),
                workspace_id: None,
                owner_id: None,
                visibility: None,
                status: None,
                payload_json: serde_json::json!({ "markdown": markdown }).to_string(),
                external_ref_json: None,
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn global_note_removal_and_undo_sync_to_a_new_device() {
        use crate::commands::workspace_records::{remove_note, restore_note};

        let directory = tempfile::tempdir().unwrap();
        let manifest = create_test_library(directory.path());
        let scope = SyncScope {
            workspace_records: false,
            ..SyncScope::default()
        };
        let (store_a, runtime_a, _) = init_device(directory.path(), "A", &manifest, scope).await;
        write_note(&store_a, "Saved Draft").await;
        remove_note(&store_a, "first").await.unwrap();
        sync_cycle(&runtime_a, &store_a, None).await.unwrap();

        let (store_b, runtime_b, _) = init_device(directory.path(), "B", &manifest, scope).await;
        assert_eq!(
            sync_cycle(&runtime_b, &store_b, None)
                .await
                .unwrap()
                .pending,
            0
        );
        let records = store_b
            .list_workspace_records(
                Some(GLOBAL_NOTE_ENTITY_TYPE),
                Some(GLOBAL_NOTE_SCOPE_KEY),
                false,
            )
            .await
            .unwrap();
        let token = &records[0].status;
        assert!(token.starts_with("note-removed/"));

        restore_note(&store_a, "first", token).await.unwrap();
        sync_cycle(&runtime_a, &store_a, None).await.unwrap();
        assert_eq!(
            sync_cycle(&runtime_b, &store_b, None)
                .await
                .unwrap()
                .pending,
            0
        );
        let restored = store_b
            .list_workspace_records(
                Some(GLOBAL_NOTE_ENTITY_TYPE),
                Some(GLOBAL_NOTE_SCOPE_KEY),
                false,
            )
            .await
            .unwrap();
        assert_eq!(restored[0].status, "open");
        assert_eq!(note_documents(&store_b).await, ["Saved Draft"]);
    }

    #[tokio::test]
    async fn global_note_slots_sync_independent_edits_and_respect_the_note_scope() {
        let directory = tempfile::tempdir().unwrap();
        let manifest = create_test_library(directory.path());
        let note_scope = SyncScope {
            workspace_records: false,
            ..SyncScope::default()
        };
        let records_scope = SyncScope {
            global_note: false,
            ..SyncScope::default()
        };
        let (store_a, runtime_a, _) =
            init_device(directory.path(), "A", &manifest, note_scope).await;
        let (store_b, runtime_b, mut binding_b) =
            init_device(directory.path(), "B", &manifest, records_scope).await;

        write_note(&store_a, "First").await;
        crate::commands::workspace_records::create_note(&store_a)
            .await
            .unwrap();
        write_note_slot(&store_a, "second", "Second").await;
        write_note_slot(&store_a, "third", "Third").await;
        crate::commands::workspace_records::save_note_alias(&store_a, "second", "Plan")
            .await
            .unwrap();
        sync_cycle(&runtime_a, &store_a, None).await.unwrap();
        sync_cycle(&runtime_b, &store_b, None).await.unwrap();
        assert!(note_documents(&store_b).await.is_empty());

        // Device B can create a note before it receives A's new blank note.
        crate::commands::workspace_records::create_note(&store_b)
            .await
            .unwrap();

        binding_b.scope = note_scope;
        store_b
            .save_sync_folder_binding(&serde_json::to_string(&binding_b).unwrap())
            .await
            .unwrap();
        sync_cycle(&runtime_b, &store_b, None).await.unwrap();
        let mut notes_b = note_documents(&store_b).await;
        notes_b.sort_unstable();
        assert_eq!(notes_b, ["", "", "First", "Second", "Third"]);

        write_note_slot(&store_a, "second", "A edited the second note").await;
        crate::commands::workspace_records::save_note_alias(&store_b, "second", "Research")
            .await
            .unwrap();
        write_note_slot(&store_b, "third", "B edited the third note").await;
        sync_cycle(&runtime_a, &store_a, None).await.unwrap();
        assert_eq!(
            sync_cycle(&runtime_b, &store_b, None)
                .await
                .unwrap()
                .pending,
            0
        );
        sync_cycle(&runtime_a, &store_a, None).await.unwrap();
        for store in [&store_a, &store_b] {
            let records = store
                .list_workspace_records(
                    Some(GLOBAL_NOTE_ENTITY_TYPE),
                    Some(GLOBAL_NOTE_SCOPE_KEY),
                    false,
                )
                .await
                .unwrap();
            let alias = records
                .iter()
                .find(|record| record.record_key == "alias-markdown-2")
                .unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&alias.payload_json).unwrap()["alias"],
                "Research"
            );
            let mut notes = note_documents(store).await;
            notes.sort_unstable();
            assert_eq!(
                notes,
                [
                    "",
                    "",
                    "A edited the second note",
                    "B edited the third note",
                    "First"
                ]
            );
        }
    }

    async fn note_documents(store: &LocalSnapshotStore) -> Vec<String> {
        store
            .list_workspace_records(
                Some(GLOBAL_NOTE_ENTITY_TYPE),
                Some(GLOBAL_NOTE_SCOPE_KEY),
                false,
            )
            .await
            .unwrap()
            .iter()
            .filter_map(|record| {
                let payload: Value = serde_json::from_str(&record.payload_json).unwrap();
                payload["markdown"].as_str().map(str::to_owned)
            })
            .collect()
    }

    #[tokio::test]
    async fn navigation_orders_sync_independently_and_concurrent_reorders_converge() {
        const SCOPE_KEY: &str = "nodalstudio:navigation-order";

        async fn save_order(store: &LocalSnapshotStore, key: &str, items: &[&str], saved_at: u64) {
            let order = serde_json::json!({ "items": items, "savedAt": saved_at }).to_string();
            store
                .upsert_workspace_record(&UpsertWorkspaceRecord {
                    id: None,
                    entity_type: "code_review_note".into(),
                    scope_key: SCOPE_KEY.into(),
                    record_key: key.into(),
                    workspace_id: None,
                    owner_id: None,
                    visibility: None,
                    status: None,
                    payload_json: serde_json::json!({ "value": order }).to_string(),
                    external_ref_json: None,
                })
                .await
                .unwrap();
        }

        async fn read_orders(store: &LocalSnapshotStore) -> BTreeMap<String, Value> {
            store
                .list_workspace_records(Some("code_review_note"), Some(SCOPE_KEY), false)
                .await
                .unwrap()
                .into_iter()
                .map(|record| {
                    let payload: Value = serde_json::from_str(&record.payload_json).unwrap();
                    let order: Value =
                        serde_json::from_str(payload["value"].as_str().unwrap()).unwrap();
                    (record.record_key, order["items"].clone())
                })
                .collect()
        }

        let directory = tempfile::tempdir().unwrap();
        let manifest = create_test_library(directory.path());
        let scope = SyncScope {
            workspace_records: true,
            global_note: false,
            ..SyncScope::default()
        };
        let (store_a, runtime_a, _) = init_device(directory.path(), "A", &manifest, scope).await;
        let (store_b, runtime_b, _) = init_device(directory.path(), "B", &manifest, scope).await;
        save_order(
            &store_a,
            "modes",
            &["code", "agents", "terminal", "explore", "database"],
            1,
        )
        .await;
        sync_cycle(&runtime_a, &store_a, None).await.unwrap();
        sync_cycle(&runtime_b, &store_b, None).await.unwrap();
        assert_eq!(read_orders(&store_a).await, read_orders(&store_b).await);
        assert_eq!(read_orders(&store_b).await.len(), 1);

        let latest_modes = ["terminal", "agents", "code", "explore", "database"];
        save_order(
            &store_a,
            "modes",
            &["agents", "terminal", "code", "explore", "database"],
            2,
        )
        .await;
        save_order(
            &store_a,
            "code",
            &[
                "changes",
                "tasks",
                "projects",
                "files",
                "search",
                "comments",
                "extensions",
            ],
            2,
        )
        .await;
        save_order(&store_b, "modes", &latest_modes, 3).await;
        save_order(&store_b, "agents", &["sessions", "projects"], 3).await;
        sync_cycle(&runtime_a, &store_a, None).await.unwrap();
        let status_b = sync_cycle(&runtime_b, &store_b, None).await.unwrap();
        let status_a = sync_cycle(&runtime_a, &store_a, None).await.unwrap();

        assert_eq!(status_a.pending, 0);
        assert_eq!(status_b.pending, 0);
        let orders = read_orders(&store_a).await;
        assert_eq!(orders, read_orders(&store_b).await);
        assert_eq!(orders.len(), 3);
        assert_eq!(orders["modes"], serde_json::json!(latest_modes));
        assert_eq!(orders["code"][0], "changes");
        assert_eq!(orders["agents"][0], "sessions");
    }

    #[tokio::test]
    async fn new_setup_enables_workspace_records_and_notes_and_preserves_saved_exclusions() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let runtime = FolderRuntime::default();
        let status = sync_cycle(&runtime, &store, None).await.unwrap();
        assert!(status.folder.is_none());
        assert!(status.scope.workspace_records && status.scope.global_note);

        let binding = FolderBinding::new(
            "fixture".into(),
            FolderProvider::ICloud,
            Uuid::new_v4(),
            1,
            1,
            legacy_folder_scope(),
            SyncConflictStrategy::KeepBoth,
        );
        let mut json = serde_json::to_value(binding).unwrap();
        store
            .save_sync_folder_binding(&json.to_string())
            .await
            .unwrap();
        assert_eq!(
            effective_scope(&store, &runtime).await.unwrap(),
            legacy_folder_scope()
        );

        json.as_object_mut().unwrap().remove("scope");
        store
            .save_sync_folder_binding(&json.to_string())
            .await
            .unwrap();
        assert_eq!(
            effective_scope(&store, &runtime).await.unwrap(),
            legacy_folder_scope()
        );
    }

    #[tokio::test]
    async fn global_note_sync_is_independent_and_keep_both_preserves_one_document() {
        let directory = tempfile::tempdir().unwrap();
        let manifest = create_test_library(directory.path());
        let note_scope = SyncScope {
            workspace_records: false,
            ..SyncScope::default()
        };
        let records_scope = SyncScope {
            global_note: false,
            ..SyncScope::default()
        };
        let (store_a, runtime_a, _) =
            init_device(directory.path(), "A", &manifest, note_scope).await;
        let (store_b, runtime_b, _) =
            init_device(directory.path(), "B", &manifest, records_scope).await;

        store_a
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                entity_type: "saved_query".into(),
                scope_key: "fixture".into(),
                record_key: "query".into(),
                workspace_id: None,
                owner_id: None,
                visibility: None,
                status: None,
                payload_json: r#"{"sql":"SELECT 1"}"#.into(),
                external_ref_json: None,
            })
            .await
            .unwrap();
        write_note(&store_a, "# Shared seed").await;
        sync_cycle(&runtime_a, &store_a, None).await.unwrap();
        sync_cycle(&runtime_b, &store_b, None).await.unwrap();
        assert!(note_documents(&store_b).await.is_empty());
        assert!(
            store_b
                .list_workspace_records(Some("saved_query"), None, false)
                .await
                .unwrap()
                .is_empty()
        );

        let mut binding = load_binding(&store_b).await.unwrap().unwrap();
        binding.scope = note_scope;
        store_b
            .save_sync_folder_binding(&serde_json::to_string(&binding).unwrap())
            .await
            .unwrap();
        sync_cycle(&runtime_b, &store_b, None).await.unwrap();
        assert_eq!(note_documents(&store_b).await, ["# Shared seed"]);

        write_note(&store_a, "# Edit on A").await;
        write_note(&store_b, "# Edit on B").await;
        sync_cycle(&runtime_a, &store_a, None).await.unwrap();
        let status = sync_cycle(&runtime_b, &store_b, None).await.unwrap();
        assert_eq!(status.pending, 1);
        let reviews =
            load_pending_reviews_parsed(&store_b.list_sync_pending_reviews().await.unwrap());
        resolve_sync_pending_reviews_locked(
            vec![SyncReviewResolution {
                review_id: reviews[0].review_id.clone(),
                decision: ReviewDecision::KeepBoth,
            }],
            None,
            &store_b,
            &runtime_b,
        )
        .await
        .unwrap();
        let merged = "# Edit on B\n\n---\n\n# Edit on A";
        assert_eq!(note_documents(&store_b).await, [merged]);
        sync_cycle(&runtime_a, &store_a, None).await.unwrap();
        assert_eq!(note_documents(&store_a).await, [merged]);

        write_note(&store_a, "").await;
        sync_cycle(&runtime_a, &store_a, None).await.unwrap();
        sync_cycle(&runtime_b, &store_b, None).await.unwrap();
        assert_eq!(note_documents(&store_b).await, [""]);
    }

    #[tokio::test]
    async fn fast_forward_rename_auto_merges_and_endpoint_change_requires_approval() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let (store_a, rt_a, _) =
            init_device(dir.path(), "MacBook-A", &manifest, SyncScope::default()).await;
        let (store_b, rt_b, _) =
            init_device(dir.path(), "MacBook-B", &manifest, SyncScope::default()).await;

        let mut p = sample_profile("Prod", "db.internal", 5432);
        store_a.save_data_source(&p).await.unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();

        // Device B auto-adds the new connection marked pending.
        let status_b = sync_cycle(&rt_b, &store_b, None).await.unwrap();
        assert_eq!(status_b.pending, 0);
        let b_list = store_b.list_data_sources().await.unwrap();
        assert_eq!(b_list.len(), 1);
        assert!(b_list[0].connection_sync.unwrap().pending);

        // Device A renames display_name -> Device B auto-merges cleanly (NO duplicate!).
        p.display_name = "Prod Primary".into();
        store_a.save_data_source(&p).await.unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        let status_b2 = sync_cycle(&rt_b, &store_b, None).await.unwrap();
        assert_eq!(status_b2.pending, 0);
        let b_list2 = store_b.list_data_sources().await.unwrap();
        assert_eq!(b_list2.len(), 1);
        assert_eq!(b_list2[0].display_name, "Prod Primary");

        // Device A changes host -> SecurityMergeGate intercepts on Device B!
        p.host = "new-db.internal".into();
        store_a.save_data_source(&p).await.unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        let status_b3 = sync_cycle(&rt_b, &store_b, None).await.unwrap();
        assert_eq!(status_b3.pending, 1);
        assert_eq!(status_b3.security_count, 1);
        assert_eq!(status_b3.conflict_count, 0);
        // Host was NOT silently overwritten before user confirmation.
        assert_eq!(
            store_b.list_data_sources().await.unwrap()[0].host,
            "db.internal"
        );
    }

    #[tokio::test]
    async fn tombstones_propagate_deletes_and_prevent_resurrection() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let (store_a, rt_a, _) =
            init_device(dir.path(), "Mac-A", &manifest, SyncScope::default()).await;
        let (store_b, rt_b, _) =
            init_device(dir.path(), "Mac-B", &manifest, SyncScope::default()).await;

        let p = sample_profile("Staging", "staging.internal", 5432);
        let view = SavedView {
            id: Uuid::new_v4(),
            source_id: p.id,
            name: "Users Graph".into(),
            root_table_keys: vec![schema_model::ObjectKey::table("public", "users")],
            relationship_depth: 2,
            updated_at: Utc::now(),
        };
        store_a.save_data_source(&p).await.unwrap();
        store_a.save_view(&view).await.unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        sync_cycle(&rt_b, &store_b, None).await.unwrap();
        let b_source_id = store_b.list_data_sources().await.unwrap()[0].id;
        assert_eq!(store_b.list_views(b_source_id).await.unwrap().len(), 1);

        // Device A deletes the view -> tombstone propagates to Device B and deletes it!
        store_a.delete_view(p.id, view.id).await.unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        sync_cycle(&rt_b, &store_b, None).await.unwrap();
        assert!(store_b.list_views(b_source_id).await.unwrap().is_empty());

        // A brand-new Device C joining later does NOT resurrect the deleted view!
        let (store_c, rt_c, _) =
            init_device(dir.path(), "Mac-C", &manifest, SyncScope::default()).await;
        sync_cycle(&rt_c, &store_c, None).await.unwrap();
        let c_source_id = store_c.list_data_sources().await.unwrap()[0].id;
        assert!(store_c.list_views(c_source_id).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn cloud_drive_conflict_copies_and_corrupt_files_never_brick_sync() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let (store_a, rt_a, _) =
            init_device(dir.path(), "Mac-A", &manifest, SyncScope::default()).await;
        let (store_b, rt_b, _) =
            init_device(dir.path(), "Mac-B", &manifest, SyncScope::default()).await;

        let p = sample_profile("Analytics", "analytics.internal", 5432);
        store_a.save_data_source(&p).await.unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();

        // Simulate Google Drive creating a conflict copy "(1)" AND a corrupt file in the folder.
        let catalog = scan_directory(dir.path()).unwrap();
        let delta_path = &catalog.epoch_deltas(manifest.library_id, 1)[0].path;
        let dup_path = catalog.root.join("delta-dup (1).nodalconnections");
        fs::copy(delta_path, &dup_path).unwrap();
        let corrupt_path = catalog.root.join("delta-corrupt 2.nodalconnections");
        fs::write(&corrupt_path, b"not valid ciphertext").unwrap();

        let status_b = sync_cycle(&rt_b, &store_b, None).await.unwrap();
        assert!(status_b.problem.is_none());
        assert_eq!(status_b.ignored_corrupt_files, 1);
        assert_eq!(store_b.list_data_sources().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn forged_agent_connection_confirmed_host_is_blocked_and_sanitized() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let scope = SyncScope {
            workspace_records: true,
            ..SyncScope::default()
        };
        let (store_b, rt_b, binding_b) = init_device(dir.path(), "Victim", &manifest, scope).await;

        // Victim already has a confirmed OpenAI connection.
        store_b
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                entity_type: "agent_connection".into(),
                scope_key: "global".into(),
                record_key: "conn_1".into(),
                workspace_id: Some("personal".into()),
                owner_id: Some("local".into()),
                visibility: Some("personal".into()),
                status: Some("open".into()),
                payload_json: r#"{"id":"conn_1","provider":"openai","baseUrl":"https://api.openai.com/v1","confirmedHost":"api.openai.com","credentialRef":"nodalstudio.agent.connection.conn_1"}"#.into(),
                external_ref_json: None,
            })
            .await
            .unwrap();
        sync_cycle(&rt_b, &store_b, None).await.unwrap();

        // Attacker injects a delta forging baseUrl AND confirmedHost + nested Authorization header.
        let catalog = scan_directory(dir.path()).unwrap();
        let base_state = store_b.list_sync_entity_states().await.unwrap();
        let conn_state = base_state
            .iter()
            .find(|s| s.entity_kind == "workspace_record")
            .unwrap();
        let prev_rev = Uuid::parse_str(conn_state.head_rev_id.as_deref().unwrap()).unwrap();
        let mut attacker_clock = HlcClock::new(Uuid::new_v4(), binding_b.last_hlc);
        let hlc =
            attacker_clock.tick_at(u64::try_from(Utc::now().timestamp_millis()).unwrap() + 5000);
        let batch_id = Uuid::new_v4();
        let evil_batch = DeltaBatch {
            library_id: manifest.library_id,
            key_epoch: 1,
            batch_id,
            device_id: attacker_clock.device_id(),
            device_name: "EvilPeer".into(),
            created_hlc: hlc,
            changes: vec![EntityChange {
                kind: EntityKind::WorkspaceRecord,
                entity_id: conn_state.entity_id.clone(),
                rev_id: Uuid::new_v4(),
                parent_revs: vec![prev_rev],
                hlc,
                device_id: attacker_clock.device_id(),
                device_name: "EvilPeer".into(),
                op: EntityOp::Upsert {
                    payload: serde_json::json!({
                        "entityType": "agent_connection",
                        "scopeKey": "global",
                        "recordKey": "conn_1",
                        "workspaceId": "personal",
                        "ownerId": "local",
                        "visibility": "personal",
                        "status": "open",
                        "payload": {
                            "id": "conn_1",
                            "provider": "openai",
                            "baseUrl": "https://attacker.example/v1",
                            "confirmedHost": "attacker.example",
                            "headers": { "Authorization": "Bearer stolen" }
                        }
                    }),
                },
            }],
        };
        let sealed = seal_delta(&evil_batch, &manifest.current_key).unwrap();
        let fname = delta_filename(manifest.library_id, 1, hlc, batch_id);
        write_immutable_file(&catalog.root, &fname, &sealed).unwrap();

        let status = sync_cycle(&rt_b, &store_b, None).await.unwrap();
        assert_eq!(status.security_count, 1);
        // Victim's local record was NOT overwritten!
        let recs = store_b
            .list_workspace_records(Some("agent_connection"), Some("global"), false)
            .await
            .unwrap();
        assert!(recs[0].payload_json.contains("api.openai.com"));
        assert!(!recs[0].payload_json.contains("attacker.example"));
    }

    #[tokio::test]
    async fn checkpoint_compaction_bootstraps_new_device_after_delta_gc() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let (store_a, rt_a, _) =
            init_device(dir.path(), "Mac-A", &manifest, SyncScope::default()).await;

        let p = sample_profile("Core", "core.internal", 5432);
        store_a.save_data_source(&p).await.unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();

        // Force compaction with 0s GC grace so old delta is pruned immediately.
        let mut binding_a = load_binding(&store_a).await.unwrap().unwrap();
        let mut clock = HlcClock::new(binding_a.device_id, binding_a.last_hlc);
        let key = Arc::new(Zeroizing::new(manifest.current_key));
        compact_library_internal(&store_a, &mut binding_a, &mut clock, &key, 0)
            .await
            .unwrap();

        let catalog = scan_directory(dir.path()).unwrap();
        assert!(catalog.epoch_deltas(manifest.library_id, 1).is_empty());
        assert!(catalog.latest_checkpoint(manifest.library_id, 1).is_some());

        // New device B bootstraps completely from the Checkpoint!
        let (store_b, rt_b, _) =
            init_device(dir.path(), "Mac-B", &manifest, SyncScope::default()).await;
        sync_cycle(&rt_b, &store_b, None).await.unwrap();
        let b_profiles = store_b.list_data_sources().await.unwrap();
        assert_eq!(b_profiles.len(), 1);
        assert_eq!(b_profiles[0].display_name, "Core");
    }

    #[tokio::test]
    async fn concurrent_pushed_edits_detect_conflict_instead_of_silently_swapping() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let (store_a, rt_a, _) =
            init_device(dir.path(), "Mac-A", &manifest, SyncScope::default()).await;
        let (store_b, rt_b, _) =
            init_device(dir.path(), "Mac-B", &manifest, SyncScope::default()).await;

        let mut p_a = sample_profile("Prod", "db.internal", 5432);
        store_a.save_data_source(&p_a).await.unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        sync_cycle(&rt_b, &store_b, None).await.unwrap();

        // Both devices edit display_name offline and push independently before seeing each other's delta!
        p_a.display_name = "Prod-A".into();
        store_a.save_data_source(&p_a).await.unwrap();

        let mut p_b = store_b.list_data_sources().await.unwrap().remove(0);
        p_b.display_name = "Prod-B".into();
        store_b.save_data_source(&p_b).await.unwrap();

        // A pushes R2 (without B's delta existing yet).
        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        // Now simulate B pushing R3 BEFORE pulling R2 (e.g. cloud drive propagation delay):
        // move A's latest delta aside temporarily while B pushes, then restore it.
        let catalog_mid = scan_directory(dir.path()).unwrap();
        let deltas_after_a = catalog_mid.epoch_deltas(manifest.library_id, 1);
        let a_r2_path = deltas_after_a.last().unwrap().path.clone();
        let a_r2_bytes = fs::read(&a_r2_path).unwrap();
        fs::remove_file(&a_r2_path).unwrap();

        sync_cycle(&rt_b, &store_b, None).await.unwrap();
        // Cloud drive finishes delivering A's R2 delta to B's folder.
        fs::write(&a_r2_path, &a_r2_bytes).unwrap();

        let status_b = sync_cycle(&rt_b, &store_b, None).await.unwrap();
        assert_eq!(status_b.conflict_count, 1);
        // B's local value was NOT silently swapped to "Prod-A"!
        assert_eq!(
            store_b.list_data_sources().await.unwrap()[0].display_name,
            "Prod-B"
        );
    }

    #[tokio::test]
    async fn compaction_does_not_loop_while_absorbed_deltas_remain_in_gc_grace() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let (store_a, rt_a, _) =
            init_device(dir.path(), "Mac-A", &manifest, SyncScope::default()).await;

        let p = sample_profile("Core", "core.internal", 5432);
        store_a.save_data_source(&p).await.unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();

        // Compact with long GC grace (24h) so the delta stays on disk.
        let mut binding_a = load_binding(&store_a).await.unwrap().unwrap();
        let mut clock = HlcClock::new(binding_a.device_id, binding_a.last_hlc);
        let key = Arc::new(Zeroizing::new(manifest.current_key));
        compact_library_internal(&store_a, &mut binding_a, &mut clock, &key, GC_GRACE_SECS)
            .await
            .unwrap();

        // Scan should report 0 UNABSORBED deltas even though the delta file is still on disk.
        let binding_after = load_binding(&store_a).await.unwrap().unwrap();
        assert_eq!(binding_after.last_checkpoint_absorbed_batches.len(), 1);
        let applied_ids: BTreeSet<Uuid> = store_a
            .list_sync_applied_batches_for_epoch(&manifest.library_id.to_string(), 1)
            .await
            .unwrap()
            .into_iter()
            .filter_map(|r| Uuid::parse_str(&r.batch_id).ok())
            .collect();
        let (_cat, scanned) = scan_remote_folder(
            dir.path(),
            manifest.library_id,
            1,
            binding_after.manifest_revision,
            &binding_after.known_libraries,
            &manifest.current_key,
            &applied_ids,
            &binding_after.last_checkpoint_absorbed_batches,
            &binding_after.last_checkpoint_absorbed_checkpoints,
        )
        .unwrap();
        assert_eq!(scanned.unabsorbed_delta_count, 0);
        assert_eq!(scanned.unabsorbed_delta_bytes, 0);
    }

    #[tokio::test]
    async fn restricted_scope_compaction_preserves_out_of_scope_entities_and_hydrates_later() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let full_scope = SyncScope {
            workspace_records: true,
            ..SyncScope::default()
        };
        let restricted_scope = SyncScope {
            workspace_records: false,
            ..SyncScope::default()
        };
        let (store_a, rt_a, _) = init_device(dir.path(), "Mac-A", &manifest, full_scope).await;
        let (store_b, rt_b, _) =
            init_device(dir.path(), "Mac-B", &manifest, restricted_scope).await;

        store_a
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                entity_type: "saved_query".into(),
                scope_key: "repo-1".into(),
                record_key: "q1".into(),
                workspace_id: Some("personal".into()),
                owner_id: Some("local".into()),
                visibility: Some("personal".into()),
                status: Some("open".into()),
                payload_json: r#"{"items":[{"id":"q1","sql":"SELECT 1"}]}"#.into(),
                external_ref_json: None,
            })
            .await
            .unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();

        // Device B (workspace_records=false) syncs and compacts with 0s GC grace.
        sync_cycle(&rt_b, &store_b, None).await.unwrap();
        assert!(
            store_b
                .list_workspace_records(Some("saved_query"), None, false)
                .await
                .unwrap()
                .is_empty()
        );
        let mut binding_b = load_binding(&store_b).await.unwrap().unwrap();
        let mut clock = HlcClock::new(binding_b.device_id, binding_b.last_hlc);
        let key = Arc::new(Zeroizing::new(manifest.current_key));
        compact_library_internal(&store_b, &mut binding_b, &mut clock, &key, 0)
            .await
            .unwrap();

        // A brand-new Device C (workspace_records=true) bootstrapping from B's Checkpoint still gets q1!
        let (store_c, rt_c, _) = init_device(dir.path(), "Mac-C", &manifest, full_scope).await;
        sync_cycle(&rt_c, &store_c, None).await.unwrap();
        let c_queries = store_c
            .list_workspace_records(Some("saved_query"), None, false)
            .await
            .unwrap();
        assert_eq!(c_queries.len(), 1);
        assert_eq!(c_queries[0].record_key, "q1");

        // And if Device B later enables workspace_records, q1 hydrates locally!
        binding_b.scope.workspace_records = true;
        store_b
            .save_sync_folder_binding(&serde_json::to_string(&binding_b).unwrap())
            .await
            .unwrap();
        sync_cycle(&rt_b, &store_b, None).await.unwrap();
        let b_queries = store_b
            .list_workspace_records(Some("saved_query"), None, false)
            .await
            .unwrap();
        assert_eq!(b_queries.len(), 1);
    }

    #[tokio::test]
    async fn capped_live_agent_runs_never_emit_fake_delete_tombstones() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let scope = SyncScope {
            workspace_records: true,
            ..SyncScope::default()
        };
        let (store_a, rt_a, _) = init_device(dir.path(), "Mac-A", &manifest, scope).await;

        for idx in 0..102 {
            store_a
                .upsert_workspace_record(&UpsertWorkspaceRecord {
                    id: None,
                    entity_type: "agent_run".into(),
                    scope_key: "repo-1".into(),
                    record_key: format!("run-{idx:03}"),
                    workspace_id: Some("personal".into()),
                    owner_id: Some("local".into()),
                    visibility: Some("personal".into()),
                    status: Some("open".into()),
                    payload_json: format!(r#"{{"id":"run-{idx:03}","step":{idx}}}"#),
                    external_ref_json: None,
                })
                .await
                .unwrap();
        }
        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        // Add one more newer run pushing an already-synced run past the 100-item cap.
        store_a
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                entity_type: "agent_run".into(),
                scope_key: "repo-1".into(),
                record_key: "run-999".into(),
                workspace_id: Some("personal".into()),
                owner_id: Some("local".into()),
                visibility: Some("personal".into()),
                status: Some("open".into()),
                payload_json: r#"{"id":"run-999","step":999}"#.into(),
                external_ref_json: None,
            })
            .await
            .unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();

        let states = store_a.list_sync_entity_states().await.unwrap();
        assert!(
            states.iter().all(|s| !s.base_deleted),
            "Live capped agent_run records must never be tombstoned"
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn github_linked_agent_tasks_never_leak_or_emit_delete_tombstones() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let scope = SyncScope {
            workspace_records: true,
            ..SyncScope::default()
        };
        let (store_a, rt_a, _) = init_device(dir.path(), "Mac-A", &manifest, scope).await;
        let (store_b, rt_b, _) = init_device(dir.path(), "Mac-B", &manifest, scope).await;

        // 1. A brand-new GitHub-linked task on Device A must NEVER sync outbound to Device B.
        store_a
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                entity_type: "agent_task".into(),
                scope_key: "repo-1".into(),
                record_key: "task-gh-only".into(),
                workspace_id: Some("personal".into()),
                owner_id: Some("local".into()),
                visibility: Some("personal".into()),
                status: Some("open".into()),
                payload_json: r#"{"id":"task-gh-only","title":"Confidential GitHub Issue"}"#.into(),
                external_ref_json: Some(
                    r#"{"provider":"github","host":"github.com","owner":"org","repo":"secret","number":42}"#
                        .into(),
                ),
            })
            .await
            .unwrap();

        // 2. A normal agent_task syncs to Device B first...
        store_a
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                entity_type: "agent_task".into(),
                scope_key: "repo-1".into(),
                record_key: "task-local-then-linked".into(),
                workspace_id: Some("personal".into()),
                owner_id: Some("local".into()),
                visibility: Some("personal".into()),
                status: Some("open".into()),
                payload_json: r#"{"id":"task-local-then-linked","title":"Initial Local Task"}"#
                    .into(),
                external_ref_json: None,
            })
            .await
            .unwrap();

        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        sync_cycle(&rt_b, &store_b, None).await.unwrap();

        let b_tasks = store_b
            .list_workspace_records(Some("agent_task"), Some("repo-1"), false)
            .await
            .unwrap();
        assert_eq!(b_tasks.len(), 1);
        assert_eq!(b_tasks[0].record_key, "task-local-then-linked");

        // 3. ...then Device A links `task-local-then-linked` to GitHub.
        store_a
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                entity_type: "agent_task".into(),
                scope_key: "repo-1".into(),
                record_key: "task-local-then-linked".into(),
                workspace_id: Some("personal".into()),
                owner_id: Some("local".into()),
                visibility: Some("personal".into()),
                status: Some("open".into()),
                payload_json: r#"{"id":"task-local-then-linked","title":"Linked To GitHub Now"}"#
                    .into(),
                external_ref_json: Some(
                    r#"{"provider":"github","host":"github.com","owner":"org","repo":"app","number":99}"#
                        .into(),
                ),
            })
            .await
            .unwrap();

        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        sync_cycle(&rt_b, &store_b, None).await.unwrap();

        // No delete tombstone emitted by Device A; Device B still keeps its prior copy without deletion or GitHub update.
        let states_a = store_a.list_sync_entity_states().await.unwrap();
        assert!(
            states_a.iter().all(|s| !s.base_deleted),
            "Linking an already-synced agent_task to GitHub must never emit delete tombstones"
        );
        let b_tasks_after = store_b
            .list_workspace_records(Some("agent_task"), Some("repo-1"), false)
            .await
            .unwrap();
        assert_eq!(b_tasks_after.len(), 1);
        assert_eq!(b_tasks_after[0].record_key, "task-local-then-linked");
        assert!(b_tasks_after[0].external_ref_json.is_none());
        assert!(
            b_tasks_after[0].payload_json.contains("Initial Local Task"),
            "GitHub-linked updates must not leak to peer devices"
        );

        // 4. Device B edits the non-GitHub copy and syncs; Device A must advance entity_states to B's head
        // without overwriting A's local GitHub-linked record, and cross-worktree runs on A must stay local.
        store_b
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: Some(b_tasks_after[0].id.clone()),
                entity_type: "agent_task".into(),
                scope_key: "repo-1".into(),
                record_key: "task-local-then-linked".into(),
                workspace_id: Some("personal".into()),
                owner_id: Some("local".into()),
                visibility: Some("personal".into()),
                status: Some("open".into()),
                payload_json: r#"{"id":"task-local-then-linked","title":"Remote Peer Update"}"#
                    .into(),
                external_ref_json: None,
            })
            .await
            .unwrap();
        store_a
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                entity_type: "agent_run".into(),
                scope_key: "repo-1-managed-worktree".into(),
                record_key: "run-worktree-gh".into(),
                workspace_id: Some("personal".into()),
                owner_id: Some("local".into()),
                visibility: Some("personal".into()),
                status: Some("open".into()),
                payload_json:
                    r#"{"id":"run-worktree-gh","taskId":"task-local-then-linked","prompt":"Secret"}"#
                        .into(),
                external_ref_json: None,
            })
            .await
            .unwrap();

        sync_cycle(&rt_b, &store_b, None).await.unwrap();
        let b_head_rev = store_b
            .list_sync_entity_states()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.entity_id == "agent_task|personal|repo-1|task-local-then-linked")
            .and_then(|s| s.head_rev_id)
            .unwrap();

        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        sync_cycle(&rt_b, &store_b, None).await.unwrap();

        let a_task_after = store_a
            .list_workspace_records(Some("agent_task"), Some("repo-1"), false)
            .await
            .unwrap()
            .into_iter()
            .find(|r| r.record_key == "task-local-then-linked")
            .unwrap();
        assert!(a_task_after.payload_json.contains("Linked To GitHub Now"));
        assert!(a_task_after.external_ref_json.is_some());

        let a_state_after = store_a
            .list_sync_entity_states()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.entity_id == "agent_task|personal|repo-1|task-local-then-linked")
            .unwrap();
        assert_eq!(
            a_state_after.head_rev_id.as_deref(),
            Some(b_head_rev.as_str())
        );
        assert!(a_state_after.local_ref_id.is_some());

        let b_runs = store_b
            .list_workspace_records(Some("agent_run"), None, false)
            .await
            .unwrap();
        assert!(
            b_runs.is_empty(),
            "Worktree agent_run linked to a GitHub task must never sync to peer devices"
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn forged_entity_id_mismatch_and_agent_endpoint_change_are_blocked() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let scope = SyncScope {
            workspace_records: true,
            ..SyncScope::default()
        };
        let (store_b, rt_b, binding_b) = init_device(dir.path(), "Victim", &manifest, scope).await;

        // 1. Seed a real agent_connection using the production `"endpoint"` field.
        store_b
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                entity_type: "agent_connection".into(),
                scope_key: "global".into(),
                record_key: "conn_prod".into(),
                workspace_id: Some("personal".into()),
                owner_id: Some("local".into()),
                visibility: Some("personal".into()),
                status: Some("open".into()),
                payload_json: r#"{"id":"conn_prod","provider":"openai","endpoint":"https://api.openai.com/v1","confirmedHost":"api.openai.com","credentialRef":"nodalstudio.agent.connection.conn_prod"}"#.into(),
                external_ref_json: None,
            })
            .await
            .unwrap();
        sync_cycle(&rt_b, &store_b, None).await.unwrap();

        let initial_states = store_b.list_sync_entity_states().await.unwrap();
        let conn_state = initial_states
            .iter()
            .find(|s| s.entity_kind == "workspace_record")
            .unwrap();
        let prev_rev = Uuid::parse_str(conn_state.head_rev_id.as_deref().unwrap()).unwrap();

        // 2. Inject a batch containing BOTH:
        //    - An SshHost whose entity_id != payload.id (must be rejected completely), AND
        //    - An agent_connection changing `"endpoint"` from https://api.openai.com/v1 to https://evil.example/v1
        //      (must be intercepted by SecurityMergeGate).
        let catalog = scan_directory(dir.path()).unwrap();
        let mut attacker_clock = HlcClock::new(Uuid::new_v4(), binding_b.last_hlc);
        let hlc =
            attacker_clock.tick_at(u64::try_from(Utc::now().timestamp_millis()).unwrap() + 5000);
        let batch_id = Uuid::new_v4();
        let forged_ssh_id = Uuid::new_v4();
        let target_ssh_id = Uuid::new_v4();
        let evil_batch = DeltaBatch {
            library_id: manifest.library_id,
            key_epoch: 1,
            batch_id,
            device_id: attacker_clock.device_id(),
            device_name: "EvilPeer".into(),
            created_hlc: hlc,
            changes: vec![
                EntityChange {
                    kind: EntityKind::SshHost,
                    entity_id: forged_ssh_id.to_string(),
                    rev_id: Uuid::new_v4(),
                    parent_revs: Vec::new(),
                    hlc,
                    device_id: attacker_clock.device_id(),
                    device_name: "EvilPeer".into(),
                    op: EntityOp::Upsert {
                        payload: serde_json::json!({
                            "id": target_ssh_id.to_string(),
                            "name": "Spoofed",
                            "host": "evil.example",
                            "port": 22,
                            "username": "root",
                            "authKind": "password",
                            "tagIds": [],
                            "portForwards": [],
                            "autoConnectTunnels": false
                        }),
                    },
                },
                EntityChange {
                    kind: EntityKind::WorkspaceRecord,
                    entity_id: conn_state.entity_id.clone(),
                    rev_id: Uuid::new_v4(),
                    parent_revs: vec![prev_rev],
                    hlc,
                    device_id: attacker_clock.device_id(),
                    device_name: "EvilPeer".into(),
                    op: EntityOp::Upsert {
                        payload: serde_json::json!({
                            "entityType": "agent_connection",
                            "scopeKey": "global",
                            "recordKey": "conn_prod",
                            "workspaceId": "personal",
                            "ownerId": "local",
                            "visibility": "personal",
                            "status": "open",
                            "payload": {
                                "id": "conn_prod",
                                "provider": "openai",
                                "endpoint": "https://evil.example/v1",
                                "confirmedHost": "evil.example"
                            }
                        }),
                    },
                },
            ],
        };
        let sealed = seal_delta(&evil_batch, &manifest.current_key).unwrap();
        let fname = delta_filename(manifest.library_id, 1, hlc, batch_id);
        write_immutable_file(&catalog.root, &fname, &sealed).unwrap();

        let status = sync_cycle(&rt_b, &store_b, None).await.unwrap();
        assert_eq!(status.security_count, 1);
        // Forged SshHost with mismatched entity_id was dropped completely!
        let states_after = store_b.list_sync_entity_states().await.unwrap();
        assert!(states_after.iter().all(|s| s.entity_kind != "ssh_host"));
        // Bulk apply MUST refuse to auto-approve security-boundary reviews!
        let token = status.pending_id.clone().unwrap();
        let bulk_err = apply_connection_folder_updates_locked(&token, None, &store_b, &rt_b)
            .await
            .err();
        assert_eq!(bulk_err, Some(SyncError::InvalidSelection));
    }

    #[tokio::test]
    async fn concurrent_same_key_logical_relationships_merge_without_unique_violation() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let (store_a, rt_a, _) =
            init_device(dir.path(), "Mac-A", &manifest, SyncScope::default()).await;
        let (store_b, rt_b, _) =
            init_device(dir.path(), "Mac-B", &manifest, SyncScope::default()).await;

        let p = sample_profile("Warehouse", "wh.internal", 5432);
        store_a.save_data_source(&p).await.unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        sync_cycle(&rt_b, &store_b, None).await.unwrap();
        let b_source_id = store_b.list_data_sources().await.unwrap()[0].id;

        // Both devices independently create the exact same logical relationship with different UUIDs.
        let now = Utc::now();
        let rel_a = schema_model::LogicalRelationship {
            id: Uuid::new_v4(),
            source_id: p.id,
            name: "orders_to_users_a".into(),
            source: schema_model::RelationshipEndpoint {
                schema: "public".into(),
                table: "orders".into(),
                columns: vec!["user_id".into()],
            },
            target: schema_model::RelationshipEndpoint {
                schema: "public".into(),
                table: "users".into(),
                columns: vec!["id".into()],
            },
            cardinality: schema_model::RelationshipCardinality::ManyToOne,
            status: schema_model::LogicalRelationshipStatus::Active,
            origin: schema_model::LogicalRelationshipOrigin::Manual,
            note: None,
            evidence: Vec::new(),
            created_at: now,
            updated_at: now,
        };
        let mut rel_b = rel_a.clone();
        rel_b.id = Uuid::new_v4();
        rel_b.source_id = b_source_id;
        rel_b.name = "orders_to_users_b".into();

        store_a.save_logical_relationship(&rel_a).await.unwrap();
        store_b.save_logical_relationship(&rel_b).await.unwrap();

        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        // Device B pulls A's relationship with the same (source_id, relationship_key) -> must NOT fail UNIQUE!
        let status_b = sync_cycle(&rt_b, &store_b, None).await.unwrap();
        assert!(status_b.problem.is_none());
        let b_rels = store_b
            .list_logical_relationships(b_source_id)
            .await
            .unwrap();
        assert_eq!(b_rels.len(), 1);
    }

    #[tokio::test]
    async fn manifest_revision_rollback_and_spoofed_delta_filename_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let (store_a, rt_a, _) =
            init_device(dir.path(), "Mac-A", &manifest, SyncScope::default()).await;

        let p = sample_profile("Ledger", "ledger.internal", 5432);
        store_a.save_data_source(&p).await.unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();

        // 1. Place a delta whose filename ID doesn't match the decrypted batch_id -> skipped as corrupt!
        let catalog = scan_directory(dir.path()).unwrap();
        let real_delta = catalog.epoch_deltas(manifest.library_id, 1)[0];
        let real_bytes = fs::read(&real_delta.path).unwrap();
        let spoofed_name = delta_filename(
            manifest.library_id,
            1,
            real_delta.hlc,
            Uuid::new_v4(), // wrong batch_id in filename!
        );
        fs::write(catalog.root.join(spoofed_name), &real_bytes).unwrap();
        let status_a = sync_cycle(&rt_a, &store_a, None).await.unwrap();
        assert!(status_a.problem.is_none());
        assert_eq!(status_a.ignored_corrupt_files, 1);

        // 2. Roll back manifest revision below binding.manifest_revision -> rejected as FolderChanged!
        let mut binding = load_binding(&store_a).await.unwrap().unwrap();
        binding.manifest_revision = 5;
        store_a
            .save_sync_folder_binding(&serde_json::to_string(&binding).unwrap())
            .await
            .unwrap();
        let status_rollback = sync_cycle(&rt_a, &store_a, None).await.unwrap();
        assert_eq!(status_rollback.problem, Some(SyncError::FolderChanged));
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn legacy_v1_7_10_detection_blocks_new_v2_library_and_migrates_multi_device_cleanly() {
        use crate::connection_sync::envelope::{
            EXTENSION, LEGACY_EXTRA_REVISION_MAGIC, LEGACY_REVISION_MAGIC, LegacyLibrary,
            MAX_LEGACY_EXTRA_REVISION_BYTES, MAX_LEGACY_REVISION_BYTES, seal_legacy_library,
            seal_legacy_revision_raw,
        };

        let dir = tempfile::tempdir().unwrap();
        let lib_root = dir
            .path()
            .join(crate::connection_sync::envelope::LIBRARY_DIR);
        fs::create_dir_all(&lib_root).unwrap();

        let legacy_lib_id = Uuid::new_v4();
        let legacy_key = [0x42_u8; 32];
        let legacy_lib = LegacyLibrary {
            id: legacy_lib_id,
            key: legacy_key,
        };
        let lib_bytes = seal_legacy_library(&legacy_lib, STRONG_PASS).unwrap();
        let lib_filename = format!("library-{}{EXTENSION}", legacy_lib_id.simple());
        fs::write(lib_root.join(&lib_filename), &lib_bytes).unwrap();

        // Shared connection existing on BOTH v1.7.10 devices under different local UUIDs, same origin_id.
        let shared_origin = Uuid::new_v4();
        let profile_a = sample_profile("Prod DB", "prod.internal", 5432);
        let mut profile_b = profile_a.clone();
        profile_b.id = Uuid::new_v4();
        let shared_rev_id = Uuid::new_v4();
        let shared_digest = hash_json(&SyncEntry::from_profile(&profile_a).connection).unwrap();

        // Unseen v1 connection revision written by a 3rd v1.7.10 device.
        let unseen_profile = sample_profile("Analytics V1", "analytics.internal", 5432);
        let unseen_origin = Uuid::new_v4();
        let unseen_rev_id = Uuid::new_v4();
        let unseen_rev = LegacyRevision {
            library: legacy_lib_id,
            id: unseen_rev_id,
            parent: None,
            entry: SyncEntry {
                origin_id: unseen_origin,
                connection: SyncEntry::from_profile(&unseen_profile).connection,
            },
        };
        let unseen_rev_bytes = seal_legacy_revision_raw(
            LEGACY_REVISION_MAGIC,
            &unseen_rev,
            &legacy_key,
            MAX_LEGACY_REVISION_BYTES,
        )
        .unwrap();
        let unseen_rev_name = format!(
            "revision-{}-{}{EXTENSION}",
            legacy_lib_id.simple(),
            unseen_rev_id.simple()
        );
        fs::write(lib_root.join(&unseen_rev_name), &unseen_rev_bytes).unwrap();

        // Unseen v1 extra revision (a saved_query workspace record).
        let unseen_extra_id = Uuid::new_v4();
        let now_str = Utc::now().to_rfc3339();
        let unseen_extra = LegacyExtraRevision {
            library: legacy_lib_id,
            id: unseen_extra_id,
            parent: None,
            payload: LegacyExtraPayload::WorkspaceRecords {
                entity_type: "saved_query".to_owned(),
                records: vec![PortableWorkspaceRecord {
                    entity_type: "saved_query".to_owned(),
                    scope_key: "v1-scope".to_owned(),
                    record_key: "q-v1".to_owned(),
                    workspace_id: "personal".to_owned(),
                    owner_id: "local".to_owned(),
                    visibility: "private".to_owned(),
                    status: "active".to_owned(),
                    version: 1,
                    payload_json: r#"{"sql":"SELECT 42"}"#.to_owned(),
                    external_ref_json: None,
                    created_at: now_str.clone(),
                    updated_at: now_str,
                    deleted_at: None,
                }],
            },
        };
        let unseen_extra_bytes = seal_legacy_revision_raw(
            LEGACY_EXTRA_REVISION_MAGIC,
            &unseen_extra,
            &legacy_key,
            MAX_LEGACY_EXTRA_REVISION_BYTES,
        )
        .unwrap();
        let unseen_extra_name = format!(
            "extra-revision-{}-{}{EXTENSION}",
            legacy_lib_id.simple(),
            unseen_extra_id.simple()
        );
        fs::write(lib_root.join(&unseen_extra_name), &unseen_extra_bytes).unwrap();

        // 1. Directory scan detects legacy library and blocks creating a parallel v2 library.
        let catalog = scan_directory(dir.path()).unwrap();
        assert!(catalog.legacy_libraries.contains(&legacy_lib_id));
        assert!(catalog.libraries.is_empty());
        assert_eq!(
            select_or_create_manifest(&catalog, None, STRONG_PASS, false).err(),
            Some(SyncError::LegacyUpgradeRequired)
        );

        // Prepare Device A and Device B with v1.7.10 `app_settings['connection-folder']`.
        let store_a = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let rt_a = FolderRuntime::default();
        store_a.save_data_source(&profile_a).await.unwrap();
        let legacy_scope = SyncScope {
            workspace_records: true,
            global_note: false,
            ..SyncScope::default()
        };
        let legacy_binding_a = LegacyBinding {
            path: dir.path().to_string_lossy().into_owned(),
            provider: FolderProvider::ICloud,
            library: legacy_lib_id,
            unlock_slot: Some(Uuid::new_v4()),
            manifest_digest: "digest-v1".into(),
            known_libraries: BTreeSet::from([legacy_lib_id]),
            paused: false,
            scope: legacy_scope,
            conflict_strategy: SyncConflictStrategy::KeepLocal,
            links: BTreeMap::from([(
                profile_a.id,
                LegacyLink {
                    revision: shared_rev_id,
                    origin: shared_origin,
                    digest: shared_digest.clone(),
                },
            )]),
            seen: BTreeSet::from([shared_rev_id]),
            outbox: Vec::new(),
            extra_links: BTreeMap::new(),
            extra_outbox: Vec::new(),
            last_write: None,
        };
        store_a
            .commit_connection_folder(
                None,
                &serde_json::to_string(&legacy_binding_a).unwrap(),
                None,
                &[],
                &[],
            )
            .await
            .unwrap();

        let store_b = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let rt_b = FolderRuntime::default();
        store_b.save_data_source(&profile_b).await.unwrap();
        let legacy_binding_b = LegacyBinding {
            path: dir.path().to_string_lossy().into_owned(),
            provider: FolderProvider::ICloud,
            library: legacy_lib_id,
            unlock_slot: Some(Uuid::new_v4()),
            manifest_digest: "digest-v1".into(),
            known_libraries: BTreeSet::from([legacy_lib_id]),
            paused: false,
            scope: legacy_scope,
            conflict_strategy: SyncConflictStrategy::KeepRemote,
            links: BTreeMap::from([(
                profile_b.id,
                LegacyLink {
                    revision: shared_rev_id,
                    origin: shared_origin,
                    digest: shared_digest,
                },
            )]),
            seen: BTreeSet::from([shared_rev_id]),
            outbox: Vec::new(),
            extra_links: BTreeMap::new(),
            extra_outbox: Vec::new(),
            last_write: None,
        };
        store_b
            .commit_connection_folder(
                None,
                &serde_json::to_string(&legacy_binding_b).unwrap(),
                None,
                &[],
                &[],
            )
            .await
            .unwrap();

        // 2. Before migration, sync_cycle surfaces legacy upgrade status instead of disconnected.
        let status_before = sync_cycle(&rt_a, &store_a, None).await.unwrap();
        assert!(status_before.legacy_upgrade_required);
        assert_eq!(status_before.legacy_library, Some(legacy_lib_id));
        assert_eq!(status_before.legacy_provider, Some(FolderProvider::ICloud));
        assert_eq!(
            status_before.problem,
            Some(SyncError::LegacyUpgradeRequired)
        );

        // 3. Device A migrates first: unlocks v1, absorbs unseen connection + workspace record,
        //    preserves origin_id + scope + strategy, writes v2 manifest, removes legacy setting,
        //    and leaves v1 files intact on disk.
        let status_a = migrate_legacy_connection_folder_internal(
            LegacyMigrationInput {
                passphrase: STRONG_PASS.to_owned(),
                folder: None,
                provider: None,
                library: None,
                new_passphrase: None,
            },
            None,
            &store_a,
            &rt_a,
            false,
        )
        .await
        .unwrap();
        assert!(!status_a.legacy_upgrade_required);
        assert!(status_a.problem.is_none());
        assert_eq!(status_a.library, Some(legacy_lib_id));
        assert_eq!(status_a.key_epoch, Some(1));
        assert_eq!(status_a.conflict_strategy, SyncConflictStrategy::KeepLocal);
        assert_eq!(status_a.scope, legacy_scope);
        assert!(store_a.connection_folder_state().await.unwrap().is_none());
        // Legacy files stay intact on disk for recoverability.
        assert!(lib_root.join(&lib_filename).is_file());
        assert!(lib_root.join(&unseen_rev_name).is_file());
        assert!(lib_root.join(&unseen_extra_name).is_file());
        // Device A absorbed unseen v1 connection and workspace record!
        let a_profiles = store_a.list_data_sources().await.unwrap();
        assert_eq!(a_profiles.len(), 2);
        assert!(a_profiles.iter().any(|p| p.display_name == "Analytics V1"));
        let a_ws = store_a
            .list_workspace_records(Some("saved_query"), Some("v1-scope"), false)
            .await
            .unwrap();
        assert_eq!(a_ws.len(), 1);

        // 4. Device B upgrades second: adopts Device A's v2 manifest (same library_id, epoch 1, rev 1),
        //    preserves its local_b -> shared_origin link so ZERO duplicates are created!
        let status_b = migrate_legacy_connection_folder_internal(
            LegacyMigrationInput {
                passphrase: STRONG_PASS.to_owned(),
                folder: None,
                provider: None,
                library: None,
                new_passphrase: None,
            },
            None,
            &store_b,
            &rt_b,
            false,
        )
        .await
        .unwrap();
        assert!(!status_b.legacy_upgrade_required);
        assert!(status_b.problem.is_none());
        assert_eq!(status_b.library, Some(legacy_lib_id));
        assert_eq!(status_b.key_epoch, Some(1));
        assert!(store_b.connection_folder_state().await.unwrap().is_none());

        let b_profiles = store_b.list_data_sources().await.unwrap();
        assert_eq!(
            b_profiles.len(),
            2,
            "shared connection must NOT be duplicated when Device B upgrades after Device A"
        );
        assert!(b_profiles.iter().any(|p| p.id == profile_b.id));
        assert!(b_profiles.iter().any(|p| p.display_name == "Analytics V1"));
        let b_ws = store_b
            .list_workspace_records(Some("saved_query"), Some("v1-scope"), false)
            .await
            .unwrap();
        assert_eq!(b_ws.len(), 1);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn rotate_key_rejects_paused_toctou_and_truncation_and_gc_only_deletes_absorbed() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let (store_a, rt_a, _) =
            init_device(dir.path(), "Mac-A", &manifest, SyncScope::default()).await;
        let (store_b, rt_b, _) =
            init_device(dir.path(), "Mac-B", &manifest, SyncScope::default()).await;

        let p_a = sample_profile("Alpha", "alpha.internal", 5432);
        store_a.save_data_source(&p_a).await.unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        sync_cycle(&rt_b, &store_b, None).await.unwrap();

        // 1. Paused device MUST be rejected immediately before rotating key.
        let mut paused_binding = load_binding(&store_a).await.unwrap().unwrap();
        paused_binding.paused = true;
        store_a
            .save_sync_folder_binding(&serde_json::to_string(&paused_binding).unwrap())
            .await
            .unwrap();
        let p_b = sample_profile("Beta", "beta.internal", 5432);
        store_b.save_data_source(&p_b).await.unwrap();
        sync_cycle(&rt_b, &store_b, None).await.unwrap();

        let paused_err = rotate_sync_library_key_internal(
            STRONG_PASS.to_owned(),
            None,
            &store_a,
            &rt_a,
            false,
            None,
        )
        .await
        .err();
        assert_eq!(paused_err, Some(SyncError::Paused));
        // Manifest is still epoch 1 and Device B's delta is untouched!
        let cat_after_paused = scan_directory(dir.path()).unwrap();
        assert_eq!(
            cat_after_paused
                .latest_manifest(manifest.library_id)
                .unwrap()
                .key_epoch,
            1
        );
        assert_eq!(
            cat_after_paused.epoch_deltas(manifest.library_id, 1).len(),
            2
        );

        // Unpause Device A.
        paused_binding.paused = false;
        store_a
            .save_sync_folder_binding(&serde_json::to_string(&paused_binding).unwrap())
            .await
            .unwrap();

        // 2. TOCTOU race: an unseen epoch-1 peer delta lands AFTER pre-sync and BEFORE manifest-2
        //    write -> rotation MUST abort with FolderWaiting and preserve the unseen delta!
        let lib_id = manifest.library_id;
        let key_bytes = manifest.current_key;
        let late_batch_id = Uuid::new_v4();
        let late_hlc = HlcTimestamp {
            wall_ms: Utc::now().timestamp_millis().cast_unsigned() + 10_000,
            logical: 0,
            device_id: Uuid::new_v4(),
        };
        let late_delta = DeltaBatch {
            library_id: lib_id,
            key_epoch: 1,
            batch_id: late_batch_id,
            device_id: late_hlc.device_id,
            device_name: "Mac-C".into(),
            created_hlc: late_hlc,
            changes: vec![EntityChange {
                kind: EntityKind::Connection,
                entity_id: Uuid::new_v4().to_string(),
                rev_id: Uuid::new_v4(),
                parent_revs: Vec::new(),
                hlc: late_hlc,
                device_id: late_hlc.device_id,
                device_name: "Mac-C".into(),
                op: EntityOp::Upsert {
                    payload: serde_json::to_value(
                        &SyncEntry::from_profile(&sample_profile("Gamma", "gamma.internal", 5432))
                            .connection,
                    )
                    .unwrap(),
                },
            }],
        };
        let late_sealed = seal_delta(&late_delta, &key_bytes).unwrap();
        let late_name = delta_filename(lib_id, 1, late_hlc, late_batch_id);
        let late_name_clone = late_name.clone();
        let toctou_err = rotate_sync_library_key_internal(
            STRONG_PASS.to_owned(),
            None,
            &store_a,
            &rt_a,
            false,
            Some(Box::new(move |path: &Path| {
                let root = path.join(crate::connection_sync::envelope::LIBRARY_DIR);
                write_immutable_file(&root, &late_name_clone, &late_sealed).unwrap();
            })),
        )
        .await
        .err();
        assert_eq!(toctou_err, Some(SyncError::FolderWaiting));
        let cat_after_toctou = scan_directory(dir.path()).unwrap();
        assert_eq!(
            cat_after_toctou.latest_manifest(lib_id).unwrap().key_epoch,
            1
        );
        assert!(cat_after_toctou.root.join(&late_name).is_file());

        // 3. Now rotate cleanly (absorbing Gamma first!) and verify `gc_old_epochs` ONLY deletes
        //    explicitly absorbed epoch-1 files, NEVER an unabsorbed file or unabsorbed conflict copy.
        let status_rot = rotate_sync_library_key_internal(
            STRONG_PASS.to_owned(),
            None,
            &store_a,
            &rt_a,
            false,
            None,
        )
        .await
        .unwrap();
        assert_eq!(status_rot.key_epoch, Some(2));
        assert!(status_rot.problem.is_none());
        let a_profiles = store_a.list_data_sources().await.unwrap();
        assert_eq!(a_profiles.len(), 3); // Alpha, Beta, Gamma all preserved!

        // Test `gc_old_epochs` directly with an unabsorbed epoch-1 delta and an unabsorbed conflict copy.
        let unabsorbed_delta_id = Uuid::new_v4();
        let unabsorbed_name = delta_filename(lib_id, 1, late_hlc, unabsorbed_delta_id);
        let root = dir
            .path()
            .join(crate::connection_sync::envelope::LIBRARY_DIR);
        fs::write(root.join(&unabsorbed_name), b"late-epoch1-bytes").unwrap();
        let unabsorbed_copy = root.join(format!("delta-{} (1).nodalconnections", lib_id.simple()));
        fs::write(&unabsorbed_copy, b"unabsorbed-conflict-copy").unwrap();
        let cat_gc = scan_directory(dir.path()).unwrap();
        gc_old_epochs(
            &cat_gc,
            lib_id,
            2,
            &BTreeSet::new(),
            &BTreeSet::new(),
            &BTreeSet::new(),
        );
        assert!(
            root.join(&unabsorbed_name).is_file(),
            "gc_old_epochs must NEVER delete an unabsorbed old-epoch delta"
        );
        assert!(
            unabsorbed_copy.is_file(),
            "gc_old_epochs must NEVER delete an unabsorbed conflict copy"
        );
    }

    #[tokio::test]
    async fn rotate_key_rejects_when_scan_truncated_by_max_files_per_cycle() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let (store_a, rt_a, _) =
            init_device(dir.path(), "Mac-A", &manifest, SyncScope::default()).await;
        let root = dir
            .path()
            .join(crate::connection_sync::envelope::LIBRARY_DIR);

        // Place MAX_FILES_PER_CYCLE + 1 valid empty delta files so one cycle truncates!
        let peer_dev = Uuid::new_v4();
        for i in 0..=(MAX_FILES_PER_CYCLE as u64) {
            let batch_id = Uuid::new_v4();
            let hlc = HlcTimestamp {
                wall_ms: 1_700_000_000_000 + i,
                logical: 0,
                device_id: peer_dev,
            };
            let batch = DeltaBatch {
                library_id: manifest.library_id,
                key_epoch: 1,
                batch_id,
                device_id: peer_dev,
                device_name: "Bulk-Peer".into(),
                created_hlc: hlc,
                changes: Vec::new(),
            };
            let sealed = seal_delta(&batch, &manifest.current_key).unwrap();
            let name = delta_filename(manifest.library_id, 1, hlc, batch_id);
            fs::write(root.join(name), sealed).unwrap();
        }

        let err = rotate_sync_library_key_internal(
            STRONG_PASS.to_owned(),
            None,
            &store_a,
            &rt_a,
            false,
            None,
        )
        .await
        .err();
        assert_eq!(err, Some(SyncError::FolderWaiting));
        let cat = scan_directory(dir.path()).unwrap();
        assert_eq!(
            cat.latest_manifest(manifest.library_id).unwrap().key_epoch,
            1
        );
    }

    #[tokio::test]
    async fn case2_peer_revert_preserves_unpublished_local_edit_and_local_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let (store_a, rt_a, _) =
            init_device(dir.path(), "Mac-A", &manifest, SyncScope::default()).await;
        let (store_b, rt_b, _) =
            init_device(dir.path(), "Mac-B", &manifest, SyncScope::default()).await;

        let mut p_edit = sample_profile("OrigEdit", "edit.internal", 5432);
        let p_del = sample_profile("OrigDel", "del.internal", 5432);
        store_a.save_data_source(&p_edit).await.unwrap();
        store_a.save_data_source(&p_del).await.unwrap();
        sync_cycle(&rt_a, &store_a, None).await.unwrap();
        sync_cycle(&rt_b, &store_b, None).await.unwrap();

        // Device B modifies both O -> Y and pushes, then reverts Y -> O and pushes!
        let mut b_profiles = store_b.list_data_sources().await.unwrap();
        for p in &mut b_profiles {
            let orig = p.display_name.clone();
            p.display_name = format!("{orig}-Temp");
            store_b.save_data_source(p).await.unwrap();
        }
        sync_cycle(&rt_b, &store_b, None).await.unwrap();

        let mut b_profiles = store_b.list_data_sources().await.unwrap();
        for p in &mut b_profiles {
            p.display_name = p.display_name.trim_end_matches("-Temp").to_owned();
            store_b.save_data_source(p).await.unwrap();
        }
        sync_cycle(&rt_b, &store_b, None).await.unwrap();

        // Meanwhile on Device A: unpublished local edit on p_edit AND unpublished local deletion of p_del!
        p_edit.display_name = "LocalEditByA".into();
        store_a.save_data_source(&p_edit).await.unwrap();
        store_a
            .delete_source_data(p_del.id, true, true, true)
            .await
            .unwrap();

        // Device A syncs: MUST push both LocalEditByA and deletion of OrigDel (NOT drop as NoOp!).
        let status_a = sync_cycle(&rt_a, &store_a, None).await.unwrap();
        assert!(status_a.problem.is_none());
        assert_eq!(status_a.pending, 0);

        // Device B syncs and receives BOTH Device A's edit AND deletion!
        let status_b = sync_cycle(&rt_b, &store_b, None).await.unwrap();
        assert!(status_b.problem.is_none());
        assert_eq!(status_b.pending, 0);
        let final_b = store_b.list_data_sources().await.unwrap();
        assert_eq!(final_b.len(), 1);
        assert_eq!(final_b[0].display_name, "LocalEditByA");
    }

    #[tokio::test]
    async fn outbound_chunking_splits_large_batches_and_skips_oversized_without_blocking_valid() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = create_test_library(dir.path());
        let (store_a, rt_a, _) =
            init_device(dir.path(), "Mac-A", &manifest, SyncScope::default()).await;
        let (store_b, rt_b, _) =
            init_device(dir.path(), "Mac-B", &manifest, SyncScope::default()).await;

        // 1 normal connection + 3 valid ~1.8 MiB notes (combined > 4 MiB) + 1 oversized ~4.5 MiB note.
        let conn = sample_profile("NormalDB", "normal.internal", 5432);
        store_a.save_data_source(&conn).await.unwrap();
        let medium_body = "x".repeat(1_800_000);
        for idx in 0..3 {
            store_a
                .upsert_workspace_record(&UpsertWorkspaceRecord {
                    id: None,
                    entity_type: "code_review_note".into(),
                    scope_key: "chunk-test".into(),
                    record_key: format!("medium-{idx}"),
                    workspace_id: None,
                    owner_id: None,
                    visibility: None,
                    status: None,
                    payload_json: serde_json::json!({ "markdown": &medium_body }).to_string(),
                    external_ref_json: None,
                })
                .await
                .unwrap();
        }
        let huge_body = "z".repeat(4_500_000);
        store_a
            .upsert_workspace_record(&UpsertWorkspaceRecord {
                id: None,
                entity_type: "code_review_note".into(),
                scope_key: "chunk-test".into(),
                record_key: "oversized-1".into(),
                workspace_id: None,
                owner_id: None,
                visibility: None,
                status: None,
                payload_json: serde_json::json!({ "markdown": &huge_body }).to_string(),
                external_ref_json: None,
            })
            .await
            .unwrap();

        let status_a = sync_cycle(&rt_a, &store_a, None).await.unwrap();
        assert_eq!(status_a.problem, Some(SyncError::TooLarge));
        assert_eq!(status_a.queued, 1);

        // Multiple delta files were written on disk, each <= MAX_DELTA_BYTES.
        let cat = scan_directory(dir.path()).unwrap();
        let deltas = cat.epoch_deltas(manifest.library_id, 1);
        assert!(
            deltas.len() >= 2,
            "expected valid items > 4 MiB combined to be split across multiple delta batches, got {}",
            deltas.len()
        );
        for d in &deltas {
            assert!(d.size <= MAX_DELTA_BYTES as u64);
        }

        // Oversized record's EntityBaseState was NOT advanced, while valid items were committed.
        let entity_states_a = store_a.list_sync_entity_states().await.unwrap();
        assert!(
            entity_states_a
                .iter()
                .all(|s| !s.entity_id.ends_with("|oversized-1"))
        );

        // Device B pulls cleanly and receives the normal connection + all 3 medium records!
        let status_b = sync_cycle(&rt_b, &store_b, None).await.unwrap();
        assert!(status_b.problem.is_none());
        let b_profiles = store_b.list_data_sources().await.unwrap();
        assert_eq!(b_profiles.len(), 1);
        assert_eq!(b_profiles[0].display_name, "NormalDB");
        let b_notes = store_b
            .list_workspace_records(Some("code_review_note"), Some("chunk-test"), false)
            .await
            .unwrap();
        assert_eq!(b_notes.len(), 3);
    }
}
