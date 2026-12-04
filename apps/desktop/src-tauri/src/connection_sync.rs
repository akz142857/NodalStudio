//! Encrypted, credential-free snapshots for manual transfer between installations.
pub mod entity_codec;
pub mod envelope;
pub mod extras;
pub mod folder;
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{Read, Write},
    num::NonZeroU32,
    path::Path,
};

use chrono::Utc;
use ring::{
    aead, pbkdf2,
    rand::{SecureRandom, SystemRandom},
};
use schema_model::{
    ConnectionSecurity, ConnectionSyncIdentity, DataSourceProfile, DatabaseType, SshAuthentication,
    SshConfig, SslMode, TlsConfig,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::{
    AppState,
    file_access::{SelectionKind, connection_sync_access},
};

use extras::{
    ExtraMerge, ExtraPreviewRow, PortableModelRelationship, PortableModelView, PortableOpsTag,
    PortableSshHost, SyncConflictStrategy, SyncScope, apply_extra_merge, load_local_extras,
    merge_model_relationships, merge_model_views, merge_ssh_items, resolve_target,
};

const MAGIC: &[u8] = b"NODAL-CONNECTIONS";
const VERSION: u8 = 1;
const SERVER_CONNECTIONS_VERSION: u8 = 2;
const BUNDLE_VERSION: u8 = 3;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
#[cfg(test)]
const PREFIX_LEN: usize = MAGIC.len() + 1;
#[cfg(test)]
const HEADER_LEN: usize = PREFIX_LEN + SALT_LEN + NONCE_LEN;
const KDF_ITERATIONS: NonZeroU32 = NonZeroU32::new(600_000).unwrap();
pub const MIN_PASSPHRASE_CHARS: usize = 12;
const MAX_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_PROFILES: usize = 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncError {
    PassphraseLength,
    NoConnections,
    InvalidFile,
    UnsupportedVersion,
    CannotDecrypt,
    CannotRead,
    CannotWrite,
    InvalidSelection,
    TooLarge,
    StalePreview,
    Unavailable,
    Busy,
    FolderWaiting,
    FolderChanged,
    ChooseLibrary,
    Locked,
    Offline,
    Paused,
    KeyRotationRequired,
    LegacyUpgradeRequired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PortableSsh {
    host: String,
    port: u16,
    username: String,
    authentication: SshAuthentication,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PortableConnection {
    display_name: String,
    database_type: DatabaseType,
    database: String,
    host: String,
    port: u16,
    username: String,
    ssl_mode: SslMode,
    ssh: Option<PortableSsh>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SyncEntry {
    origin_id: Uuid,
    connection: PortableConnection,
}

impl SyncEntry {
    fn for_export(profile: &DataSourceProfile) -> Option<Self> {
        if profile.server_source_id.is_some() {
            return None;
        }
        let entry = Self::from_profile(profile);
        entry.connection.is_valid().then_some(entry)
    }

    fn from_profile(profile: &DataSourceProfile) -> Self {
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
        // Explicit allowlist. Never serialize DataSourceProfile or read the keychain for export.
        let connection = PortableConnection {
            display_name: profile.display_name.clone(),
            database_type: profile.database_type,
            database,
            host: if sqlite {
                String::new()
            } else {
                profile.host.clone()
            },
            port: if sqlite { 0 } else { profile.port },
            username: if sqlite {
                String::new()
            } else {
                profile.username.clone()
            },
            ssl_mode: if sqlite {
                SslMode::Disable
            } else {
                profile.ssl_mode
            },
            ssh: profile
                .security
                .ssh
                .as_ref()
                .filter(|_| !sqlite)
                .map(|ssh| PortableSsh {
                    host: ssh.host.clone(),
                    port: ssh.port,
                    username: ssh.username.clone(),
                    authentication: ssh.authentication,
                }),
        };
        Self {
            origin_id: profile
                .connection_sync
                .map_or(profile.id, |identity| identity.origin_id),
            connection,
        }
    }

    fn into_pending_profile(self) -> DataSourceProfile {
        let connection = self.connection;
        let now = Utc::now();
        DataSourceProfile {
            server_source_id: None,
            environment: None,
            read_only_lock: false,
            id: Uuid::new_v4(),
            connection_sync: Some(ConnectionSyncIdentity {
                origin_id: self.origin_id,
                pending: true,
            }),
            display_name: connection.display_name,
            database_type: connection.database_type,
            database: connection.database,
            host: connection.host,
            port: connection.port,
            username: connection.username,
            ssl_mode: connection.ssl_mode,
            sqlite: None,
            security: ConnectionSecurity {
                tls: TlsConfig::default(),
                ssh: connection.ssh.map(|ssh| SshConfig {
                    host: ssh.host,
                    port: ssh.port,
                    username: ssh.username,
                    authentication: ssh.authentication,
                    private_key: None,
                    known_hosts: None,
                }),
            },
            created_at: now,
            updated_at: now,
        }
    }
}

fn ssl_mode_strength(mode: SslMode) -> u8 {
    match mode {
        SslMode::Disable => 0,
        SslMode::Prefer => 1,
        SslMode::Require => 2,
        SslMode::VerifyCa => 3,
        SslMode::VerifyFull => 4,
    }
}

fn apply_remote_to_existing(existing: &DataSourceProfile, entry: &SyncEntry) -> DataSourceProfile {
    let incoming = &entry.connection;
    let sqlite = incoming.database_type == DatabaseType::Sqlite;
    let existing_sqlite_name = existing
        .database
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default();
    let same_endpoint = if sqlite {
        existing.database_type == DatabaseType::Sqlite
            && existing_sqlite_name.eq_ignore_ascii_case(&incoming.database)
    } else {
        existing.database_type == incoming.database_type
            && existing.host.eq_ignore_ascii_case(&incoming.host)
            && existing.port == incoming.port
            && existing.username == incoming.username
            && existing.database == incoming.database
            && ssl_mode_strength(incoming.ssl_mode) >= ssl_mode_strength(existing.ssl_mode)
    };
    let same_ssh_endpoint = match (&existing.security.ssh, &incoming.ssh) {
        (Some(local_ssh), Some(remote_ssh)) => {
            local_ssh.host.eq_ignore_ascii_case(&remote_ssh.host)
                && local_ssh.port == remote_ssh.port
                && local_ssh.username == remote_ssh.username
        }
        (None, None) => true,
        _ => false,
    };
    let keep_local_credentials = same_endpoint && same_ssh_endpoint;
    let mut updated = existing.clone();
    updated.display_name.clone_from(&incoming.display_name);
    updated.database_type = incoming.database_type;
    if !sqlite || !same_endpoint {
        updated.database.clone_from(&incoming.database);
    }
    updated.host.clone_from(&incoming.host);
    updated.port = incoming.port;
    updated.username.clone_from(&incoming.username);
    updated.ssl_mode = incoming.ssl_mode;
    if !sqlite || !same_endpoint {
        updated.sqlite = None;
    }
    if keep_local_credentials {
        if let (Some(local_ssh), Some(remote_ssh)) = (&mut updated.security.ssh, &incoming.ssh) {
            local_ssh.authentication = remote_ssh.authentication;
        }
    } else {
        // Endpoint changed: require local credential re-verification so existing saved secrets
        // are never sent to a different host or SSH bastion.
        updated.connection_sync = Some(ConnectionSyncIdentity {
            origin_id: entry.origin_id,
            pending: true,
        });
        updated.security = ConnectionSecurity {
            tls: TlsConfig::default(),
            ssh: incoming.ssh.as_ref().map(|ssh| SshConfig {
                host: ssh.host.clone(),
                port: ssh.port,
                username: ssh.username.clone(),
                authentication: ssh.authentication,
                private_key: None,
                known_hosts: None,
            }),
        };
    }
    updated.updated_at = Utc::now();
    updated
}

fn valid_host(host: &str) -> bool {
    !host.is_empty() && !host.contains(['/', '\\', '@']) && !host.chars().any(char::is_whitespace)
}

impl PortableConnection {
    fn is_server_connection(&self) -> bool {
        self.database_type != DatabaseType::Sqlite && self.database.is_empty()
    }

    fn is_valid(&self) -> bool {
        if self.display_name.trim().is_empty() {
            return false;
        }
        if self.database_type == DatabaseType::Sqlite {
            return !self.database.trim().is_empty()
                && !self.database.contains(['/', '\\'])
                && self.host.is_empty()
                && self.username.is_empty()
                && self.port == 0
                && self.ssh.is_none()
                && self.ssl_mode == SslMode::Disable;
        }
        (self.database.is_empty() || !self.database.trim().is_empty())
            && valid_host(&self.host)
            && self.port != 0
            && !self.username.trim().is_empty()
            && self.ssh.as_ref().is_none_or(|ssh| {
                valid_host(&ssh.host) && ssh.port != 0 && !ssh.username.trim().is_empty()
            })
    }
}

fn validate_passphrase(passphrase: &str) -> Result<(), SyncError> {
    if passphrase.len() > 1024
        || passphrase.trim().is_empty()
        || passphrase.chars().count() < MIN_PASSPHRASE_CHARS
    {
        return Err(SyncError::PassphraseLength);
    }
    Ok(())
}

fn derive_key(salt: &[u8], passphrase: &str) -> aead::LessSafeKey {
    let mut key_bytes = Zeroizing::new([0; 32]);
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        KDF_ITERATIONS,
        salt,
        passphrase.as_bytes(),
        key_bytes.as_mut(),
    );
    aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, key_bytes.as_ref())
            .expect("AES-256 key length is fixed"),
    )
}

fn encrypt(entries: &[SyncEntry], passphrase: &str) -> Result<Vec<u8>, SyncError> {
    validate_passphrase(passphrase)?;
    if entries.is_empty() {
        return Err(SyncError::NoConnections);
    }
    if entries.len() > MAX_PROFILES {
        return Err(SyncError::TooLarge);
    }
    let version = if entries
        .iter()
        .any(|entry| entry.connection.is_server_connection())
    {
        SERVER_CONNECTIONS_VERSION
    } else {
        VERSION
    };
    seal_password(MAGIC, version, entries, passphrase)
}

fn seal_password<T: Serialize + ?Sized>(
    magic: &[u8],
    version: u8,
    data: &T,
    passphrase: &str,
) -> Result<Vec<u8>, SyncError> {
    let payload = Zeroizing::new(serde_json::to_vec(data).map_err(|_| SyncError::Unavailable)?);
    if payload.len() + magic.len() + 1 + SALT_LEN + NONCE_LEN + aead::MAX_TAG_LEN > MAX_FILE_BYTES {
        return Err(SyncError::TooLarge);
    }

    let mut random = [0; SALT_LEN + NONCE_LEN];
    SystemRandom::new()
        .fill(&mut random)
        .map_err(|_| SyncError::Unavailable)?;
    let (salt, nonce) = random.split_at(SALT_LEN);
    let mut file = Vec::new();
    file.extend_from_slice(magic);
    file.push(version);
    file.extend_from_slice(&random);
    seal_payload(&derive_key(salt, passphrase), file, nonce, payload)
}

fn seal_payload(
    key: &aead::LessSafeKey,
    mut file: Vec<u8>,
    nonce: &[u8],
    mut payload: Zeroizing<Vec<u8>>,
) -> Result<Vec<u8>, SyncError> {
    let tag = key
        .seal_in_place_separate_tag(
            aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| SyncError::Unavailable)?,
            aead::Aad::from(&file),
            &mut payload,
        )
        .map_err(|_| SyncError::Unavailable)?;
    file.extend_from_slice(&payload);
    file.extend_from_slice(tag.as_ref());
    Ok(file)
}

fn decrypt(file: &[u8], passphrase: &str) -> Result<Vec<SyncEntry>, SyncError> {
    validate_passphrase(passphrase)?;
    let entries: Vec<SyncEntry> = open_password(MAGIC, file, passphrase)?;
    if entries.is_empty()
        || entries.len() > MAX_PROFILES
        || entries
            .iter()
            .any(|entry| entry.origin_id.is_nil() || !entry.connection.is_valid())
    {
        return Err(SyncError::InvalidFile);
    }
    Ok(entries)
}

fn open_password<T: serde::de::DeserializeOwned>(
    magic: &[u8],
    file: &[u8],
    passphrase: &str,
) -> Result<T, SyncError> {
    if file.len() > MAX_FILE_BYTES {
        return Err(SyncError::TooLarge);
    }
    if !file.starts_with(magic) {
        return Err(SyncError::InvalidFile);
    }
    match file.get(magic.len()) {
        Some(&VERSION) => {}
        Some(&envelope::ENVELOPE_VERSION) if magic == envelope::MANIFEST_MAGIC => {}
        Some(&SERVER_CONNECTIONS_VERSION | &BUNDLE_VERSION) if magic == MAGIC => {}
        Some(_) => return Err(SyncError::UnsupportedVersion),
        None => return Err(SyncError::InvalidFile),
    }
    let prefix_len = magic.len() + 1;
    let header_len = prefix_len + SALT_LEN + NONCE_LEN;
    if file.len() < header_len + aead::MAX_TAG_LEN {
        return Err(SyncError::InvalidFile);
    }
    let (header, payload) = file.split_at(header_len);
    let (salt, nonce) = header[prefix_len..].split_at(SALT_LEN);
    open_payload(&derive_key(salt, passphrase), header, nonce, payload)
}

fn open_payload<T: serde::de::DeserializeOwned>(
    key: &aead::LessSafeKey,
    header: &[u8],
    nonce: &[u8],
    payload: &[u8],
) -> Result<T, SyncError> {
    let mut payload = Zeroizing::new(payload.to_vec());
    let plaintext = key
        .open_in_place(
            aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| SyncError::InvalidFile)?,
            aead::Aad::from(header),
            &mut payload,
        )
        .map_err(|_| SyncError::CannotDecrypt)?;
    serde_json::from_slice(plaintext).map_err(|_| SyncError::InvalidFile)
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SyncBundle {
    #[serde(default)]
    connections: Vec<SyncEntry>,
    #[serde(default)]
    ssh_tags: Vec<PortableOpsTag>,
    #[serde(default)]
    ssh_hosts: Vec<PortableSshHost>,
    #[serde(default)]
    model_views: Vec<PortableModelView>,
    #[serde(default)]
    model_relationships: Vec<PortableModelRelationship>,
}

impl SyncBundle {
    fn is_empty(&self) -> bool {
        self.connections.is_empty()
            && self.ssh_hosts.is_empty()
            && self.model_views.is_empty()
            && self.model_relationships.is_empty()
    }

    fn has_extras(&self) -> bool {
        !self.ssh_hosts.is_empty()
            || !self.model_views.is_empty()
            || !self.model_relationships.is_empty()
    }

    fn total_count(&self) -> usize {
        self.connections.len()
            + self.ssh_hosts.len()
            + self.model_views.len()
            + self.model_relationships.len()
    }
}

fn encrypt_bundle(bundle: &SyncBundle, passphrase: &str) -> Result<Vec<u8>, SyncError> {
    validate_passphrase(passphrase)?;
    if bundle.is_empty() {
        return Err(SyncError::NoConnections);
    }
    if !bundle.has_extras() {
        return encrypt(&bundle.connections, passphrase);
    }
    if bundle.connections.len() > MAX_PROFILES {
        return Err(SyncError::TooLarge);
    }
    seal_password(MAGIC, BUNDLE_VERSION, bundle, passphrase)
}

fn decrypt_bundle(file: &[u8], passphrase: &str) -> Result<SyncBundle, SyncError> {
    validate_passphrase(passphrase)?;
    if !file.starts_with(MAGIC) {
        return Err(SyncError::InvalidFile);
    }
    match file.get(MAGIC.len()) {
        Some(&VERSION | &SERVER_CONNECTIONS_VERSION) => Ok(SyncBundle {
            connections: decrypt(file, passphrase)?,
            ..SyncBundle::default()
        }),
        Some(&BUNDLE_VERSION) => {
            let bundle: SyncBundle = open_password(MAGIC, file, passphrase)?;
            if bundle.is_empty()
                || bundle.connections.len() > MAX_PROFILES
                || bundle
                    .connections
                    .iter()
                    .any(|entry| entry.origin_id.is_nil() || !entry.connection.is_valid())
                || bundle.ssh_hosts.iter().any(|h| !h.is_valid())
                || bundle.model_views.iter().any(|v| !v.is_valid())
                || bundle.model_relationships.iter().any(|r| !r.is_valid())
            {
                return Err(SyncError::InvalidFile);
            }
            Ok(bundle)
        }
        Some(_) => Err(SyncError::UnsupportedVersion),
        None => Err(SyncError::InvalidFile),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MergeAction {
    Add,
    Update,
    Unchanged,
    Conflict,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewRow {
    connection: PortableConnection,
    action: MergeAction,
    existing: Option<PortableConnection>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPreview {
    token: String,
    rows: Vec<PreviewRow>,
    #[serde(default)]
    extra_rows: Vec<ExtraPreviewRow>,
}

fn workspace_sync_origins(
    local: &[DataSourceProfile],
    linked_origin: impl Fn(Uuid) -> Option<Uuid>,
) -> HashSet<Uuid> {
    local
        .iter()
        .filter(|profile| profile.server_source_id.is_some())
        .flat_map(|profile| {
            std::iter::once(profile.id)
                .chain(profile.connection_sync.map(|identity| identity.origin_id))
                .chain(linked_origin(profile.id))
        })
        .collect()
}

#[cfg(test)]
fn merge(
    entries: Vec<SyncEntry>,
    local: &[DataSourceProfile],
) -> (Vec<PreviewRow>, Vec<DataSourceProfile>) {
    let (rows, added, _) = merge_with_strategy(entries, local, SyncConflictStrategy::KeepBoth);
    (rows, added)
}

fn merge_with_strategy(
    entries: Vec<SyncEntry>,
    local: &[DataSourceProfile],
    conflict_strategy: SyncConflictStrategy,
) -> (
    Vec<PreviewRow>,
    Vec<DataSourceProfile>,
    Vec<DataSourceProfile>,
) {
    let workspace_origins = workspace_sync_origins(local, |_| None);
    let mut candidates: Vec<DataSourceProfile> = local
        .iter()
        .filter(|profile| profile.server_source_id.is_none())
        .cloned()
        .collect();
    let mut rows = Vec::with_capacity(entries.len());
    let mut added = Vec::new();
    let mut updated: Vec<DataSourceProfile> = Vec::new();
    for entry in entries {
        let same_name = |candidate: &DataSourceProfile| {
            candidate.display_name.to_lowercase() == entry.connection.display_name.to_lowercase()
        };
        let existing = candidates
            .iter()
            .find(|candidate| SyncEntry::from_profile(candidate).origin_id == entry.origin_id)
            .or_else(|| candidates.iter().find(|candidate| same_name(candidate)))
            .cloned();
        let existing_conn = existing
            .as_ref()
            .map(|profile| SyncEntry::from_profile(profile).connection);
        let identical = workspace_origins.contains(&entry.origin_id)
            || candidates
                .iter()
                .any(|candidate| SyncEntry::from_profile(candidate).connection == entry.connection);
        let connection = entry.connection.clone();
        let (action, matched_preview) = if identical {
            (MergeAction::Unchanged, None)
        } else if let Some(existing_profile) = existing {
            match conflict_strategy {
                SyncConflictStrategy::KeepLocal => (MergeAction::Unchanged, existing_conn),
                SyncConflictStrategy::KeepRemote => {
                    let next = apply_remote_to_existing(&existing_profile, &entry);
                    if let Some(slot) = candidates.iter_mut().find(|c| c.id == next.id) {
                        *slot = next.clone();
                    }
                    if let Some(slot) = updated.iter_mut().find(|c| c.id == next.id) {
                        *slot = next;
                    } else {
                        updated.push(next);
                    }
                    (MergeAction::Update, existing_conn)
                }
                SyncConflictStrategy::KeepBoth => {
                    let profile = entry.into_pending_profile();
                    candidates.push(profile.clone());
                    added.push(profile);
                    (MergeAction::Conflict, existing_conn)
                }
            }
        } else {
            let profile = entry.into_pending_profile();
            candidates.push(profile.clone());
            added.push(profile);
            (MergeAction::Add, None)
        };
        rows.push(PreviewRow {
            connection,
            action,
            existing: matched_preview,
        });
    }
    (rows, added, updated)
}

fn write_file(folder: &Path, encrypted: &[u8]) -> Result<String, SyncError> {
    let file_name = format!(
        "nodal-connections-{}-{}.nodalconnections",
        Utc::now().format("%Y%m%d-%H%M%S"),
        Uuid::new_v4().simple()
    );
    publish_file(folder, &file_name, encrypted)?;
    Ok(file_name)
}

fn publish_file(folder: &Path, file_name: &str, encrypted: &[u8]) -> Result<(), SyncError> {
    let mut file = tempfile::NamedTempFile::new_in(folder).map_err(|_| SyncError::CannotWrite)?;
    file.write_all(encrypted)
        .map_err(|_| SyncError::CannotWrite)?;
    file.as_file()
        .sync_all()
        .map_err(|_| SyncError::CannotWrite)?;
    file.persist_noclobber(folder.join(file_name))
        .map_err(|_| SyncError::CannotWrite)?;
    Ok(())
}

pub(super) fn open_regular_nofollow(path: &Path) -> Result<File, SyncError> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Reject symlinks atomically at open time to prevent symlink TOCTOU swaps.
        let nofollow = rustix::fs::OFlags::NOFOLLOW.bits().cast_signed();
        opts.custom_flags(nofollow);
    }
    opts.open(path).map_err(|_| SyncError::CannotRead)
}

fn read_file(path: &Path) -> Result<Vec<u8>, SyncError> {
    if path
        .extension()
        .is_none_or(|extension| !extension.eq_ignore_ascii_case("nodalconnections"))
    {
        return Err(SyncError::InvalidFile);
    }
    let metadata = fs::symlink_metadata(path).map_err(|_| SyncError::CannotRead)?;
    if !metadata.is_file() {
        return Err(SyncError::CannotRead);
    }
    let file = open_regular_nofollow(path)?;
    let fd_meta = file.metadata().map_err(|_| SyncError::CannotRead)?;
    if !fd_meta.is_file() {
        return Err(SyncError::CannotRead);
    }
    if fd_meta.len() > MAX_FILE_BYTES as u64 {
        return Err(SyncError::TooLarge);
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| SyncError::CannotRead)?;
    if bytes.len() > MAX_FILE_BYTES {
        return Err(SyncError::TooLarge);
    }
    Ok(bytes)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncExportReceipt {
    file_name: String,
    count: usize,
    skipped: usize,
}

#[tauri::command]
pub async fn export_connection_sync(
    folder: String,
    passphrase: String,
    scope: Option<SyncScope>,
    app_handle: AppHandle,
    state: State<'_, AppState>,
    runtime: State<'_, folder::FolderRuntime>,
) -> Result<SyncExportReceipt, SyncError> {
    let passphrase = Zeroizing::new(passphrase);
    let active_scope = match scope {
        Some(value) => value,
        None => folder::effective_scope(&state.store, &runtime).await?,
    };
    let profiles = state
        .store
        .list_data_sources()
        .await
        .map_err(|_| SyncError::Unavailable)?;
    let local_extras =
        load_local_extras(&state.store, Some(&app_handle), &profiles, &|_| None).await?;
    tokio::task::spawn_blocking(move || {
        let folder = Path::new(&folder);
        let _scope = connection_sync_access(folder, SelectionKind::ConnectionSyncFolder)
            .map_err(|_| SyncError::InvalidSelection)?;
        let entries: Vec<_> = if active_scope.connections {
            profiles.iter().filter_map(SyncEntry::for_export).collect()
        } else {
            Vec::new()
        };
        let skipped = if active_scope.connections {
            profiles
                .iter()
                .filter(|profile| profile.server_source_id.is_none())
                .count()
                - entries.len()
        } else {
            0
        };
        let bundle = SyncBundle {
            connections: entries,
            ssh_tags: if active_scope.ssh_hosts {
                local_extras.ssh_tags
            } else {
                Vec::new()
            },
            ssh_hosts: if active_scope.ssh_hosts {
                local_extras.ssh_hosts
            } else {
                Vec::new()
            },
            model_views: if active_scope.model_views {
                local_extras
                    .views_by_target
                    .into_values()
                    .flat_map(|(_, views)| views)
                    .collect()
            } else {
                Vec::new()
            },
            model_relationships: if active_scope.model_relationships {
                local_extras
                    .relationships_by_target
                    .into_values()
                    .flat_map(|(_, rels)| rels)
                    .collect()
            } else {
                Vec::new()
            },
        };
        let count = bundle.total_count();
        let encrypted = encrypt_bundle(&bundle, &passphrase)?;
        Ok(SyncExportReceipt {
            file_name: write_file(folder, &encrypted)?,
            count,
            skipped,
        })
    })
    .await
    .map_err(|_| SyncError::Unavailable)?
}

struct ImportPlan {
    preview: SyncPreview,
    local: Vec<DataSourceProfile>,
    added: Vec<DataSourceProfile>,
    updated: Vec<DataSourceProfile>,
    extra_merge: ExtraMerge,
}

async fn plan_import(
    path: String,
    passphrase: Zeroizing<String>,
    scope: SyncScope,
    conflict_strategy: SyncConflictStrategy,
    app_handle: Option<&AppHandle>,
    state: &AppState,
) -> Result<ImportPlan, SyncError> {
    let (bundle, file_digest) = tokio::task::spawn_blocking(move || {
        let path = Path::new(&path);
        let _scope = connection_sync_access(path, SelectionKind::OpenConnectionSync)
            .map_err(|_| SyncError::InvalidSelection)?;
        let bytes = read_file(path)?;
        Ok((decrypt_bundle(&bytes, &passphrase)?, Sha256::digest(&bytes)))
    })
    .await
    .map_err(|_| SyncError::Unavailable)??;
    let local = state
        .store
        .list_data_sources()
        .await
        .map_err(|_| SyncError::Unavailable)?;
    let local_extras = load_local_extras(&state.store, app_handle, &local, &|_| None).await?;
    let mut digest = Sha256::new();
    digest.update(file_digest);
    // Include the full local state, scope, and conflict strategy so changes invalidate the preview.
    serde_json::to_writer(
        &mut digest,
        &(
            &local,
            &scope,
            &conflict_strategy,
            &local_extras.ssh_tags,
            &local_extras.ssh_hosts,
            &local_extras.views_by_source,
            &local_extras.relationships_by_source,
        ),
    )
    .map_err(|_| SyncError::Unavailable)?;
    let token = format!("{:x}", digest.finalize());
    let (rows, added, updated) = if scope.connections {
        merge_with_strategy(bundle.connections, &local, conflict_strategy)
    } else {
        (Vec::new(), Vec::new(), Vec::new())
    };
    let mut all_profiles = local.clone();
    for profile in &updated {
        if let Some(slot) = all_profiles.iter_mut().find(|item| item.id == profile.id) {
            *slot = profile.clone();
        }
    }
    all_profiles.extend(added.iter().cloned());
    let mut extra_merge = ExtraMerge::default();
    if scope.ssh_hosts && !bundle.ssh_hosts.is_empty() {
        merge_ssh_items(
            &bundle.ssh_tags,
            &bundle.ssh_hosts,
            &local_extras,
            conflict_strategy,
            &mut extra_merge,
        );
    }
    if scope.model_views {
        for view in &bundle.model_views {
            if let Some(source_id) = resolve_target(&view.target, &all_profiles, &|_| None) {
                merge_model_views(
                    source_id,
                    std::slice::from_ref(view),
                    &local_extras,
                    conflict_strategy,
                    &mut extra_merge,
                );
            }
        }
    }
    if scope.model_relationships {
        for rel in &bundle.model_relationships {
            if let Some(source_id) = resolve_target(&rel.target, &all_profiles, &|_| None) {
                merge_model_relationships(
                    source_id,
                    std::slice::from_ref(rel),
                    &local_extras,
                    conflict_strategy,
                    &mut extra_merge,
                );
            }
        }
    }
    Ok(ImportPlan {
        preview: SyncPreview {
            token,
            rows,
            extra_rows: extra_merge.rows.clone(),
        },
        local,
        added,
        updated,
        extra_merge,
    })
}

#[tauri::command]
pub async fn preview_connection_sync(
    path: String,
    passphrase: String,
    scope: Option<SyncScope>,
    app_handle: AppHandle,
    state: State<'_, AppState>,
    runtime: State<'_, folder::FolderRuntime>,
) -> Result<SyncPreview, SyncError> {
    let active_scope = match scope {
        Some(value) => value,
        None => folder::effective_scope(&state.store, &runtime).await?,
    };
    let conflict_strategy = folder::effective_conflict_strategy(&state.store, &runtime).await?;
    Ok(plan_import(
        path,
        Zeroizing::new(passphrase),
        active_scope,
        conflict_strategy,
        Some(&app_handle),
        &state,
    )
    .await?
    .preview)
}

#[tauri::command]
pub async fn import_connection_sync(
    path: String,
    passphrase: String,
    token: String,
    scope: Option<SyncScope>,
    app_handle: AppHandle,
    state: State<'_, AppState>,
    runtime: State<'_, folder::FolderRuntime>,
) -> Result<Vec<DataSourceProfile>, SyncError> {
    let active_scope = match scope {
        Some(value) => value,
        None => folder::effective_scope(&state.store, &runtime).await?,
    };
    let conflict_strategy = folder::effective_conflict_strategy(&state.store, &runtime).await?;
    let plan = plan_import(
        path,
        Zeroizing::new(passphrase),
        active_scope,
        conflict_strategy,
        Some(&app_handle),
        &state,
    )
    .await?;
    if plan.preview.token != token
        || !state
            .store
            .insert_connection_sync_profiles(&plan.local, &plan.added)
            .await
            .map_err(|_| SyncError::Unavailable)?
    {
        return Err(SyncError::StalePreview);
    }
    for profile in &plan.updated {
        state
            .store
            .save_data_source(profile)
            .await
            .map_err(|_| SyncError::Unavailable)?;
    }
    apply_extra_merge(&state.store, Some(&app_handle), &plan.extra_merge).await?;
    let mut changed = plan.added;
    changed.extend(plan.updated);
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use schema_model::SqliteFile;
    use snapshot_store::LocalSnapshotStore;

    const PASSPHRASE: &str = "a😀界b-strong-passphrase";

    fn network() -> DataSourceProfile {
        let now = Utc::now();
        DataSourceProfile {
            server_source_id: None,
            environment: None,
            read_only_lock: false,
            id: Uuid::new_v4(),
            connection_sync: None,
            display_name: "Production test".into(),
            host: "db.example".into(),
            port: 5432,
            database: "app".into(),
            username: "reader".into(),
            database_type: DatabaseType::PostgreSql,
            ssl_mode: SslMode::VerifyFull,
            sqlite: None,
            security: ConnectionSecurity {
                tls: TlsConfig {
                    ca_certificate: Some("/local/ca.pem".into()),
                    client_certificate: Some("/local/tls-cert.pem".into()),
                    client_key: Some("/local/tls-key.pem".into()),
                },
                ssh: Some(SshConfig {
                    host: "jump.example".into(),
                    port: 22,
                    username: "ssh-user".into(),
                    authentication: SshAuthentication::PrivateKey,
                    private_key: Some("/local/ssh-key".into()),
                    known_hosts: Some("/local/known_hosts".into()),
                }),
            },
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn encrypts_only_portable_fields_and_authenticates_the_file() {
        let network = network();
        let mut sqlite = network.clone();
        sqlite.id = Uuid::new_v4();
        sqlite.display_name = "Local SQLite".into();
        sqlite.database_type = DatabaseType::Sqlite;
        sqlite.database = r"C:\private\example.sqlite".into();
        sqlite.sqlite = Some(SqliteFile {
            path: sqlite.database.clone(),
            access_directory: Some(r"C:\private".into()),
        });
        let entries = [
            SyncEntry::from_profile(&network),
            SyncEntry::from_profile(&sqlite),
        ];
        let payload = serde_json::to_value(&entries).unwrap();
        assert_eq!(
            payload[0]["connection"]["ssh"]["authentication"],
            "privateKey"
        );
        assert_eq!(payload[1]["connection"]["database"], "example.sqlite");
        let payload = payload.to_string();
        for omitted in [
            "/local/",
            "private\\\\",
            "clientKey",
            "knownHosts",
            "password",
            "sqliteFile",
        ] {
            assert!(!payload.contains(omitted), "{omitted}");
        }

        assert_eq!(
            encrypt(&entries, "a😀界short1").unwrap_err(),
            SyncError::PassphraseLength
        );
        let mut bytes = encrypt(&entries, PASSPHRASE).unwrap();
        let other = encrypt(&entries, PASSPHRASE).unwrap();
        assert_ne!(
            &bytes[PREFIX_LEN..HEADER_LEN],
            &other[PREFIX_LEN..HEADER_LEN]
        );
        assert!(
            !bytes
                .windows(network.host.len())
                .any(|window| window == network.host.as_bytes())
        );
        let decrypted = decrypt(&bytes, PASSPHRASE).unwrap();
        assert_eq!(entries[0].connection, decrypted[0].connection);
        assert_eq!(entries[1].connection, decrypted[1].connection);

        assert_eq!(
            decrypt(&bytes, "incorrect passphrase").unwrap_err(),
            SyncError::CannotDecrypt
        );
        bytes[PREFIX_LEN] ^= 1;
        assert_eq!(
            decrypt(&bytes, PASSPHRASE).unwrap_err(),
            SyncError::CannotDecrypt
        );
        bytes[MAGIC.len()] = BUNDLE_VERSION + 1;
        assert_eq!(
            decrypt(&bytes, PASSPHRASE).unwrap_err(),
            SyncError::UnsupportedVersion
        );
    }

    #[test]
    fn exports_servers_and_explicit_connections_but_excludes_database_workspaces() {
        for engine in [DatabaseType::MySql, DatabaseType::PostgreSql] {
            let mut server = network();
            server.database_type = engine;
            let fixed = server.clone();
            server.id = Uuid::new_v4();
            server.display_name = "Shared server".into();
            server.database.clear();
            let mut workspace = fixed.clone();
            workspace.id = Uuid::new_v4();
            workspace.server_source_id = Some(server.id);
            let mut detached = workspace.clone();
            detached.id = Uuid::new_v4();
            detached.server_source_id = Some(Uuid::new_v4());

            let entries: Vec<_> = [&server, &workspace, &fixed, &detached]
                .into_iter()
                .filter_map(SyncEntry::for_export)
                .collect();
            let bytes = encrypt(&entries, PASSPHRASE).unwrap();
            assert_eq!(bytes[MAGIC.len()], SERVER_CONNECTIONS_VERSION);
            let entries = decrypt(&bytes, PASSPHRASE).unwrap();
            assert_eq!(entries.len(), 2);
            assert_eq!(entries[0].origin_id, server.id);
            assert_eq!(entries[1].origin_id, fixed.id);
            let (rows, added) = merge(entries, &[workspace.clone(), detached]);
            assert!(rows.iter().all(|row| row.action == MergeAction::Add));
            assert!(added[0].is_server_connection());
            assert!(added[0].server_source_id.is_none());
            assert!(added[0].connection_sync.unwrap().pending);
            assert_eq!(added[1].database, fixed.database);

            let (rows, added) = merge(vec![SyncEntry::from_profile(&workspace)], &[workspace]);
            assert_eq!(rows[0].action, MergeAction::Unchanged);
            assert!(added.is_empty());
        }
        let mut empty_sqlite = SyncEntry::from_profile(&network()).connection;
        empty_sqlite.database_type = DatabaseType::Sqlite;
        empty_sqlite.database.clear();
        empty_sqlite.host.clear();
        empty_sqlite.username.clear();
        empty_sqlite.port = 0;
        empty_sqlite.ssh = None;
        empty_sqlite.ssl_mode = SslMode::Disable;
        assert!(!empty_sqlite.is_valid());
    }

    #[test]
    fn uses_distinct_complete_files_and_bounds_reads() {
        let folder = tempfile::tempdir().unwrap();
        let bytes = b"encrypted content";
        let first = write_file(folder.path(), bytes).unwrap();
        let second = write_file(folder.path(), bytes).unwrap();
        assert_ne!(first, second);
        assert_eq!(read_file(&folder.path().join(first)).unwrap(), bytes);
        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 2);
        let oversized = folder.path().join("large.nodalconnections");
        File::create(&oversized)
            .unwrap()
            .set_len(MAX_FILE_BYTES as u64 + 1)
            .unwrap();
        assert_eq!(read_file(&oversized).unwrap_err(), SyncError::TooLarge);
    }

    #[tokio::test]
    async fn previews_conflicts_appends_only_and_rejects_concurrent_changes() {
        let db = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let local = network();
        db.save_data_source(&local).await.unwrap();
        let mut incoming = SyncEntry::from_profile(&local);
        incoming.connection.host = "other.example".into();
        let mut unrelated = SyncEntry::from_profile(&network());
        unrelated.connection.display_name = "Other connection".into();

        let original_state = db.list_data_sources().await.unwrap();
        let (rows, added) = merge(vec![incoming, unrelated], &original_state);
        assert_eq!(rows[0].action, MergeAction::Conflict);
        assert_eq!(rows[0].existing.as_ref().unwrap().host, "db.example");
        assert_eq!(rows[1].action, MergeAction::Add);
        assert_eq!(db.list_data_sources().await.unwrap(), original_state);
        assert_ne!(added[0].id, local.id);
        assert_eq!(added[0].connection_sync.unwrap().origin_id, local.id);
        assert!(crate::connection_credentials::require_binding(&added[0]).is_err());
        assert!(
            added[0]
                .security
                .ssh
                .as_ref()
                .unwrap()
                .private_key
                .is_none()
        );
        assert!(added[0].security.tls.client_key.is_none());

        let mut edited = local.clone();
        edited.display_name = "Updated locally".into();
        db.save_data_source(&edited).await.unwrap();
        assert!(
            !db.insert_connection_sync_profiles(&original_state, &added)
                .await
                .unwrap()
        );
        let current = db.list_data_sources().await.unwrap();
        assert_eq!(current, vec![edited.clone()]);

        let invalid_batch = [added[0].clone(), edited.clone()];
        assert!(
            db.insert_connection_sync_profiles(&current, &invalid_batch)
                .await
                .is_err()
        );
        assert_eq!(db.list_data_sources().await.unwrap(), current);
        assert!(
            db.insert_connection_sync_profiles(&current, &added)
                .await
                .unwrap()
        );

        let after_import = db.list_data_sources().await.unwrap();
        assert_eq!(after_import.len(), 3);
        assert_eq!(db.get_data_source(local.id).await.unwrap(), Some(edited));
        let (rows, duplicates) = merge(
            added.iter().map(SyncEntry::from_profile).collect(),
            &after_import,
        );
        assert!(rows.iter().all(|row| row.action == MergeAction::Unchanged));
        assert!(duplicates.is_empty());
    }

    #[test]
    fn identifies_conflicts_for_separately_created_connections_with_the_same_name() {
        let local = network();
        let mut other = network();
        other.port = 5433;
        let (rows, added) = merge(vec![SyncEntry::from_profile(&other)], &[local]);
        assert_eq!(rows[0].action, MergeAction::Conflict);
        assert_eq!(added[0].port, 5433);
        assert_eq!(added[0].connection_sync.unwrap().origin_id, other.id);
    }

    #[test]
    fn encrypts_v3_bundle_with_ssh_views_and_relationships_without_secrets() {
        use extras::{
            PortableModelRelationship, PortableModelTarget, PortableModelView, PortableOpsTag,
            PortablePortForwardRule, PortableSshHost,
        };
        use schema_model::{
            LogicalRelationshipOrigin, LogicalRelationshipStatus, ObjectKey,
            RelationshipCardinality, RelationshipEndpoint,
        };

        let profile = network();
        let target = PortableModelTarget {
            source_origin_id: Some(profile.id),
            database_type: profile.database_type,
            host: profile.host.clone(),
            port: profile.port,
            database: profile.database.clone(),
            display_name: profile.display_name.clone(),
        };
        let tag_id = Uuid::new_v4();
        let bundle = SyncBundle {
            connections: vec![SyncEntry::from_profile(&profile)],
            ssh_tags: vec![PortableOpsTag {
                id: tag_id,
                name: "Prod".into(),
                icon: "server".into(),
                color: "#2563eb".into(),
            }],
            ssh_hosts: vec![PortableSshHost {
                id: Uuid::new_v4(),
                name: "bastion-prod".into(),
                host: "bastion.internal".into(),
                port: 2222,
                username: "deploy".into(),
                auth: "privateKey".into(),
                proxy_jump_host_id: None,
                proxy_jump_raw: None,
                tag_ids: vec![tag_id],
                pinned: true,
                auto_connect_tunnels: true,
                auto_reconnect: true,
                notify_on_status_change: false,
                tunnels: vec![PortablePortForwardRule {
                    id: Uuid::new_v4(),
                    name: "pg".into(),
                    kind: "local".into(),
                    enabled: true,
                    bind_host: "127.0.0.1".into(),
                    bind_port: 15432,
                    target_host: Some("10.0.0.5".into()),
                    target_port: Some(5432),
                }],
            }],
            model_views: vec![PortableModelView {
                id: Uuid::new_v4(),
                target: target.clone(),
                name: "Core Orders".into(),
                root_table_keys: vec![ObjectKey::table("public", "orders")],
                relationship_depth: 2,
            }],
            model_relationships: vec![PortableModelRelationship {
                id: Uuid::new_v4(),
                target,
                name: "orders_to_users".into(),
                source: RelationshipEndpoint {
                    schema: "public".into(),
                    table: "orders".into(),
                    columns: vec!["user_id".into()],
                },
                target_endpoint: RelationshipEndpoint {
                    schema: "public".into(),
                    table: "users".into(),
                    columns: vec!["id".into()],
                },
                cardinality: RelationshipCardinality::ManyToOne,
                status: LogicalRelationshipStatus::Active,
                origin: LogicalRelationshipOrigin::Manual,
                note: Some("Logical FK".into()),
                evidence: Vec::new(),
            }],
        };

        let encrypted = encrypt_bundle(&bundle, PASSPHRASE).unwrap();
        assert_eq!(encrypted[MAGIC.len()], BUNDLE_VERSION);
        assert!(
            !encrypted
                .windows(b"bastion.internal".len())
                .any(|w| w == b"bastion.internal")
        );
        let decrypted = decrypt_bundle(&encrypted, PASSPHRASE).unwrap();
        assert_eq!(decrypted.connections.len(), 1);
        assert_eq!(decrypted.ssh_tags, bundle.ssh_tags);
        assert_eq!(decrypted.ssh_hosts, bundle.ssh_hosts);
        assert_eq!(decrypted.model_views, bundle.model_views);
        assert_eq!(decrypted.model_relationships, bundle.model_relationships);

        let serialized = serde_json::to_string(&decrypted).unwrap();
        assert!(!serialized.contains("privateKeyPath"));
        assert!(!serialized.contains("hasSavedSecret"));
    }
}
