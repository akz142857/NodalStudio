//! Encrypted file envelopes, conflict-copy-resilient folder scanning, batch iCloud
//! download triggering, and checkpoint compaction for personal iCloud / Google Drive sync.
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    thread,
    time::{Duration, SystemTime},
};

use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use sync_engine::{Checkpoint, DeltaBatch, HlcTimestamp};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use super::{
    NONCE_LEN, SyncError, open_password, open_payload, open_regular_nofollow, seal_password,
    seal_payload,
};

pub(super) const LIBRARY_DIR: &str = "Nodal Studio Connections";
pub(super) const EXTENSION: &str = ".nodalconnections";
pub(super) const ENVELOPE_VERSION: u8 = 2;
pub(super) const MANIFEST_MAGIC: &[u8] = b"NODAL-SYNC-MANIFEST";
pub(super) const DELTA_MAGIC: &[u8] = b"NODAL-SYNC-DELTA";
pub(super) const CHECKPOINT_MAGIC: &[u8] = b"NODAL-SYNC-CKPT";
pub(super) const LEGACY_LIBRARY_MAGIC: &[u8] = b"NODAL-LIBRARY";
pub(super) const LEGACY_REVISION_MAGIC: &[u8] = b"NODAL-REVISION";
pub(super) const LEGACY_EXTRA_REVISION_MAGIC: &[u8] = b"NODAL-EXTRA-REV";
pub(super) const LEGACY_VERSION: u8 = 1;

pub(super) const MAX_MANIFEST_BYTES: usize = 16 * 1024;
pub(super) const MAX_DELTA_BYTES: usize = 4 * 1024 * 1024;
pub(super) const MAX_CHECKPOINT_BYTES: usize = 16 * 1024 * 1024;
pub(super) const MAX_LEGACY_REVISION_BYTES: usize = 64 * 1024;
pub(super) const MAX_LEGACY_EXTRA_REVISION_BYTES: usize = 2 * 1024 * 1024;
pub(super) const MAX_FILES_PER_CYCLE: usize = 500;
pub(super) const COMPACT_DELTA_COUNT_THRESHOLD: usize = 120;
pub(super) const COMPACT_DELTA_BYTES_THRESHOLD: u64 = 4 * 1024 * 1024;
pub(super) const GC_GRACE_SECS: u64 = 24 * 60 * 60;
pub(super) const TOMBSTONE_RETENTION_DAYS: i64 = 90;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct LegacyLibrary {
    pub id: Uuid,
    pub key: [u8; 32],
}

impl Drop for LegacyLibrary {
    fn drop(&mut self) {
        self.key.zeroize();
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct LegacyRevisionFileEntry {
    pub library_id: Uuid,
    pub revision_id: Uuid,
    pub server_scoped: bool,
    pub path: PathBuf,
    pub evicted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct LegacyExtraRevisionFileEntry {
    pub library_id: Uuid,
    pub revision_id: Uuid,
    pub path: PathBuf,
    pub evicted: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct LibraryManifest {
    pub library_id: Uuid,
    pub manifest_revision: u64,
    pub key_epoch: u32,
    pub current_key: [u8; 32],
    pub rotated_at: String,
}

impl Drop for LibraryManifest {
    fn drop(&mut self) {
        self.current_key.zeroize();
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ManifestEntry {
    pub library_id: Uuid,
    pub key_epoch: u32,
    pub manifest_revision: u64,
    pub path: PathBuf,
    pub evicted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct BatchFileEntry {
    pub library_id: Uuid,
    pub key_epoch: u32,
    pub hlc: HlcTimestamp,
    pub id: Uuid,
    pub path: PathBuf,
    pub evicted: bool,
    pub size: u64,
}

#[derive(Debug, Default)]
pub(super) struct FolderCatalog {
    pub root: PathBuf,
    pub libraries: BTreeSet<Uuid>,
    pub legacy_libraries: BTreeSet<Uuid>,
    pub legacy_library_files: BTreeMap<Uuid, (PathBuf, bool)>,
    pub legacy_revisions: BTreeMap<Uuid, Vec<LegacyRevisionFileEntry>>,
    pub legacy_extra_revisions: BTreeMap<Uuid, Vec<LegacyExtraRevisionFileEntry>>,
    pub manifests: BTreeMap<Uuid, Vec<ManifestEntry>>,
    pub deltas: BTreeMap<Uuid, Vec<BatchFileEntry>>,
    pub checkpoints: BTreeMap<Uuid, Vec<BatchFileEntry>>,
    /// Cloud-drive conflict copies (e.g. `... 2.nodalconnections`, `... (1).nodalconnections`).
    /// Never crash sync; inspected opportunistically by content.
    pub conflict_copies: Vec<PathBuf>,
    pub evicted_paths: Vec<PathBuf>,
}

impl FolderCatalog {
    pub fn latest_manifest(&self, library_id: Uuid) -> Option<&ManifestEntry> {
        self.manifests.get(&library_id)?.iter().max_by_key(|m| {
            (
                m.key_epoch,
                m.manifest_revision,
                m.path.file_name().map(std::ffi::OsStr::to_os_string),
            )
        })
    }

    #[cfg(test)]
    pub fn latest_checkpoint(&self, library_id: Uuid, key_epoch: u32) -> Option<&BatchFileEntry> {
        self.epoch_checkpoints(library_id, key_epoch)
            .into_iter()
            .next()
    }

    pub fn epoch_checkpoints(&self, library_id: Uuid, key_epoch: u32) -> Vec<&BatchFileEntry> {
        let mut items: Vec<&BatchFileEntry> = self
            .checkpoints
            .get(&library_id)
            .into_iter()
            .flatten()
            .filter(|c| c.key_epoch == key_epoch)
            .collect();
        items.sort_by(|a, b| b.hlc.cmp(&a.hlc).then_with(|| b.id.cmp(&a.id)));
        items
    }

    pub fn epoch_deltas(&self, library_id: Uuid, key_epoch: u32) -> Vec<&BatchFileEntry> {
        let mut items: Vec<&BatchFileEntry> = self
            .deltas
            .get(&library_id)
            .into_iter()
            .flatten()
            .filter(|d| d.key_epoch == key_epoch)
            .collect();
        items.sort_by(|a, b| a.hlc.cmp(&b.hlc).then_with(|| a.id.cmp(&b.id)));
        items
    }
}

pub(super) fn manifest_filename(
    library_id: Uuid,
    key_epoch: u32,
    manifest_revision: u64,
) -> String {
    format!(
        "manifest-{}-e{key_epoch:04}-r{manifest_revision:08}{EXTENSION}",
        library_id.simple()
    )
}

pub(super) fn delta_filename(
    library_id: Uuid,
    key_epoch: u32,
    hlc: HlcTimestamp,
    batch_id: Uuid,
) -> String {
    format!(
        "delta-{}-e{key_epoch:04}-{}-{}{EXTENSION}",
        library_id.simple(),
        hlc.to_sortable_string(),
        batch_id.simple()
    )
}

pub(super) fn checkpoint_filename(
    library_id: Uuid,
    key_epoch: u32,
    hlc: HlcTimestamp,
    checkpoint_id: Uuid,
) -> String {
    format!(
        "checkpoint-{}-e{key_epoch:04}-{}-{}{EXTENSION}",
        library_id.simple(),
        hlc.to_sortable_string(),
        checkpoint_id.simple()
    )
}

fn exact_uuid(raw: &str) -> Option<Uuid> {
    let id = Uuid::parse_str(raw).ok()?;
    (raw.len() == 32 && !id.is_nil()).then_some(id)
}

fn parse_manifest_stem(stem: &str) -> Option<(Uuid, u32, u64)> {
    let rest = stem.strip_prefix("manifest-")?;
    let mut parts = rest.split('-');
    let lib = exact_uuid(parts.next()?)?;
    let epoch = parts.next()?.strip_prefix('e')?.parse::<u32>().ok()?;
    let rev = parts.next()?.strip_prefix('r')?.parse::<u64>().ok()?;
    if parts.next().is_some() || epoch == 0 || epoch == u32::MAX || rev == 0 || rev == u64::MAX {
        return None;
    }
    Some((lib, epoch, rev))
}

fn parse_batch_stem(stem: &str, prefix: &str) -> Option<(Uuid, u32, HlcTimestamp, Uuid)> {
    let rest = stem.strip_prefix(prefix)?;
    // Format: <lib32>-e<epoch4>-<wall16>-<logical8>-<dev32>-<id32>
    let parts: Vec<&str> = rest.split('-').collect();
    if parts.len() != 6 {
        return None;
    }
    let lib = exact_uuid(parts[0])?;
    let epoch = parts[1].strip_prefix('e')?.parse::<u32>().ok()?;
    let hlc_str = format!("{}-{}-{}", parts[2], parts[3], parts[4]);
    let hlc = HlcTimestamp::from_sortable_str(&hlc_str)?;
    let id = exact_uuid(parts[5])?;
    if epoch == 0 {
        return None;
    }
    Some((lib, epoch, hlc, id))
}

fn parse_legacy_library_stem(stem: &str) -> Option<Uuid> {
    exact_uuid(stem.strip_prefix("library-")?)
}

fn parse_legacy_pair_stem(stem: &str, prefix: &str) -> Option<(Uuid, Uuid)> {
    let rest = stem.strip_prefix(prefix)?;
    let (lib_raw, rev_raw) = rest.split_once('-')?;
    Some((exact_uuid(lib_raw)?, exact_uuid(rev_raw)?))
}

fn resolve_library_root(path: &Path) -> PathBuf {
    if path.file_name().is_some_and(|name| name == LIBRARY_DIR) {
        path.to_path_buf()
    } else {
        path.join(LIBRARY_DIR)
    }
}

/// Scans the sync directory without crashing on iCloud/Google Drive conflict copies.
#[allow(clippy::too_many_lines)]
pub(super) fn scan_directory(path: &Path) -> Result<FolderCatalog, SyncError> {
    if !path.is_dir() {
        return Err(SyncError::CannotRead);
    }
    let root = resolve_library_root(path);
    let mut catalog = FolderCatalog {
        root: root.clone(),
        ..FolderCatalog::default()
    };
    match fs::symlink_metadata(&root) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(catalog),
        Ok(metadata) if metadata.is_dir() => {}
        _ => return Err(SyncError::CannotRead),
    }

    for entry in fs::read_dir(&root).map_err(|_| SyncError::CannotRead)? {
        let entry = entry.map_err(|_| SyncError::CannotRead)?;
        let raw_name = entry.file_name();
        let raw_str = raw_name.to_string_lossy();
        let (logical_name, is_icloud_placeholder) = if let Some(inner) = raw_str
            .strip_prefix('.')
            .and_then(|s| s.strip_suffix(".icloud"))
        {
            (inner, true)
        } else {
            (raw_str.as_ref(), false)
        };
        let Some(stem) = logical_name.strip_suffix(EXTENSION) else {
            continue;
        };

        let logical_path = root.join(logical_name);
        let (evicted, size) = if is_icloud_placeholder {
            (true, 0)
        } else {
            match fs::symlink_metadata(&logical_path) {
                Ok(meta) if meta.is_file() => (meta.len() == 0, meta.len()),
                Ok(_) => continue,
                Err(_) => (true, 0),
            }
        };

        if let Some((lib, epoch, rev)) = parse_manifest_stem(stem) {
            catalog.libraries.insert(lib);
            if evicted {
                catalog.evicted_paths.push(logical_path.clone());
            }
            catalog
                .manifests
                .entry(lib)
                .or_default()
                .push(ManifestEntry {
                    library_id: lib,
                    key_epoch: epoch,
                    manifest_revision: rev,
                    path: logical_path,
                    evicted,
                });
        } else if let Some((lib, epoch, hlc, id)) = parse_batch_stem(stem, "delta-") {
            if evicted {
                catalog.evicted_paths.push(logical_path.clone());
            }
            catalog.deltas.entry(lib).or_default().push(BatchFileEntry {
                library_id: lib,
                key_epoch: epoch,
                hlc,
                id,
                path: logical_path,
                evicted,
                size,
            });
        } else if let Some((lib, epoch, hlc, id)) = parse_batch_stem(stem, "checkpoint-") {
            if evicted {
                catalog.evicted_paths.push(logical_path.clone());
            }
            catalog
                .checkpoints
                .entry(lib)
                .or_default()
                .push(BatchFileEntry {
                    library_id: lib,
                    key_epoch: epoch,
                    hlc,
                    id,
                    path: logical_path,
                    evicted,
                    size,
                });
        } else if let Some(lib) = parse_legacy_library_stem(stem) {
            catalog.legacy_libraries.insert(lib);
            if evicted {
                catalog.evicted_paths.push(logical_path.clone());
            }
            catalog
                .legacy_library_files
                .entry(lib)
                .and_modify(|existing| {
                    if existing.1 && !evicted {
                        *existing = (logical_path.clone(), false);
                    }
                })
                .or_insert((logical_path, evicted));
        } else if let Some((lib, rev)) = parse_legacy_pair_stem(stem, "extra-revision-") {
            if evicted {
                catalog.evicted_paths.push(logical_path.clone());
            }
            catalog.legacy_extra_revisions.entry(lib).or_default().push(
                LegacyExtraRevisionFileEntry {
                    library_id: lib,
                    revision_id: rev,
                    path: logical_path,
                    evicted,
                },
            );
        } else if let Some((lib, rev)) = parse_legacy_pair_stem(stem, "server-revision-") {
            if evicted {
                catalog.evicted_paths.push(logical_path.clone());
            }
            catalog
                .legacy_revisions
                .entry(lib)
                .or_default()
                .push(LegacyRevisionFileEntry {
                    library_id: lib,
                    revision_id: rev,
                    server_scoped: true,
                    path: logical_path,
                    evicted,
                });
        } else if let Some((lib, rev)) = parse_legacy_pair_stem(stem, "revision-") {
            if evicted {
                catalog.evicted_paths.push(logical_path.clone());
            }
            catalog
                .legacy_revisions
                .entry(lib)
                .or_default()
                .push(LegacyRevisionFileEntry {
                    library_id: lib,
                    revision_id: rev,
                    server_scoped: false,
                    path: logical_path,
                    evicted,
                });
        } else if stem.starts_with("delta-")
            || stem.starts_with("checkpoint-")
            || stem.starts_with("manifest-")
        {
            // Cloud-drive conflict copy (e.g. "delta-... (1).nodalconnections" or "... 2.nodalconnections").
            if !is_icloud_placeholder && !evicted {
                catalog.conflict_copies.push(entry.path());
            }
        }
    }

    Ok(catalog)
}

/// Triggers macOS iCloud downloads for ALL evicted paths in one batch instead of one per tick.
#[cfg(target_os = "macos")]
pub(super) fn trigger_icloud_downloads(paths: &[PathBuf]) {
    use objc2_foundation::{NSFileManager, NSString, NSURL};
    let manager = NSFileManager::defaultManager();
    for path in paths {
        if let Some(path_str) = path.to_str() {
            let url = NSURL::fileURLWithPath(&NSString::from_str(path_str));
            let _ = manager.startDownloadingUbiquitousItemAtURL_error(&url);
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub(super) fn trigger_icloud_downloads(_paths: &[PathBuf]) {}

pub(super) fn read_bounded(path: &Path, max_bytes: usize) -> Result<Vec<u8>, SyncError> {
    let metadata = fs::symlink_metadata(path).map_err(|_| {
        trigger_icloud_downloads(&[path.to_path_buf()]);
        SyncError::FolderWaiting
    })?;
    if !metadata.is_file() {
        return Err(SyncError::InvalidFile);
    }
    if metadata.len() == 0 {
        trigger_icloud_downloads(&[path.to_path_buf()]);
        return Err(SyncError::FolderWaiting);
    }
    if metadata.len() > max_bytes as u64 {
        return Err(SyncError::TooLarge);
    }
    let file = open_regular_nofollow(path).map_err(|_| SyncError::InvalidFile)?;
    let fd_meta = file.metadata().map_err(|_| SyncError::FolderWaiting)?;
    if !fd_meta.is_file() {
        return Err(SyncError::InvalidFile);
    }
    if fd_meta.len() == 0 {
        trigger_icloud_downloads(&[path.to_path_buf()]);
        return Err(SyncError::FolderWaiting);
    }
    if fd_meta.len() > max_bytes as u64 {
        return Err(SyncError::TooLarge);
    }
    let mut bytes = Vec::new();
    file.take(max_bytes as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| SyncError::FolderWaiting)?;
    if bytes.is_empty() {
        trigger_icloud_downloads(&[path.to_path_buf()]);
        return Err(SyncError::FolderWaiting);
    }
    if bytes.len() > max_bytes {
        return Err(SyncError::TooLarge);
    }
    Ok(bytes)
}

/// Writes an immutable encrypted file with short backoff retry for cloud-drive file lock races.
pub(super) fn write_immutable_file(
    folder: &Path,
    file_name: &str,
    bytes: &[u8],
) -> Result<(), SyncError> {
    let target = folder.join(file_name);
    for attempt in 0..3 {
        let write_result = (|| -> Result<(), SyncError> {
            let mut tmp =
                tempfile::NamedTempFile::new_in(folder).map_err(|_| SyncError::CannotWrite)?;
            tmp.write_all(bytes).map_err(|_| SyncError::CannotWrite)?;
            tmp.as_file()
                .sync_all()
                .map_err(|_| SyncError::CannotWrite)?;
            match tmp.persist_noclobber(&target) {
                Ok(_) => Ok(()),
                Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => {
                    // Idempotent: if identical bytes already exist at target, treat as published.
                    if read_bounded(&target, bytes.len()).ok().as_deref() == Some(bytes) {
                        Ok(())
                    } else {
                        Err(SyncError::CannotWrite)
                    }
                }
                Err(_) => Err(SyncError::CannotWrite),
            }
        })();
        match write_result {
            Ok(()) => return Ok(()),
            Err(_) if attempt < 2 => thread::sleep(Duration::from_millis(60 * (attempt + 1))),
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::CannotWrite)
}

fn aead_key(raw: &[u8; 32]) -> aead::LessSafeKey {
    aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, raw).expect("AES-256 key length is fixed"),
    )
}

pub(super) fn seal_manifest(
    manifest: &LibraryManifest,
    passphrase: &str,
) -> Result<Vec<u8>, SyncError> {
    seal_password(MANIFEST_MAGIC, ENVELOPE_VERSION, manifest, passphrase)
}

pub(super) fn open_manifest_verified(
    bytes: &[u8],
    passphrase: &str,
    expected_library: Uuid,
    expected_epoch: u32,
    expected_revision: u64,
) -> Result<LibraryManifest, SyncError> {
    let manifest: LibraryManifest = open_password(MANIFEST_MAGIC, bytes, passphrase)?;
    if manifest.library_id != expected_library
        || manifest.key_epoch != expected_epoch
        || manifest.manifest_revision != expected_revision
        || manifest.key_epoch == 0
        || manifest.key_epoch == u32::MAX
        || manifest.manifest_revision == 0
        || manifest.manifest_revision == u64::MAX
    {
        return Err(SyncError::InvalidFile);
    }
    Ok(manifest)
}

fn build_envelope_header(
    magic: &[u8],
    library_id: Uuid,
    key_epoch: u32,
    item_id: Uuid,
    nonce: &[u8; NONCE_LEN],
) -> Vec<u8> {
    let mut header = Vec::with_capacity(magic.len() + 1 + 16 + 4 + 16 + NONCE_LEN);
    header.extend_from_slice(magic);
    header.push(ENVELOPE_VERSION);
    header.extend_from_slice(library_id.as_bytes());
    header.extend_from_slice(&key_epoch.to_be_bytes());
    header.extend_from_slice(item_id.as_bytes());
    header.extend_from_slice(nonce);
    header
}

fn seal_envelope<T: Serialize>(
    magic: &[u8],
    library_id: Uuid,
    key_epoch: u32,
    item_id: Uuid,
    data: &T,
    key: &[u8; 32],
    max_bytes: usize,
) -> Result<Vec<u8>, SyncError> {
    let mut nonce = [0_u8; NONCE_LEN];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| SyncError::Unavailable)?;
    let header = build_envelope_header(magic, library_id, key_epoch, item_id, &nonce);
    let payload = Zeroizing::new(serde_json::to_vec(data).map_err(|_| SyncError::Unavailable)?);
    if header.len() + payload.len() + aead::MAX_TAG_LEN > max_bytes {
        return Err(SyncError::TooLarge);
    }
    seal_payload(&aead_key(key), header, &nonce, payload)
}

fn open_envelope<T: serde::de::DeserializeOwned>(
    magic: &[u8],
    bytes: &[u8],
    key: &[u8; 32],
    expected_library: Uuid,
    expected_epoch: u32,
) -> Result<(Uuid, T), SyncError> {
    let prefix = magic.len();
    let header_len = prefix + 1 + 16 + 4 + 16 + NONCE_LEN;
    if bytes.len() < header_len + aead::MAX_TAG_LEN || !bytes.starts_with(magic) {
        return Err(SyncError::InvalidFile);
    }
    if bytes[prefix] != ENVELOPE_VERSION {
        return Err(SyncError::UnsupportedVersion);
    }
    let (header, ciphertext) = bytes.split_at(header_len);
    let lib_bytes: [u8; 16] = header[prefix + 1..prefix + 17]
        .try_into()
        .map_err(|_| SyncError::InvalidFile)?;
    let epoch_bytes: [u8; 4] = header[prefix + 17..prefix + 21]
        .try_into()
        .map_err(|_| SyncError::InvalidFile)?;
    let item_bytes: [u8; 16] = header[prefix + 21..prefix + 37]
        .try_into()
        .map_err(|_| SyncError::InvalidFile)?;
    let nonce = &header[prefix + 37..header_len];

    let header_lib = Uuid::from_bytes(lib_bytes);
    let header_epoch = u32::from_be_bytes(epoch_bytes);
    let header_item = Uuid::from_bytes(item_bytes);
    if header_lib != expected_library || header_epoch != expected_epoch {
        return Err(SyncError::InvalidFile);
    }
    let decoded: T = open_payload(&aead_key(key), header, nonce, ciphertext)?;
    Ok((header_item, decoded))
}

pub(super) fn delta_envelope_overhead() -> usize {
    DELTA_MAGIC.len() + 1 + 16 + 4 + 16 + NONCE_LEN + aead::MAX_TAG_LEN
}

pub(super) fn open_legacy_library(
    bytes: &[u8],
    passphrase: &str,
    expected_library: Uuid,
) -> Result<LegacyLibrary, SyncError> {
    let lib: LegacyLibrary = open_password(LEGACY_LIBRARY_MAGIC, bytes, passphrase)?;
    if lib.id != expected_library {
        return Err(SyncError::InvalidFile);
    }
    Ok(lib)
}

pub(super) fn open_legacy_revision_raw<T: serde::de::DeserializeOwned>(
    magic: &[u8],
    file: &[u8],
    key: &[u8; 32],
) -> Result<T, SyncError> {
    let prefix = magic.len() + 1;
    let header_len = prefix + NONCE_LEN;
    if file.len() < header_len + aead::MAX_TAG_LEN || !file.starts_with(magic) {
        return Err(SyncError::InvalidFile);
    }
    if file[prefix - 1] != LEGACY_VERSION {
        return Err(SyncError::UnsupportedVersion);
    }
    let (header, payload) = file.split_at(header_len);
    open_payload(&aead_key(key), header, &header[prefix..], payload)
}

#[cfg(test)]
pub(super) fn seal_legacy_library(
    lib: &LegacyLibrary,
    passphrase: &str,
) -> Result<Vec<u8>, SyncError> {
    seal_password(LEGACY_LIBRARY_MAGIC, LEGACY_VERSION, lib, passphrase)
}

#[cfg(test)]
pub(super) fn seal_legacy_revision_raw<T: Serialize>(
    magic: &[u8],
    data: &T,
    key: &[u8; 32],
    max_bytes: usize,
) -> Result<Vec<u8>, SyncError> {
    let mut nonce = [0_u8; NONCE_LEN];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| SyncError::Unavailable)?;
    let mut header = magic.to_vec();
    header.push(LEGACY_VERSION);
    header.extend_from_slice(&nonce);
    let payload = Zeroizing::new(serde_json::to_vec(data).map_err(|_| SyncError::Unavailable)?);
    if header.len() + payload.len() + aead::MAX_TAG_LEN > max_bytes {
        return Err(SyncError::TooLarge);
    }
    seal_payload(&aead_key(key), header, &nonce, payload)
}

pub(super) fn seal_delta(batch: &DeltaBatch, key: &[u8; 32]) -> Result<Vec<u8>, SyncError> {
    seal_envelope(
        DELTA_MAGIC,
        batch.library_id,
        batch.key_epoch,
        batch.batch_id,
        batch,
        key,
        MAX_DELTA_BYTES,
    )
}

pub(super) fn open_delta(
    bytes: &[u8],
    key: &[u8; 32],
    expected_library: Uuid,
    expected_epoch: u32,
) -> Result<DeltaBatch, SyncError> {
    let (header_id, batch): (Uuid, DeltaBatch) =
        open_envelope(DELTA_MAGIC, bytes, key, expected_library, expected_epoch)?;
    if batch.batch_id != header_id
        || batch.library_id != expected_library
        || batch.key_epoch != expected_epoch
    {
        return Err(SyncError::InvalidFile);
    }
    Ok(batch)
}

pub(super) fn seal_checkpoint(
    checkpoint: &Checkpoint,
    key: &[u8; 32],
) -> Result<Vec<u8>, SyncError> {
    seal_envelope(
        CHECKPOINT_MAGIC,
        checkpoint.library_id,
        checkpoint.key_epoch,
        checkpoint.checkpoint_id,
        checkpoint,
        key,
        MAX_CHECKPOINT_BYTES,
    )
}

pub(super) fn open_checkpoint(
    bytes: &[u8],
    key: &[u8; 32],
    expected_library: Uuid,
    expected_epoch: u32,
) -> Result<Checkpoint, SyncError> {
    let (header_id, ckpt): (Uuid, Checkpoint) = open_envelope(
        CHECKPOINT_MAGIC,
        bytes,
        key,
        expected_library,
        expected_epoch,
    )?;
    if ckpt.checkpoint_id != header_id
        || ckpt.library_id != expected_library
        || ckpt.key_epoch != expected_epoch
    {
        return Err(SyncError::InvalidFile);
    }
    Ok(ckpt)
}

pub(super) fn open_delta_verified(
    bytes: &[u8],
    key: &[u8; 32],
    entry: &BatchFileEntry,
) -> Result<DeltaBatch, SyncError> {
    let batch = open_delta(bytes, key, entry.library_id, entry.key_epoch)?;
    if batch.batch_id != entry.id || batch.created_hlc != entry.hlc {
        return Err(SyncError::InvalidFile);
    }
    Ok(batch)
}

pub(super) fn open_checkpoint_verified(
    bytes: &[u8],
    key: &[u8; 32],
    entry: &BatchFileEntry,
) -> Result<Checkpoint, SyncError> {
    let ckpt = open_checkpoint(bytes, key, entry.library_id, entry.key_epoch)?;
    if ckpt.checkpoint_id != entry.id || ckpt.created_hlc != entry.hlc {
        return Err(SyncError::InvalidFile);
    }
    Ok(ckpt)
}

/// Opportunistically tries to parse a cloud-drive conflict copy as a Delta or Checkpoint.
pub(super) enum ConflictCopyPayload {
    Delta(DeltaBatch),
    Checkpoint(Checkpoint),
    Ignored,
}

pub(super) fn try_open_conflict_copy(
    path: &Path,
    key: &[u8; 32],
    expected_library: Uuid,
    expected_epoch: u32,
) -> ConflictCopyPayload {
    let Ok(bytes) = read_bounded(path, MAX_CHECKPOINT_BYTES) else {
        return ConflictCopyPayload::Ignored;
    };
    if bytes.starts_with(DELTA_MAGIC)
        && let Ok(batch) = open_delta(&bytes, key, expected_library, expected_epoch)
    {
        return ConflictCopyPayload::Delta(batch);
    }
    if bytes.starts_with(CHECKPOINT_MAGIC)
        && let Ok(ckpt) = open_checkpoint(&bytes, key, expected_library, expected_epoch)
    {
        return ConflictCopyPayload::Checkpoint(ckpt);
    }
    ConflictCopyPayload::Ignored
}

/// Removes absorbed delta, explicitly absorbed checkpoint, and old conflict-copy files older than `grace_secs`.
pub(super) fn gc_absorbed_files(
    catalog: &FolderCatalog,
    library_id: Uuid,
    key_epoch: u32,
    latest_checkpoint_id: Uuid,
    absorbed_batches: &BTreeSet<Uuid>,
    absorbed_checkpoints: &BTreeSet<Uuid>,
    grace_secs: u64,
) {
    let now = SystemTime::now();
    let is_old_enough = |path: &Path| {
        if grace_secs == 0 {
            return true;
        }
        fs::symlink_metadata(path)
            .ok()
            .and_then(|meta| meta.modified().ok())
            .and_then(|mtime| now.duration_since(mtime).ok())
            .is_some_and(|age| age >= Duration::from_secs(grace_secs))
    };

    for delta in catalog.epoch_deltas(library_id, key_epoch) {
        if absorbed_batches.contains(&delta.id) && !delta.evicted && is_old_enough(&delta.path) {
            let _ = fs::remove_file(&delta.path);
        }
    }
    for ckpt in catalog
        .checkpoints
        .get(&library_id)
        .into_iter()
        .flatten()
        .filter(|c| {
            c.key_epoch == key_epoch
                && c.id != latest_checkpoint_id
                && absorbed_checkpoints.contains(&c.id)
        })
    {
        if !ckpt.evicted && is_old_enough(&ckpt.path) {
            let _ = fs::remove_file(&ckpt.path);
        }
    }
    let lib_tag = library_id.simple().to_string();
    for copy in &catalog.conflict_copies {
        if copy
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.contains(&lib_tag))
            && is_old_enough(copy)
        {
            let _ = fs::remove_file(copy);
        }
    }
}

/// Removes superseded manifest files for the same library (kept clean on passphrase change).
pub(super) fn gc_superseded_manifests(
    catalog: &FolderCatalog,
    library_id: Uuid,
    keep_epoch: u32,
    keep_revision: u64,
) {
    for entry in catalog.manifests.get(&library_id).into_iter().flatten() {
        if entry.key_epoch < keep_epoch
            || (entry.key_epoch == keep_epoch && entry.manifest_revision < keep_revision)
        {
            let _ = fs::remove_file(&entry.path);
        }
    }
}

/// Removes superseded manifests and ONLY the specific old-epoch delta, checkpoint, and conflict-copy
/// files proven to have been absorbed into the new epoch checkpoint. Never deletes late-arriving
/// old-epoch files or unabsorbed/active-epoch conflict copies.
pub(super) fn gc_old_epochs(
    catalog: &FolderCatalog,
    library_id: Uuid,
    active_epoch: u32,
    absorbed_deltas: &BTreeSet<Uuid>,
    absorbed_checkpoints: &BTreeSet<Uuid>,
    absorbed_conflict_copies: &BTreeSet<PathBuf>,
) {
    for entry in catalog.manifests.get(&library_id).into_iter().flatten() {
        if entry.key_epoch < active_epoch {
            let _ = fs::remove_file(&entry.path);
        }
    }
    for entry in catalog.deltas.get(&library_id).into_iter().flatten() {
        if entry.key_epoch < active_epoch && absorbed_deltas.contains(&entry.id) && !entry.evicted {
            let _ = fs::remove_file(&entry.path);
        }
    }
    for entry in catalog.checkpoints.get(&library_id).into_iter().flatten() {
        if entry.key_epoch < active_epoch
            && absorbed_checkpoints.contains(&entry.id)
            && !entry.evicted
        {
            let _ = fs::remove_file(&entry.path);
        }
    }
    for copy in &catalog.conflict_copies {
        if absorbed_conflict_copies.contains(copy) {
            let _ = fs::remove_file(copy);
        }
    }
}
