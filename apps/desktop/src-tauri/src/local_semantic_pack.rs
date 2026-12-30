//! Silent background downloader and integrity verifier for offline neural & concept semantic packs.
//!
//! Security & privacy invariants:
//! - Never initiates network requests when `local_semantic_search` is disabled or `offline_mode` is active.
//! - Production requests strictly require HTTPS (`https_only(true)`); plaintext HTTP is allowed only
//!   for explicit loopback (`127.0.0.1` / `localhost` / `[::1]`) test overrides.
//! - Never attaches credentials, cookies, or database/query data; rejects URLs containing userinfo.
//! - Streams into a staging directory with a 128 MiB per-file hard cap (`16 MiB` for legacy JSON packs),
//!   verifies cryptographic SHA-256 digests and model structure (`validate_neural_pack_dir` / JSON bounds),
//!   and atomically swaps into `semantic-packs/active/` so half-written files are never exposed.
//! - On any failure (offline, 404, timeout, invalid payload), silently falls back to the built-in
//!   48-cluster `bilingual-hybrid-v1` embedder without surfacing errors to the user.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{Emitter, Manager};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

use crate::{
    AppState,
    local_semantic_index::{LocalSemanticIndex, SemanticIndexStatus},
    local_semantic_neural::{
        MAX_NEURAL_WEIGHTS_BYTES, NEURAL_CONFIG_FILENAME, NEURAL_VOCAB_FILENAME,
        NEURAL_WEIGHTS_FILENAME, validate_neural_pack_dir,
    },
};

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) const DEFAULT_MANIFEST_URL: &str = "https://github.com/akz142857/NodalStudio/releases/latest/download/nodalstudio-semantic-pack.json";
pub(crate) const MANIFEST_URL_ENV: &str = "NODALSTUDIO_SEMANTIC_PACK_URL";
pub(crate) const STATUS_CHANGED_EVENT: &str = "local-semantic-status-changed";

pub(crate) const NEURAL_MODEL_ID: &str = "bge-small-zh-v1.5";
pub(crate) const NEURAL_MODEL_VERSION: &str = "1.5.0";
pub(crate) const NEURAL_MODEL_DIMENSIONS: usize = 512;
pub(crate) const NEURAL_FORMAT_VERSION: u32 = 2;

pub(crate) const OFFICIAL_NEURAL_MIRRORS: &[&str] = &[
    "https://huggingface.co/BAAI/bge-small-zh-v1.5/resolve/main",
    "https://hf-mirror.com/BAAI/bge-small-zh-v1.5/resolve/main",
];

#[derive(Debug, Clone, Copy)]
pub(crate) struct PinnedPackFile {
    pub(crate) name: &'static str,
    pub(crate) bytes: u64,
    pub(crate) sha256: &'static str,
}

/// Official `BAAI/bge-small-zh-v1.5` (MIT license) pinned files & SHA-256 digests.
pub(crate) const OFFICIAL_BGE_FILES: &[PinnedPackFile] = &[
    PinnedPackFile {
        name: NEURAL_CONFIG_FILENAME,
        bytes: 776,
        sha256: "3853a7979202c348751b753e36f579c41d8da7d36af617d3d907e1fc9b441f2a",
    },
    PinnedPackFile {
        name: NEURAL_VOCAB_FILENAME,
        bytes: 109_540,
        sha256: "45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c",
    },
    PinnedPackFile {
        name: NEURAL_WEIGHTS_FILENAME,
        bytes: 95_827_648,
        sha256: "354763b9b1357bc9c44f62c6be2276321081ed2567773608c0d0785b61d5a026",
    },
];

pub(crate) const PACKS_DIR_NAME: &str = "semantic-packs";
pub(crate) const ACTIVE_DIR_NAME: &str = "active";
pub(crate) const MANIFEST_FILENAME: &str = "manifest.json";
pub(crate) const PACK_FILENAME: &str = "pack.json";
pub(crate) const UNINSTALLED_MARKER: &str = ".uninstalled";

pub(crate) const FORMAT_VERSION: u32 = 1;
pub(crate) const MAX_PACK_BYTES: u64 = 16 * 1024 * 1024;
pub(crate) const MAX_NEURAL_FILE_BYTES: u64 = MAX_NEURAL_WEIGHTS_BYTES;
const MAX_MANIFEST_BYTES: u64 = 16 * 1024 * 1024;
const DOWNLOAD_TIMEOUT: Duration = Duration::from_mins(3);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const PROGRESS_STEP_PERCENT: u8 = 5;
const STARTUP_DELAY: Duration = Duration::from_secs(3);
const MAX_REDIRECTS: usize = 5;

const MAX_CLUSTERS: usize = 4_096;
const MAX_TERMS_PER_CLUSTER: usize = 256;
const MAX_TOTAL_TERMS: usize = 65_536;
const MAX_MODEL_ID_LEN: usize = 128;
const MAX_VERSION_LEN: usize = 64;
const MAX_CLUSTER_ID_LEN: usize = 64;
const MAX_TERM_LEN: usize = 128;
const MAX_NEURAL_DIMENSIONS: usize = 4_096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SemanticPackState {
    Ready,
    Downloading,
    BuiltinFallback,
    NotInstalled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SemanticPackSource {
    Downloaded,
    Builtin,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum PackDownloadState {
    #[default]
    Idle,
    Downloading {
        progress: u8,
    },
    Fallback,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SemanticPackKind {
    NeuralBert,
    ConceptClusters,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NeuralPackFileEntry {
    pub(crate) name: String,
    pub(crate) sha256: String,
    pub(crate) bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) download_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NeuralPackManifest {
    pub(crate) format_version: u32,
    pub(crate) kind: SemanticPackKind,
    pub(crate) model_id: String,
    pub(crate) version: String,
    pub(crate) dimensions: usize,
    #[serde(default)]
    pub(crate) files: Vec<NeuralPackFileEntry>,
}

/// Active installed semantic pack loaded from `semantic-packs/active/`.
#[derive(Debug, Clone)]
pub(crate) enum InstalledPack {
    NeuralBert {
        model_id: String,
        dimensions: usize,
        dir: PathBuf,
    },
    ConceptClusters(SemanticPackBundle),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SemanticPackManifest {
    pub(crate) format_version: u32,
    pub(crate) model_id: String,
    pub(crate) version: String,
    #[serde(default)]
    pub(crate) sha256: String,
    #[serde(default)]
    pub(crate) bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) download_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) clusters_file: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PackConceptCluster {
    pub(crate) id: String,
    #[serde(default)]
    pub(crate) zh: Vec<String>,
    #[serde(default)]
    pub(crate) en: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SemanticPackBundle {
    pub(crate) format_version: u32,
    pub(crate) model_id: String,
    pub(crate) version: String,
    pub(crate) clusters: Vec<PackConceptCluster>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DownloadOutcome {
    Installed,
    SkippedAlreadyInstalled,
    SkippedDisabledOrOffline,
    SkippedUninstalled,
    SkippedInFlight,
    Fallback,
}

pub(crate) fn active_pack_dir(packs_dir: &Path) -> PathBuf {
    packs_dir.join(ACTIVE_DIR_NAME)
}

pub(crate) fn uninstalled_marker_path(packs_dir: &Path) -> PathBuf {
    packs_dir.join(UNINSTALLED_MARKER)
}

pub(crate) fn is_uninstalled_marked(packs_dir: &Path) -> bool {
    uninstalled_marker_path(packs_dir).is_file()
}

pub(crate) fn write_uninstalled_marker(packs_dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(packs_dir)?;
    std::fs::write(uninstalled_marker_path(packs_dir), b"")
}

pub(crate) fn remove_uninstalled_marker(packs_dir: &Path) {
    let _ = std::fs::remove_file(uninstalled_marker_path(packs_dir));
}

pub(crate) fn remove_active_pack_files(packs_dir: &Path) -> std::io::Result<()> {
    let active = active_pack_dir(packs_dir);
    if active.exists() {
        std::fs::remove_dir_all(&active)?;
    }
    cleanup_transient_dirs(packs_dir);
    Ok(())
}

pub(crate) fn remove_all_pack_storage(packs_dir: &Path) -> std::io::Result<()> {
    if packs_dir.exists() {
        std::fs::remove_dir_all(packs_dir)?;
    }
    Ok(())
}

fn cleanup_transient_dirs(packs_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(packs_dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if (name_str.starts_with(".tmp-") || name_str.starts_with(".old-")) && entry.path().is_dir()
        {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Computes total disk usage for installed semantic packs, ignoring transient dotfiles/dirs.
pub(crate) fn packs_storage_bytes(packs_dir: &Path) -> u64 {
    fn walk(dir: &Path) -> u64 {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return 0;
        };
        let mut total = 0_u64;
        for entry in entries.filter_map(Result::ok) {
            let name = entry.file_name();
            if name.to_str().is_some_and(|s| s.starts_with('.')) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            } else if meta.is_dir() {
                total = total.saturating_add(walk(&entry.path()));
            }
        }
        total
    }

    if !packs_dir.is_dir() {
        return 0;
    }
    walk(packs_dir)
}

fn is_valid_id(value: &str, max_len: usize) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty() && trimmed.len() <= max_len && !trimmed.chars().any(char::is_control)
}

fn is_safe_relative_filename(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 128
        && !trimmed.starts_with('/')
        && !trimmed.contains('\\')
        && !trimmed.contains("..")
        && !trimmed.chars().any(char::is_control)
}

fn is_valid_sha256_hex(value: &str) -> bool {
    let trimmed = value.trim();
    trimmed.len() == 64 && trimmed.chars().all(|c| c.is_ascii_hexdigit())
}

pub(crate) fn validate_manifest(manifest: &SemanticPackManifest) -> Result<(), &'static str> {
    if manifest.format_version != FORMAT_VERSION {
        return Err("Unsupported semantic pack manifest format version.");
    }
    if !is_valid_id(&manifest.model_id, MAX_MODEL_ID_LEN) {
        return Err("Semantic pack manifest has an invalid modelId.");
    }
    if !is_valid_id(&manifest.version, MAX_VERSION_LEN) {
        return Err("Semantic pack manifest has an invalid version.");
    }
    if manifest.bytes > MAX_PACK_BYTES {
        return Err("Semantic pack manifest declares a payload larger than 16 MiB.");
    }
    let sha = manifest.sha256.trim();
    if !sha.is_empty() && !is_valid_sha256_hex(sha) {
        return Err("Semantic pack manifest has an invalid SHA-256 digest.");
    }
    if let Some(file) = manifest.clusters_file.as_deref()
        && !file.trim().is_empty()
        && !is_safe_relative_filename(file)
    {
        return Err("Semantic pack manifest has an unsafe clustersFile.");
    }
    Ok(())
}

pub(crate) fn validate_bundle(bundle: &SemanticPackBundle) -> Result<(), &'static str> {
    if bundle.format_version != FORMAT_VERSION {
        return Err("Unsupported semantic pack bundle format version.");
    }
    if !is_valid_id(&bundle.model_id, MAX_MODEL_ID_LEN) {
        return Err("Semantic pack bundle has an invalid modelId.");
    }
    if !is_valid_id(&bundle.version, MAX_VERSION_LEN) {
        return Err("Semantic pack bundle has an invalid version.");
    }
    if bundle.clusters.is_empty() || bundle.clusters.len() > MAX_CLUSTERS {
        return Err("Semantic pack bundle must contain between 1 and 4096 concept clusters.");
    }

    let mut total_terms = 0_usize;
    for cluster in &bundle.clusters {
        if !is_valid_id(&cluster.id, MAX_CLUSTER_ID_LEN) {
            return Err("Semantic pack cluster has an invalid id.");
        }
        if cluster.zh.len() > MAX_TERMS_PER_CLUSTER || cluster.en.len() > MAX_TERMS_PER_CLUSTER {
            return Err("Semantic pack cluster exceeds maximum term count.");
        }
        let mut valid_terms = 0_usize;
        for term in cluster.zh.iter().chain(cluster.en.iter()) {
            let trimmed = term.trim();
            if trimmed.is_empty()
                || trimmed.chars().count() > MAX_TERM_LEN
                || trimmed.chars().any(char::is_control)
            {
                return Err("Semantic pack cluster contains an invalid term.");
            }
            valid_terms += 1;
        }
        if valid_terms == 0 {
            return Err("Semantic pack cluster must contain at least one term.");
        }
        total_terms = total_terms.saturating_add(valid_terms);
        if total_terms > MAX_TOTAL_TERMS {
            return Err("Semantic pack bundle exceeds maximum total term count.");
        }
    }
    Ok(())
}

pub(crate) fn validate_neural_manifest(
    manifest: &NeuralPackManifest,
    require_files: bool,
) -> Result<(), &'static str> {
    if manifest.format_version != NEURAL_FORMAT_VERSION {
        return Err("Unsupported neural semantic pack format version.");
    }
    if manifest.kind != SemanticPackKind::NeuralBert {
        return Err("Unsupported neural semantic pack kind.");
    }
    if !is_valid_id(&manifest.model_id, MAX_MODEL_ID_LEN) {
        return Err("Neural semantic pack manifest has an invalid modelId.");
    }
    if !is_valid_id(&manifest.version, MAX_VERSION_LEN) {
        return Err("Neural semantic pack manifest has an invalid version.");
    }
    if manifest.dimensions == 0 || manifest.dimensions > MAX_NEURAL_DIMENSIONS {
        return Err("Neural semantic pack manifest has invalid dimensions.");
    }
    if require_files || !manifest.files.is_empty() {
        if manifest.files.len() != 3 {
            return Err(
                "Neural semantic pack manifest must specify config.json, vocab.txt, and model.safetensors.",
            );
        }
        let mut has_config = false;
        let mut has_vocab = false;
        let mut has_weights = false;
        for file in &manifest.files {
            if !is_safe_relative_filename(&file.name) {
                return Err("Neural semantic pack manifest contains an unsafe filename.");
            }
            if file.bytes == 0 || file.bytes > MAX_NEURAL_FILE_BYTES {
                return Err("Neural semantic pack file exceeds 128 MiB limit.");
            }
            if !is_valid_sha256_hex(&file.sha256) {
                return Err("Neural semantic pack file is missing a valid SHA-256 digest.");
            }
            match file.name.trim() {
                NEURAL_CONFIG_FILENAME => has_config = true,
                NEURAL_VOCAB_FILENAME => has_vocab = true,
                NEURAL_WEIGHTS_FILENAME => has_weights = true,
                _ => return Err("Neural semantic pack manifest contains an unexpected file."),
            }
        }
        if !(has_config && has_vocab && has_weights) {
            return Err("Neural semantic pack manifest is missing required model files.");
        }
    }
    Ok(())
}

/// Loads and validates an installed semantic pack from `semantic-packs/active/`
/// (either a v2 `neuralBert` model directory or a legacy v1 `pack.json` concept bundle).
pub(crate) fn load_installed_pack(packs_dir: &Path) -> Option<InstalledPack> {
    let active_dir = active_pack_dir(packs_dir);
    let manifest_path = active_dir.join(MANIFEST_FILENAME);
    if manifest_path.is_file()
        && let Ok(manifest_meta) = std::fs::metadata(&manifest_path)
        && manifest_meta.len() <= MAX_MANIFEST_BYTES
        && let Ok(manifest_raw) = std::fs::read_to_string(&manifest_path)
        && let Ok(neural_manifest) = serde_json::from_str::<NeuralPackManifest>(&manifest_raw)
        && validate_neural_manifest(&neural_manifest, false).is_ok()
    {
        for file in &neural_manifest.files {
            let file_meta = std::fs::metadata(active_dir.join(file.name.trim())).ok()?;
            if !file_meta.is_file() || file_meta.len() != file.bytes {
                return None;
            }
        }
        let cfg = validate_neural_pack_dir(&active_dir).ok()?;
        if cfg.hidden_size != neural_manifest.dimensions {
            return None;
        }
        return Some(InstalledPack::NeuralBert {
            model_id: neural_manifest.model_id.trim().to_owned(),
            dimensions: neural_manifest.dimensions,
            dir: active_dir,
        });
    }

    let pack_path = active_dir.join(PACK_FILENAME);
    let meta = std::fs::metadata(&pack_path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_PACK_BYTES {
        return None;
    }
    let pack_bytes = std::fs::read(&pack_path).ok()?;
    if manifest_path.is_file() {
        let manifest_meta = std::fs::metadata(&manifest_path).ok()?;
        if manifest_meta.len() > MAX_MANIFEST_BYTES {
            return None;
        }
        let manifest_raw = std::fs::read_to_string(&manifest_path).ok()?;
        let manifest: SemanticPackManifest = serde_json::from_str(&manifest_raw).ok()?;
        validate_manifest(&manifest).ok()?;
        let expected_sha = manifest.sha256.trim();
        if !expected_sha.is_empty() {
            let actual_sha = hex::encode(Sha256::digest(&pack_bytes));
            if !actual_sha.eq_ignore_ascii_case(expected_sha) {
                return None;
            }
        }
        if manifest.bytes > 0 && u64::try_from(pack_bytes.len()).ok() != Some(manifest.bytes) {
            return None;
        }
    }
    let bundle: SemanticPackBundle = serde_json::from_slice(&pack_bytes).ok()?;
    validate_bundle(&bundle).ok()?;
    Some(InstalledPack::ConceptClusters(bundle))
}

/// Resolves an optional `NODALSTUDIO_SEMANTIC_PACK_URL` override; empty string selects the
/// built-in dual-mirror `BAAI/bge-small-zh-v1.5` neural pack downloader.
pub(crate) fn resolve_manifest_url() -> String {
    std::env::var(MANIFEST_URL_ENV)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_default()
}

fn is_loopback_host(host: Option<&str>) -> bool {
    matches!(host, Some("127.0.0.1" | "localhost" | "[::1]"))
}

pub(crate) fn validate_download_url(
    raw: &str,
    allow_loopback_http: bool,
) -> Result<(reqwest::Url, bool), &'static str> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| "Invalid semantic pack URL.")?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Semantic pack URL must not contain credentials.");
    }
    let loopback = is_loopback_host(url.host_str());
    match url.scheme() {
        "https" => Ok((url, loopback)),
        "http" if allow_loopback_http && loopback => Ok((url, true)),
        _ => Err("Semantic pack downloads require HTTPS outside explicit loopback testing."),
    }
}

fn build_http_client(allow_loopback_http: bool) -> Result<reqwest::Client, &'static str> {
    let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.stop();
        }
        let next = attempt.url();
        if !next.username().is_empty() || next.password().is_some() {
            return attempt.error("Redirect URL must not contain credentials.");
        }
        let allowed = match next.scheme() {
            "https" => true,
            "http" => allow_loopback_http && is_loopback_host(next.host_str()),
            _ => false,
        };
        if allowed {
            attempt.follow()
        } else {
            attempt.error("Semantic pack redirect violated HTTPS policy.")
        }
    });

    let mut builder = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(DOWNLOAD_TIMEOUT)
        .redirect(redirect_policy)
        .user_agent(concat!("NodalStudio/", env!("CARGO_PKG_VERSION")));

    if allow_loopback_http {
        builder = builder.no_proxy();
    } else {
        builder = builder.https_only(true);
    }

    builder
        .build()
        .map_err(|_| "Unable to build HTTP client for semantic pack download.")
}

struct StagingDirGuard {
    path: PathBuf,
    cleanup_on_drop: bool,
}

impl StagingDirGuard {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            cleanup_on_drop: true,
        }
    }

    fn disarm(&mut self) {
        self.cleanup_on_drop = false;
    }
}

impl Drop for StagingDirGuard {
    fn drop(&mut self) {
        if self.cleanup_on_drop {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }
}

async fn fetch_bounded_bytes(
    client: &reqwest::Client,
    url: reqwest::Url,
    max_bytes: u64,
) -> Result<Vec<u8>, &'static str> {
    let mut response = client
        .get(url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|_| "Unable to reach semantic pack endpoint.")?;
    if !response.status().is_success() {
        return Err("Semantic pack endpoint returned a non-success status.");
    }
    if response.content_length().is_some_and(|len| len > max_bytes) {
        return Err("Semantic pack response exceeds maximum size.");
    }
    let mut out = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Unable to read semantic pack response stream.")?
    {
        let next_len = u64::try_from(out.len().saturating_add(chunk.len()))
            .map_err(|_| "Semantic pack response size overflow.")?;
        if next_len > max_bytes {
            return Err("Semantic pack response exceeds maximum size.");
        }
        out.extend_from_slice(&chunk);
    }
    if out.is_empty() {
        return Err("Semantic pack response was empty.");
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
async fn stream_file_to_path(
    client: &reqwest::Client,
    url: reqwest::Url,
    target_path: &Path,
    expected_bytes: u64,
    max_file_bytes: u64,
    accept_header: Option<&str>,
    cumulative_downloaded: &mut u64,
    cumulative_total: Option<u64>,
    last_reported: &mut u8,
    on_progress: &mut impl FnMut(u8),
) -> Result<(u64, String), &'static str> {
    let mut request = client.get(url);
    if let Some(accept) = accept_header {
        request = request.header("Accept", accept);
    }
    let mut response = request
        .send()
        .await
        .map_err(|_| "Unable to reach semantic pack payload URL.")?;
    if !response.status().is_success() {
        return Err("Semantic pack payload returned a non-success status.");
    }
    if response
        .content_length()
        .is_some_and(|len| len > max_file_bytes)
    {
        return Err("Semantic pack payload exceeds maximum file size limit.");
    }
    let total_hint = cumulative_total
        .or_else(|| response.content_length().filter(|&len| len > 0))
        .or_else(|| (expected_bytes > 0).then_some(expected_bytes));

    let mut file = tokio::fs::File::create(target_path)
        .await
        .map_err(|_| "Unable to create semantic pack staging file.")?;
    let mut hasher = Sha256::new();
    let mut file_downloaded = 0_u64;

    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Unable to read semantic pack payload chunk.")?
    {
        let chunk_len =
            u64::try_from(chunk.len()).map_err(|_| "Semantic pack chunk size overflow.")?;
        file_downloaded = file_downloaded.saturating_add(chunk_len);
        if file_downloaded > max_file_bytes {
            return Err("Semantic pack payload exceeded maximum file size limit.");
        }
        *cumulative_downloaded = cumulative_downloaded.saturating_add(chunk_len);
        hasher.update(&chunk);
        file.write_all(&chunk)
            .await
            .map_err(|_| "Unable to write semantic pack staging file.")?;

        if let Some(total) = total_hint
            && total > 0
        {
            let pct = u8::try_from((cumulative_downloaded.saturating_mul(100) / total).min(99))
                .unwrap_or(99);
            if pct >= last_reported.saturating_add(PROGRESS_STEP_PERCENT) {
                *last_reported = pct;
                on_progress(pct);
            }
        }
    }

    file.flush()
        .await
        .map_err(|_| "Unable to flush semantic pack staging file.")?;
    file.sync_all()
        .await
        .map_err(|_| "Unable to sync semantic pack staging file.")?;

    if file_downloaded == 0 {
        return Err("Semantic pack payload was empty.");
    }
    if expected_bytes > 0 && file_downloaded != expected_bytes {
        return Err("Semantic pack payload byte length mismatch.");
    }

    Ok((file_downloaded, hex::encode(hasher.finalize())))
}

fn official_neural_file_entries() -> Vec<NeuralPackFileEntry> {
    OFFICIAL_BGE_FILES
        .iter()
        .map(|spec| NeuralPackFileEntry {
            name: spec.name.to_owned(),
            sha256: spec.sha256.to_owned(),
            bytes: spec.bytes,
            download_url: None,
        })
        .collect()
}

fn resolve_neural_file_url(
    base_url: &reqwest::Url,
    base_is_loopback: bool,
    file: &NeuralPackFileEntry,
    treat_base_as_dir: bool,
) -> Result<(reqwest::Url, bool), &'static str> {
    if let Some(raw_download) = file
        .download_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let (parsed, target_is_loopback) = validate_download_url(raw_download, base_is_loopback)?;
        if !base_is_loopback && target_is_loopback {
            return Err("Remote neural pack manifest may not point to loopback addresses.");
        }
        return Ok((parsed, target_is_loopback));
    }
    if !is_safe_relative_filename(&file.name) {
        return Err("Neural pack file entry has an unsafe filename.");
    }
    let joined = if treat_base_as_dir {
        let mut dir_base = base_url.as_str().to_owned();
        if !dir_base.ends_with('/') {
            dir_base.push('/');
        }
        reqwest::Url::parse(&dir_base)
            .and_then(|u| u.join(file.name.trim()))
            .map_err(|_| "Unable to resolve neural pack file URL.")?
    } else {
        base_url
            .join(file.name.trim())
            .map_err(|_| "Unable to resolve neural pack file URL.")?
    };
    let (parsed, target_is_loopback) = validate_download_url(joined.as_str(), base_is_loopback)?;
    if !base_is_loopback && target_is_loopback {
        return Err("Remote neural pack manifest may not point to loopback addresses.");
    }
    Ok((parsed, target_is_loopback))
}

async fn download_and_stage_neural_single_source(
    packs_dir: &Path,
    base_url: &reqwest::Url,
    base_is_loopback: bool,
    treat_base_as_dir: bool,
    manifest: &NeuralPackManifest,
    on_progress: &mut impl FnMut(u8),
) -> Result<StagingDirGuard, &'static str> {
    validate_neural_manifest(manifest, true)?;

    tokio::fs::create_dir_all(packs_dir)
        .await
        .map_err(|_| "Unable to create semantic packs cache directory.")?;
    let staging_path = packs_dir.join(format!(".tmp-{}", Uuid::new_v4()));
    tokio::fs::create_dir_all(&staging_path)
        .await
        .map_err(|_| "Unable to create semantic pack staging directory.")?;
    let guard = StagingDirGuard::new(staging_path.clone());

    let primary_client = build_http_client(base_is_loopback)?;
    let total_bytes: u64 = manifest
        .files
        .iter()
        .fold(0_u64, |acc, file| acc.saturating_add(file.bytes));
    let mut cumulative_downloaded = 0_u64;
    let mut last_reported = 0_u8;
    let mut verified_files = Vec::with_capacity(manifest.files.len());

    for file in &manifest.files {
        let (file_url, file_is_loopback) =
            resolve_neural_file_url(base_url, base_is_loopback, file, treat_base_as_dir)?;
        let client = if file_is_loopback == base_is_loopback {
            primary_client.clone()
        } else {
            build_http_client(file_is_loopback)?
        };
        let target_path = staging_path.join(file.name.trim());
        let (actual_bytes, actual_sha) = stream_file_to_path(
            &client,
            file_url,
            &target_path,
            file.bytes,
            MAX_NEURAL_FILE_BYTES,
            None,
            &mut cumulative_downloaded,
            Some(total_bytes),
            &mut last_reported,
            on_progress,
        )
        .await?;
        if !actual_sha.eq_ignore_ascii_case(file.sha256.trim()) {
            return Err("Neural semantic pack SHA-256 verification failed.");
        }
        verified_files.push(NeuralPackFileEntry {
            name: file.name.trim().to_owned(),
            sha256: actual_sha,
            bytes: actual_bytes,
            download_url: None,
        });
    }

    let staging_for_validate = staging_path.clone();
    let expected_dims = manifest.dimensions;
    let validated_cfg =
        tokio::task::spawn_blocking(move || validate_neural_pack_dir(&staging_for_validate))
            .await
            .map_err(|_| "Neural pack validation task aborted.")?
            .map_err(|_| "Downloaded neural pack failed structural validation.")?;
    if validated_cfg.hidden_size != expected_dims {
        return Err("Downloaded neural pack hidden_size does not match manifest.");
    }

    let normalized_manifest = NeuralPackManifest {
        format_version: NEURAL_FORMAT_VERSION,
        kind: SemanticPackKind::NeuralBert,
        model_id: manifest.model_id.trim().to_owned(),
        version: manifest.version.trim().to_owned(),
        dimensions: manifest.dimensions,
        files: verified_files,
    };
    let manifest_bytes = serde_json::to_vec_pretty(&normalized_manifest)
        .map_err(|_| "Unable to serialize neural pack manifest.")?;
    tokio::fs::write(staging_path.join(MANIFEST_FILENAME), manifest_bytes)
        .await
        .map_err(|_| "Unable to write neural pack manifest.")?;
    if last_reported < 100 {
        on_progress(100);
    }

    Ok(guard)
}

async fn download_neural_from_mirrors(
    packs_dir: &Path,
    mirrors: &[&str],
    manifest: &NeuralPackManifest,
    on_progress: &mut impl FnMut(u8),
) -> Result<StagingDirGuard, &'static str> {
    let mut last_err = "No neural pack mirror URLs configured.";
    for &mirror_raw in mirrors {
        let Ok((mirror_url, is_loopback)) = validate_download_url(mirror_raw, true) else {
            last_err = "Invalid neural pack mirror URL.";
            continue;
        };
        match download_and_stage_neural_single_source(
            packs_dir,
            &mirror_url,
            is_loopback,
            true,
            manifest,
            on_progress,
        )
        .await
        {
            Ok(guard) => return Ok(guard),
            Err(err) => {
                last_err = err;
            }
        }
    }
    Err(last_err)
}

fn official_neural_manifest() -> NeuralPackManifest {
    NeuralPackManifest {
        format_version: NEURAL_FORMAT_VERSION,
        kind: SemanticPackKind::NeuralBert,
        model_id: NEURAL_MODEL_ID.to_owned(),
        version: NEURAL_MODEL_VERSION.to_owned(),
        dimensions: NEURAL_MODEL_DIMENSIONS,
        files: official_neural_file_entries(),
    }
}

fn is_neural_manifest_json(bytes: &[u8]) -> bool {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return false;
    };
    value
        .get("kind")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|kind| kind == "neuralBert")
        || value
            .get("formatVersion")
            .and_then(serde_json::Value::as_u64)
            == Some(u64::from(NEURAL_FORMAT_VERSION))
}

fn resolve_payload_url(
    manifest_url: &reqwest::Url,
    manifest_is_loopback: bool,
    manifest: &SemanticPackManifest,
) -> Result<Option<(reqwest::Url, bool)>, &'static str> {
    if let Some(raw_download) = manifest
        .download_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let (parsed, target_is_loopback) =
            validate_download_url(raw_download, manifest_is_loopback)?;
        if !manifest_is_loopback && target_is_loopback {
            return Err("Remote semantic pack manifest may not point to loopback addresses.");
        }
        return Ok(Some((parsed, target_is_loopback)));
    }
    if let Some(clusters_file) = manifest
        .clusters_file
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if !is_safe_relative_filename(clusters_file) {
            return Err("Invalid clustersFile in semantic pack manifest.");
        }
        let joined = manifest_url
            .join(clusters_file)
            .map_err(|_| "Unable to resolve clustersFile URL.")?;
        let (parsed, target_is_loopback) =
            validate_download_url(joined.as_str(), manifest_is_loopback)?;
        if !manifest_is_loopback && target_is_loopback {
            return Err("Remote semantic pack manifest may not point to loopback addresses.");
        }
        return Ok(Some((parsed, target_is_loopback)));
    }
    Ok(None)
}

fn atomic_swap_dir(
    staging_dir: &Path,
    active_dir: &Path,
    packs_dir: &Path,
) -> Result<(), &'static str> {
    let backup_dir = packs_dir.join(format!(".old-{}", Uuid::new_v4()));
    let had_existing = active_dir.exists();
    if had_existing {
        std::fs::rename(active_dir, &backup_dir)
            .map_err(|_| "Unable to rotate existing semantic pack directory.")?;
    }
    if std::fs::rename(staging_dir, active_dir).is_err() {
        if had_existing {
            let _ = std::fs::rename(&backup_dir, active_dir);
        }
        return Err("Unable to activate staged semantic pack directory.");
    }
    if had_existing {
        let _ = std::fs::remove_dir_all(&backup_dir);
    }
    Ok(())
}

async fn download_and_stage_concept_pack(
    packs_dir: &Path,
    manifest_url: &reqwest::Url,
    manifest_is_loopback: bool,
    client: reqwest::Client,
    manifest_bytes: Vec<u8>,
    on_progress: &mut impl FnMut(u8),
) -> Result<StagingDirGuard, &'static str> {
    let mut manifest: SemanticPackManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|_| "Invalid semantic pack manifest JSON.")?;
    validate_manifest(&manifest)?;

    tokio::fs::create_dir_all(packs_dir)
        .await
        .map_err(|_| "Unable to create semantic packs cache directory.")?;
    let staging_path = packs_dir.join(format!(".tmp-{}", Uuid::new_v4()));
    tokio::fs::create_dir_all(&staging_path)
        .await
        .map_err(|_| "Unable to create semantic pack staging directory.")?;
    let guard = StagingDirGuard::new(staging_path.clone());
    let staged_pack_path = staging_path.join(PACK_FILENAME);
    let staged_manifest_path = staging_path.join(MANIFEST_FILENAME);

    let (actual_bytes, actual_sha256) = if let Some((payload_url, payload_is_loopback)) =
        resolve_payload_url(manifest_url, manifest_is_loopback, &manifest)?
    {
        let payload_client = if payload_is_loopback == manifest_is_loopback {
            client
        } else {
            build_http_client(payload_is_loopback)?
        };
        let mut cumulative_downloaded = 0_u64;
        let mut last_reported = 0_u8;
        stream_file_to_path(
            &payload_client,
            payload_url,
            &staged_pack_path,
            manifest.bytes,
            MAX_PACK_BYTES,
            Some("application/json"),
            &mut cumulative_downloaded,
            (manifest.bytes > 0).then_some(manifest.bytes),
            &mut last_reported,
            on_progress,
        )
        .await?
    } else {
        // Inline bundle format: the manifest URL itself serves a SemanticPackBundle JSON.
        if !manifest.sha256.trim().is_empty() {
            return Err(
                "Manifest with sha256 must specify downloadUrl or clustersFile for payload.",
            );
        }
        tokio::fs::write(&staged_pack_path, &manifest_bytes)
            .await
            .map_err(|_| "Unable to write inline semantic pack payload.")?;
        let len = u64::try_from(manifest_bytes.len())
            .map_err(|_| "Semantic pack payload length overflow.")?;
        let digest = hex::encode(Sha256::digest(&manifest_bytes));
        on_progress(95);
        (len, digest)
    };

    let expected_sha = manifest.sha256.trim();
    if !expected_sha.is_empty() && !actual_sha256.eq_ignore_ascii_case(expected_sha) {
        return Err("Semantic pack SHA-256 verification failed.");
    }

    let raw_pack = tokio::fs::read(&staged_pack_path)
        .await
        .map_err(|_| "Unable to read staged semantic pack payload.")?;
    let bundle: SemanticPackBundle =
        serde_json::from_slice(&raw_pack).map_err(|_| "Invalid semantic pack bundle JSON.")?;
    validate_bundle(&bundle)?;

    if bundle.model_id.trim() != manifest.model_id.trim()
        || bundle.version.trim() != manifest.version.trim()
    {
        return Err("Semantic pack bundle metadata does not match manifest.");
    }

    manifest.bytes = actual_bytes;
    manifest.sha256 = actual_sha256;
    let normalized_manifest = serde_json::to_vec_pretty(&manifest)
        .map_err(|_| "Unable to serialize normalized semantic pack manifest.")?;
    tokio::fs::write(&staged_manifest_path, normalized_manifest)
        .await
        .map_err(|_| "Unable to write semantic pack manifest.")?;

    Ok(guard)
}

async fn download_and_stage(
    packs_dir: &Path,
    manifest_url_raw: &str,
    mut on_progress: impl FnMut(u8),
) -> Result<StagingDirGuard, &'static str> {
    let trimmed = manifest_url_raw.trim();
    if trimmed.is_empty() {
        let official = official_neural_manifest();
        return download_neural_from_mirrors(
            packs_dir,
            OFFICIAL_NEURAL_MIRRORS,
            &official,
            &mut on_progress,
        )
        .await;
    }

    let (parsed_url, is_loopback) = validate_download_url(trimmed, true)?;
    if parsed_url.path().to_ascii_lowercase().ends_with(".json") {
        let client = build_http_client(is_loopback)?;
        let manifest_bytes =
            fetch_bounded_bytes(&client, parsed_url.clone(), MAX_MANIFEST_BYTES).await?;
        if is_neural_manifest_json(&manifest_bytes) {
            let neural_manifest: NeuralPackManifest = serde_json::from_slice(&manifest_bytes)
                .map_err(|_| "Invalid neural semantic pack manifest JSON.")?;
            return download_and_stage_neural_single_source(
                packs_dir,
                &parsed_url,
                is_loopback,
                false,
                &neural_manifest,
                &mut on_progress,
            )
            .await;
        }
        return download_and_stage_concept_pack(
            packs_dir,
            &parsed_url,
            is_loopback,
            client,
            manifest_bytes,
            &mut on_progress,
        )
        .await;
    }

    // Base directory override: download the 3 official BGE files from `{base}/{file}`
    // and strictly verify against the pinned official SHA-256 hashes.
    let official = official_neural_manifest();
    download_and_stage_neural_single_source(
        packs_dir,
        &parsed_url,
        is_loopback,
        true,
        &official,
        &mut on_progress,
    )
    .await
}

fn is_offline_now(
    offline_mode: bool,
    offline_rx: Option<&tokio::sync::watch::Receiver<bool>>,
) -> bool {
    offline_mode || offline_rx.is_some_and(|rx| *rx.borrow())
}

async fn wait_until_offline(rx: &mut tokio::sync::watch::Receiver<bool>) {
    if rx.wait_for(|offline| *offline).await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// Core single-flight download + verify + atomic install + hot-reload pipeline.
/// Never panics and never surfaces user-facing errors; falls back silently on any failure.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) async fn run_download_once(
    semantic_index: &LocalSemanticIndex,
    manifest_url: &str,
    enabled: bool,
    offline_mode: bool,
    force_redownload: bool,
    on_status_change: impl Fn(SemanticIndexStatus) + Send + Sync,
) -> DownloadOutcome {
    run_download_once_with_offline(
        semantic_index,
        manifest_url,
        enabled,
        offline_mode,
        force_redownload,
        None,
        on_status_change,
    )
    .await
}

/// Core single-flight download pipeline that also observes live offline-mode toggles via
/// `offline_rx`, cancelling in-flight requests and preventing activation immediately when offline.
pub(crate) async fn run_download_once_with_offline(
    semantic_index: &LocalSemanticIndex,
    manifest_url: &str,
    enabled: bool,
    offline_mode: bool,
    force_redownload: bool,
    offline_rx: Option<tokio::sync::watch::Receiver<bool>>,
    on_status_change: impl Fn(SemanticIndexStatus) + Send + Sync,
) -> DownloadOutcome {
    if !enabled || is_offline_now(offline_mode, offline_rx.as_ref()) {
        return DownloadOutcome::SkippedDisabledOrOffline;
    }
    let Some(_flight) = semantic_index.try_acquire_download_flight() else {
        return DownloadOutcome::SkippedInFlight;
    };
    run_download_holding_flight(
        semantic_index,
        manifest_url,
        enabled,
        offline_mode,
        force_redownload,
        offline_rx,
        on_status_change,
    )
    .await
}

#[allow(clippy::too_many_lines)]
async fn run_download_holding_flight(
    semantic_index: &LocalSemanticIndex,
    manifest_url: &str,
    enabled: bool,
    offline_mode: bool,
    force_redownload: bool,
    mut offline_rx: Option<tokio::sync::watch::Receiver<bool>>,
    on_status_change: impl Fn(SemanticIndexStatus) + Send + Sync,
) -> DownloadOutcome {
    if !enabled
        || is_offline_now(offline_mode, offline_rx.as_ref())
        || semantic_index.generation().is_none()
    {
        restore_non_downloading_state(semantic_index, false);
        if force_redownload {
            on_status_change(semantic_index.status().await);
        }
        return DownloadOutcome::SkippedDisabledOrOffline;
    }
    if !force_redownload {
        if semantic_index.is_uninstalled_marked() {
            restore_non_downloading_state(semantic_index, false);
            return DownloadOutcome::SkippedUninstalled;
        }
        if semantic_index.has_downloaded_pack() {
            restore_non_downloading_state(semantic_index, false);
            return DownloadOutcome::SkippedAlreadyInstalled;
        }
    }

    let start_epoch = semantic_index.pack_epoch();
    let mut pack_epoch_rx = semantic_index.subscribe_pack_epoch();
    semantic_index.set_download_state(PackDownloadState::Downloading { progress: 0 });
    let mut progress_status = semantic_index.status().await;
    on_status_change(progress_status.clone());

    let packs_dir = semantic_index.packs_dir().to_path_buf();
    let cancelled_during_download =
        || semantic_index.pack_epoch() != start_epoch || semantic_index.generation().is_none();
    let wait_pack_cancel = async {
        while *pack_epoch_rx.borrow() == start_epoch {
            if pack_epoch_rx.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
        }
    };
    let download_fut = download_and_stage(&packs_dir, manifest_url, |progress| {
        if cancelled_during_download() {
            return;
        }
        semantic_index.set_download_state(PackDownloadState::Downloading { progress });
        progress_status.download_progress = Some(progress);
        on_status_change(progress_status.clone());
    });
    let staged = if let Some(rx) = offline_rx.as_mut() {
        tokio::select! {
            biased;
            () = wait_until_offline(rx) => {
                restore_non_downloading_state(semantic_index, false);
                on_status_change(semantic_index.status().await);
                return DownloadOutcome::SkippedDisabledOrOffline;
            }
            () = wait_pack_cancel => {
                restore_non_downloading_state(semantic_index, false);
                on_status_change(semantic_index.status().await);
                return DownloadOutcome::SkippedUninstalled;
            }
            result = download_fut => result,
        }
    } else {
        tokio::select! {
            biased;
            () = wait_pack_cancel => {
                restore_non_downloading_state(semantic_index, false);
                on_status_change(semantic_index.status().await);
                return DownloadOutcome::SkippedUninstalled;
            }
            result = download_fut => result,
        }
    };

    if is_offline_now(offline_mode, offline_rx.as_ref()) {
        restore_non_downloading_state(semantic_index, false);
        on_status_change(semantic_index.status().await);
        return DownloadOutcome::SkippedDisabledOrOffline;
    }

    if cancelled_during_download() || (!force_redownload && semantic_index.is_uninstalled_marked())
    {
        restore_non_downloading_state(semantic_index, false);
        on_status_change(semantic_index.status().await);
        return DownloadOutcome::SkippedUninstalled;
    }

    let Ok(mut guard) = staged else {
        restore_non_downloading_state(semantic_index, true);
        on_status_change(semantic_index.status().await);
        return DownloadOutcome::Fallback;
    };

    #[allow(clippy::items_after_statements)]
    enum SwapOutcome {
        Swapped,
        CancelledOffline,
        CancelledUninstalled,
        Failed,
    }

    let active_dir = active_pack_dir(&packs_dir);
    let swap_outcome = {
        let _mutation = semantic_index.lock().await;
        if is_offline_now(offline_mode, offline_rx.as_ref()) {
            SwapOutcome::CancelledOffline
        } else if semantic_index.pack_epoch() != start_epoch
            || semantic_index.generation().is_none()
            || (!force_redownload && semantic_index.is_uninstalled_marked())
        {
            SwapOutcome::CancelledUninstalled
        } else if atomic_swap_dir(&guard.path, &active_dir, &packs_dir).is_ok() {
            guard.disarm();
            remove_uninstalled_marker(&packs_dir);
            SwapOutcome::Swapped
        } else {
            SwapOutcome::Failed
        }
    };

    match swap_outcome {
        SwapOutcome::Swapped => {}
        SwapOutcome::CancelledOffline => {
            restore_non_downloading_state(semantic_index, false);
            on_status_change(semantic_index.status().await);
            return DownloadOutcome::SkippedDisabledOrOffline;
        }
        SwapOutcome::CancelledUninstalled => {
            restore_non_downloading_state(semantic_index, false);
            on_status_change(semantic_index.status().await);
            return DownloadOutcome::SkippedUninstalled;
        }
        SwapOutcome::Failed => {
            restore_non_downloading_state(semantic_index, true);
            on_status_change(semantic_index.status().await);
            return DownloadOutcome::Fallback;
        }
    }

    if !semantic_index.reload_pack().await {
        if cancelled_during_download() {
            restore_non_downloading_state(semantic_index, false);
            on_status_change(semantic_index.status().await);
            return DownloadOutcome::SkippedUninstalled;
        }
        restore_non_downloading_state(semantic_index, true);
        on_status_change(semantic_index.status().await);
        return DownloadOutcome::Fallback;
    }

    semantic_index.set_download_state(PackDownloadState::Idle);
    on_status_change(semantic_index.status().await);
    DownloadOutcome::Installed
}

fn restore_non_downloading_state(semantic_index: &LocalSemanticIndex, failed: bool) {
    if semantic_index.has_downloaded_pack() || !failed {
        semantic_index.set_download_state(PackDownloadState::Idle);
    } else {
        semantic_index.set_download_state(PackDownloadState::Fallback);
    }
}

async fn read_effective_privacy(app: &tauri::AppHandle) -> (bool, bool) {
    let Some(state) = app.try_state::<AppState>() else {
        return (false, true);
    };
    match crate::effective_settings(&state.store, None).await {
        Ok(effective) => (
            effective.app.privacy.local_semantic_search,
            effective.app.privacy.offline_mode,
        ),
        Err(_) => (false, true),
    }
}

/// Schedules a silent background semantic pack check 3 seconds after application startup.
pub(crate) fn start_background_download(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(STARTUP_DELAY).await;
        let Some(semantic_index) = app.try_state::<LocalSemanticIndex>() else {
            return;
        };
        let (enabled, offline_mode) = read_effective_privacy(&app).await;
        if !enabled || offline_mode {
            return;
        }
        let offline_rx = app
            .try_state::<AppState>()
            .map(|state| state.subscribe_offline());
        let manifest_url = resolve_manifest_url();
        let emit_app = app.clone();
        let _ = run_download_once_with_offline(
            &semantic_index,
            &manifest_url,
            enabled,
            offline_mode,
            false,
            offline_rx,
            move |status| {
                let _ = emit_app.emit(STATUS_CHANGED_EVENT, status);
            },
        )
        .await;
    });
}

/// Triggers an immediate silent background semantic pack check (used when enabling settings).
pub(crate) fn trigger_background_download(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let Some(semantic_index) = app.try_state::<LocalSemanticIndex>() else {
            return;
        };
        let (enabled, offline_mode) = read_effective_privacy(&app).await;
        if !enabled || offline_mode {
            return;
        }
        let offline_rx = app
            .try_state::<AppState>()
            .map(|state| state.subscribe_offline());
        let manifest_url = resolve_manifest_url();
        let emit_app = app.clone();
        let _ = run_download_once_with_offline(
            &semantic_index,
            &manifest_url,
            enabled,
            offline_mode,
            false,
            offline_rx,
            move |status| {
                let _ = emit_app.emit(STATUS_CHANGED_EVENT, status);
            },
        )
        .await;
    });
}

/// Immediately claims the single-flight slot (if available) and spawns a forced pack re-download.
pub(crate) fn trigger_forced_redownload(app: tauri::AppHandle) {
    let Some(semantic_index) = app.try_state::<LocalSemanticIndex>() else {
        return;
    };
    let Some(flight_guard) = semantic_index.try_acquire_download_flight() else {
        return;
    };
    semantic_index.set_download_state(PackDownloadState::Downloading { progress: 0 });
    tauri::async_runtime::spawn(async move {
        let _flight = flight_guard;
        let Some(semantic_index) = app.try_state::<LocalSemanticIndex>() else {
            return;
        };
        let (enabled, offline_mode) = read_effective_privacy(&app).await;
        let offline_rx = app
            .try_state::<AppState>()
            .map(|state| state.subscribe_offline());
        let manifest_url = resolve_manifest_url();
        let emit_app = app.clone();
        let _ = run_download_holding_flight(
            &semantic_index,
            &manifest_url,
            enabled,
            offline_mode,
            true,
            offline_rx,
            move |status| {
                let _ = emit_app.emit(STATUS_CHANGED_EVENT, status);
            },
        )
        .await;
    });
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    use axum::{Router, extract::State, http::StatusCode, response::IntoResponse, routing::get};
    use schema_model::{
        ColumnDefinition, ConnectionSecurity, DataSourceProfile, DatabaseInfo, DatabaseSnapshot,
        DatabaseType, SchemaDefinition, SslMode, TableDefinition,
    };
    use snapshot_store::LocalSnapshotStore;
    use tokio::net::TcpListener;

    use super::*;
    use crate::local_semantic_index::{BUILTIN_MODEL_ID, SemanticSearchInput, SemanticSyncInput};

    #[derive(Clone)]
    struct MockServerState {
        manifest_status: StatusCode,
        manifest_body: String,
        pack_status: StatusCode,
        pack_body: String,
        pack_delay: Duration,
        manifest_hits: Arc<AtomicUsize>,
        pack_hits: Arc<AtomicUsize>,
    }

    async fn serve_manifest(State(state): State<MockServerState>) -> impl IntoResponse {
        state.manifest_hits.fetch_add(1, Ordering::SeqCst);
        (
            state.manifest_status,
            [("content-type", "application/json")],
            state.manifest_body.clone(),
        )
    }

    async fn serve_pack(State(state): State<MockServerState>) -> impl IntoResponse {
        state.pack_hits.fetch_add(1, Ordering::SeqCst);
        if !state.pack_delay.is_zero() {
            tokio::time::sleep(state.pack_delay).await;
        }
        (
            state.pack_status,
            [("content-type", "application/json")],
            state.pack_body.clone(),
        )
    }

    async fn start_mock_server(state: MockServerState) -> (String, tokio::task::JoinHandle<()>) {
        let app = Router::new()
            .route("/manifest.json", get(serve_manifest))
            .route("/pack.json", get(serve_pack))
            .route("/clusters-v2.json", get(serve_pack))
            .with_state(state);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (format!("http://{addr}"), handle)
    }

    fn sample_bundle(model_id: &str) -> SemanticPackBundle {
        SemanticPackBundle {
            format_version: FORMAT_VERSION,
            model_id: model_id.to_owned(),
            version: "2.0.0".to_owned(),
            clusters: vec![PackConceptCluster {
                id: "genomics_lab".to_owned(),
                zh: vec!["基因测序".to_owned(), "生物样本库".to_owned()],
                en: vec!["genomics".to_owned(), "biobank".to_owned()],
            }],
        }
    }

    fn make_profile(database: &str) -> DataSourceProfile {
        let now = chrono::Utc::now();
        DataSourceProfile {
            id: Uuid::new_v4(),
            display_name: format!("test-{database}"),
            host: "127.0.0.1".into(),
            port: 5432,
            database: database.into(),
            username: "reader".into(),
            database_type: DatabaseType::PostgreSql,
            ssl_mode: SslMode::Disable,
            security: ConnectionSecurity::default(),
            sqlite: None,
            connection_sync: None,
            server_source_id: None,
            environment: None,
            read_only_lock: false,
            created_at: now,
            updated_at: now,
        }
    }

    fn make_table(name: &str, columns: &[&str]) -> TableDefinition {
        let mut table = TableDefinition::empty("public", name);
        table.columns = columns
            .iter()
            .enumerate()
            .map(|(idx, col)| ColumnDefinition {
                name: (*col).to_owned(),
                ordinal_position: i32::try_from(idx + 1).unwrap(),
                formatted_type: "text".into(),
                type_schema: "pg_catalog".into(),
                type_name: "text".into(),
                nullable: true,
                default_value: None,
                identity: None,
                generated: false,
                comment: None,
            })
            .collect();
        table
    }

    fn make_snapshot(source_id: Uuid, tables: Vec<TableDefinition>) -> DatabaseSnapshot {
        let mut snapshot = DatabaseSnapshot::new(
            source_id,
            DatabaseInfo {
                name: "biolab".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![SchemaDefinition {
                name: "public".into(),
                tables,
                views: Vec::new(),
                enums: Vec::new(),
                programs: Vec::new(),
                dependencies: Vec::new(),
                sequences: Vec::new(),
                custom_types: Vec::new(),
                extensions: Vec::new(),
            }],
        );
        snapshot.canonicalize().unwrap();
        snapshot
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn downloads_verifies_sha256_installs_atomically_and_hot_reloads_new_concepts() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let profile = make_profile("biolab");
        store.save_data_source(&profile).await.unwrap();
        let snapshot = make_snapshot(
            profile.id,
            vec![
                make_table(
                    "biobank_sequencing_run",
                    &["id", "genomics_batch", "status"],
                ),
                make_table("payout_record", &["id", "merchant_id", "amount_cents"]),
            ],
        );
        store.save_captured_snapshot(&snapshot).await.unwrap();

        let bundle = sample_bundle("nodalstudio-bilingual-v2");
        let pack_json = serde_json::to_string(&bundle).unwrap();
        let pack_sha = hex::encode(Sha256::digest(pack_json.as_bytes()));
        let pack_len = u64::try_from(pack_json.len()).unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");
        let manifest = SemanticPackManifest {
            format_version: FORMAT_VERSION,
            model_id: "nodalstudio-bilingual-v2".to_owned(),
            version: "2.0.0".to_owned(),
            sha256: pack_sha,
            bytes: pack_len,
            download_url: Some(format!("{base_url}/pack.json")),
            clusters_file: None,
        };
        let state = MockServerState {
            manifest_status: StatusCode::OK,
            manifest_body: serde_json::to_string(&manifest).unwrap(),
            pack_status: StatusCode::OK,
            pack_body: pack_json,
            pack_delay: Duration::ZERO,
            manifest_hits: Arc::new(AtomicUsize::new(0)),
            pack_hits: Arc::new(AtomicUsize::new(0)),
        };
        let app = Router::new()
            .route("/manifest.json", get(serve_manifest))
            .route("/pack.json", get(serve_pack))
            .with_state(state.clone());
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let index = LocalSemanticIndex::new(dir.path(), true);
        let before_status = index.status().await;
        assert_eq!(before_status.model_id, BUILTIN_MODEL_ID);
        assert_eq!(before_status.pack_source, SemanticPackSource::Builtin);
        assert_eq!(before_status.pack_state, SemanticPackState::BuiltinFallback);

        // Before downloading the pack, built-in clusters do not know "基因测序" -> biobank_sequencing_run.
        index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                },
            )
            .await
            .unwrap();
        let before_hits = index
            .search_for_recall(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                    query: "基因测序".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert!(
            before_hits.is_empty(),
            "unexpected hit before pack install: {before_hits:?}"
        );

        let observed_states = Arc::new(Mutex::new(Vec::new()));
        let observed_clone = Arc::clone(&observed_states);
        let outcome = run_download_once(
            &index,
            &format!("{base_url}/manifest.json"),
            true,
            false,
            false,
            move |status| {
                observed_clone.lock().unwrap().push(status);
            },
        )
        .await;
        assert_eq!(outcome, DownloadOutcome::Installed);

        let after_status = index.status().await;
        assert_eq!(after_status.pack_state, SemanticPackState::Ready);
        assert_eq!(after_status.pack_source, SemanticPackSource::Downloaded);
        assert_eq!(after_status.model_id, "nodalstudio-bilingual-v2");
        assert_eq!(after_status.download_progress, None);
        assert!(after_status.storage_bytes >= pack_len);

        let events = observed_states.lock().unwrap().clone();
        assert!(
            events
                .iter()
                .any(|s| s.pack_state == SemanticPackState::Downloading)
        );
        assert_eq!(events.last().unwrap().pack_state, SemanticPackState::Ready);

        // No staging leftovers remain in semantic-packs/.
        let packs_dir = dir.path().join(PACKS_DIR_NAME);
        assert!(active_pack_dir(&packs_dir).join(PACK_FILENAME).is_file());
        assert!(
            active_pack_dir(&packs_dir)
                .join(MANIFEST_FILENAME)
                .is_file()
        );
        for entry in std::fs::read_dir(&packs_dir).unwrap().flatten() {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            assert!(!s.starts_with(".tmp-"), "leftover staging dir: {s}");
            assert!(!s.starts_with(".old-"), "leftover backup dir: {s}");
        }

        // Next sync re-indexes under the new modelId and recalls the newly downloaded concept!
        let sync = index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                },
            )
            .await
            .unwrap();
        assert_eq!(sync.indexed_tables, 2);

        let after_hits = index
            .search_for_recall(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                    query: "基因测序".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert!(!after_hits.is_empty());
        assert_eq!(
            after_hits[0].table_key,
            r#"["public","biobank_sequencing_run"]"#
        );

        // Built-in clusters remain merged and functional too.
        let builtin_hits = index
            .search_for_recall(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                    query: "提现".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert_eq!(builtin_hits[0].table_key, r#"["public","payout_record"]"#);

        // Restarting LocalSemanticIndex loads the installed pack directly from disk.
        let restarted = LocalSemanticIndex::new(dir.path(), true);
        let restarted_status = restarted.status().await;
        assert_eq!(restarted_status.pack_state, SemanticPackState::Ready);
        assert_eq!(restarted_status.pack_source, SemanticPackSource::Downloaded);
        assert_eq!(restarted_status.model_id, "nodalstudio-bilingual-v2");

        server.abort();
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn silent_fallback_on_404_corrupt_json_sha256_mismatch_and_non_https_remote() {
        // Case 1: 404 Not Found -> silent builtinFallback.
        let dir = tempfile::tempdir().unwrap();
        let (base_url, server_404) = start_mock_server(MockServerState {
            manifest_status: StatusCode::NOT_FOUND,
            manifest_body: String::new(),
            pack_status: StatusCode::NOT_FOUND,
            pack_body: String::new(),
            pack_delay: Duration::ZERO,
            manifest_hits: Arc::new(AtomicUsize::new(0)),
            pack_hits: Arc::new(AtomicUsize::new(0)),
        })
        .await;
        let index = LocalSemanticIndex::new(dir.path(), true);
        let outcome = run_download_once(
            &index,
            &format!("{base_url}/manifest.json"),
            true,
            false,
            false,
            |_| {},
        )
        .await;
        assert_eq!(outcome, DownloadOutcome::Fallback);
        let status = index.status().await;
        assert_eq!(status.pack_state, SemanticPackState::BuiltinFallback);
        assert_eq!(status.pack_source, SemanticPackSource::Builtin);
        assert_eq!(status.model_id, BUILTIN_MODEL_ID);
        assert!(!active_pack_dir(&dir.path().join(PACKS_DIR_NAME)).exists());
        server_404.abort();

        // Case 2: SHA-256 mismatch -> rejected, no active/ or .tmp-* files left.
        let dir_sha = tempfile::tempdir().unwrap();
        let bundle = sample_bundle("bad-sha-pack");
        let pack_json = serde_json::to_string(&bundle).unwrap();
        let manifest_bad_sha = SemanticPackManifest {
            format_version: FORMAT_VERSION,
            model_id: "bad-sha-pack".to_owned(),
            version: "1.0.0".to_owned(),
            sha256: "0".repeat(64),
            bytes: u64::try_from(pack_json.len()).unwrap(),
            download_url: None,
            clusters_file: Some("clusters-v2.json".to_owned()),
        };
        let (base_sha, server_sha) = start_mock_server(MockServerState {
            manifest_status: StatusCode::OK,
            manifest_body: serde_json::to_string(&manifest_bad_sha).unwrap(),
            pack_status: StatusCode::OK,
            pack_body: pack_json,
            pack_delay: Duration::ZERO,
            manifest_hits: Arc::new(AtomicUsize::new(0)),
            pack_hits: Arc::new(AtomicUsize::new(0)),
        })
        .await;
        let idx_sha = LocalSemanticIndex::new(dir_sha.path(), true);
        let outcome = run_download_once(
            &idx_sha,
            &format!("{base_sha}/manifest.json"),
            true,
            false,
            false,
            |_| {},
        )
        .await;
        assert_eq!(outcome, DownloadOutcome::Fallback);
        assert_eq!(
            idx_sha.status().await.pack_state,
            SemanticPackState::BuiltinFallback
        );
        assert!(!active_pack_dir(&dir_sha.path().join(PACKS_DIR_NAME)).exists());
        server_sha.abort();

        // Case 3: Empty clusters / corrupt JSON -> rejected cleanly.
        let dir_empty = tempfile::tempdir().unwrap();
        let empty_bundle = SemanticPackBundle {
            format_version: FORMAT_VERSION,
            model_id: "empty-pack".to_owned(),
            version: "1.0.0".to_owned(),
            clusters: Vec::new(),
        };
        let empty_json = serde_json::to_string(&empty_bundle).unwrap();
        let empty_sha = hex::encode(Sha256::digest(empty_json.as_bytes()));
        let manifest_empty = SemanticPackManifest {
            format_version: FORMAT_VERSION,
            model_id: "empty-pack".to_owned(),
            version: "1.0.0".to_owned(),
            sha256: empty_sha,
            bytes: u64::try_from(empty_json.len()).unwrap(),
            download_url: None,
            clusters_file: Some("clusters-v2.json".to_owned()),
        };
        let (base_empty, server_empty) = start_mock_server(MockServerState {
            manifest_status: StatusCode::OK,
            manifest_body: serde_json::to_string(&manifest_empty).unwrap(),
            pack_status: StatusCode::OK,
            pack_body: empty_json,
            pack_delay: Duration::ZERO,
            manifest_hits: Arc::new(AtomicUsize::new(0)),
            pack_hits: Arc::new(AtomicUsize::new(0)),
        })
        .await;
        let idx_empty = LocalSemanticIndex::new(dir_empty.path(), true);
        assert_eq!(
            run_download_once(
                &idx_empty,
                &format!("{base_empty}/manifest.json"),
                true,
                false,
                false,
                |_| {},
            )
            .await,
            DownloadOutcome::Fallback
        );
        assert!(!active_pack_dir(&dir_empty.path().join(PACKS_DIR_NAME)).exists());
        server_empty.abort();

        // Case 4: Non-HTTPS remote URL rejected before network I/O.
        assert!(validate_download_url("http://example.com/pack.json", true).is_err());
        assert!(validate_download_url("https://user:pass@example.com/pack.json", true).is_err());
        assert!(validate_download_url("https://github.com/akz142857/NodalStudio/releases/latest/download/nodalstudio-semantic-pack.json", false).is_ok());
    }

    #[tokio::test]
    async fn offline_mode_and_disabled_setting_never_send_network_requests() {
        let dir = tempfile::tempdir().unwrap();
        let manifest_hits = Arc::new(AtomicUsize::new(0));
        let pack_hits = Arc::new(AtomicUsize::new(0));
        let (base_url, server) = start_mock_server(MockServerState {
            manifest_status: StatusCode::OK,
            manifest_body: "{}".to_owned(),
            pack_status: StatusCode::OK,
            pack_body: "{}".to_owned(),
            pack_delay: Duration::ZERO,
            manifest_hits: Arc::clone(&manifest_hits),
            pack_hits: Arc::clone(&pack_hits),
        })
        .await;

        let index = LocalSemanticIndex::new(dir.path(), true);
        assert_eq!(
            run_download_once(
                &index,
                &format!("{base_url}/manifest.json"),
                true,
                true,
                false,
                |_| {},
            )
            .await,
            DownloadOutcome::SkippedDisabledOrOffline
        );
        assert_eq!(
            run_download_once(
                &index,
                &format!("{base_url}/manifest.json"),
                true,
                true,
                true,
                |_| {},
            )
            .await,
            DownloadOutcome::SkippedDisabledOrOffline
        );
        assert_eq!(
            run_download_once(
                &index,
                &format!("{base_url}/manifest.json"),
                false,
                false,
                false,
                |_| {},
            )
            .await,
            DownloadOutcome::SkippedDisabledOrOffline
        );
        assert_eq!(manifest_hits.load(Ordering::SeqCst), 0);
        assert_eq!(pack_hits.load(Ordering::SeqCst), 0);
        server.abort();
    }

    #[tokio::test]
    async fn uninstall_blocks_auto_redownload_and_manual_redownload_restores_pack() {
        let dir = tempfile::tempdir().unwrap();
        let bundle = sample_bundle("nodalstudio-bilingual-v3");
        let pack_json = serde_json::to_string(&bundle).unwrap();
        let pack_sha = hex::encode(Sha256::digest(pack_json.as_bytes()));
        let manifest = SemanticPackManifest {
            format_version: FORMAT_VERSION,
            model_id: "nodalstudio-bilingual-v3".to_owned(),
            version: "2.0.0".to_owned(),
            sha256: pack_sha,
            bytes: u64::try_from(pack_json.len()).unwrap(),
            download_url: None,
            clusters_file: Some("clusters-v2.json".to_owned()),
        };
        let manifest_hits = Arc::new(AtomicUsize::new(0));
        let pack_hits = Arc::new(AtomicUsize::new(0));
        let (base_url, server) = start_mock_server(MockServerState {
            manifest_status: StatusCode::OK,
            manifest_body: serde_json::to_string(&manifest).unwrap(),
            pack_status: StatusCode::OK,
            pack_body: pack_json,
            pack_delay: Duration::ZERO,
            manifest_hits: Arc::clone(&manifest_hits),
            pack_hits: Arc::clone(&pack_hits),
        })
        .await;

        let index = LocalSemanticIndex::new(dir.path(), true);
        assert_eq!(
            run_download_once(
                &index,
                &format!("{base_url}/manifest.json"),
                true,
                false,
                false,
                |_| {},
            )
            .await,
            DownloadOutcome::Installed
        );
        assert_eq!(manifest_hits.load(Ordering::SeqCst), 1);
        assert_eq!(index.status().await.pack_state, SemanticPackState::Ready);

        // Automatic background check skips when already installed.
        assert_eq!(
            run_download_once(
                &index,
                &format!("{base_url}/manifest.json"),
                true,
                false,
                false,
                |_| {},
            )
            .await,
            DownloadOutcome::SkippedAlreadyInstalled
        );
        assert_eq!(manifest_hits.load(Ordering::SeqCst), 1);

        // Uninstall deletes pack + vectors and writes .uninstalled marker.
        let uninstalled = index.uninstall_pack().await.unwrap();
        assert_eq!(uninstalled.pack_state, SemanticPackState::NotInstalled);
        assert_eq!(uninstalled.pack_source, SemanticPackSource::Builtin);
        assert_eq!(uninstalled.model_id, BUILTIN_MODEL_ID);
        assert_eq!(uninstalled.indexed_tables, 0);
        assert_eq!(uninstalled.storage_bytes, 0);
        assert!(index.is_uninstalled_marked());

        // Subsequent automatic check must respect uninstall marker and make ZERO requests.
        assert_eq!(
            run_download_once(
                &index,
                &format!("{base_url}/manifest.json"),
                true,
                false,
                false,
                |_| {},
            )
            .await,
            DownloadOutcome::SkippedUninstalled
        );
        assert_eq!(manifest_hits.load(Ordering::SeqCst), 1);

        // Manual redownload clears marker and restores the pack.
        index.clear_uninstalled_marker().await;
        assert!(!index.is_uninstalled_marked());
        assert_eq!(
            run_download_once(
                &index,
                &format!("{base_url}/manifest.json"),
                true,
                false,
                true,
                |_| {},
            )
            .await,
            DownloadOutcome::Installed
        );
        assert_eq!(manifest_hits.load(Ordering::SeqCst), 2);
        let restored = index.status().await;
        assert_eq!(restored.pack_state, SemanticPackState::Ready);
        assert_eq!(restored.pack_source, SemanticPackSource::Downloaded);
        assert_eq!(restored.model_id, "nodalstudio-bilingual-v3");

        // Factory reset cleans downloaded pack + marker completely.
        index.factory_reset().await.unwrap();
        assert!(!dir.path().join(PACKS_DIR_NAME).exists());
        let reset_status = index.status().await;
        assert_eq!(reset_status.model_id, BUILTIN_MODEL_ID);
        assert_eq!(reset_status.pack_source, SemanticPackSource::Builtin);
        assert_eq!(reset_status.storage_bytes, 0);

        server.abort();
    }

    #[tokio::test]
    async fn single_flight_prevents_concurrent_duplicate_downloads() {
        let dir = tempfile::tempdir().unwrap();
        let bundle = sample_bundle("nodalstudio-singleflight-v1");
        let pack_json = serde_json::to_string(&bundle).unwrap();
        let pack_sha = hex::encode(Sha256::digest(pack_json.as_bytes()));
        let manifest = SemanticPackManifest {
            format_version: FORMAT_VERSION,
            model_id: "nodalstudio-singleflight-v1".to_owned(),
            version: "2.0.0".to_owned(),
            sha256: pack_sha,
            bytes: u64::try_from(pack_json.len()).unwrap(),
            download_url: None,
            clusters_file: Some("clusters-v2.json".to_owned()),
        };
        let pack_hits = Arc::new(AtomicUsize::new(0));
        let (base_url, server) = start_mock_server(MockServerState {
            manifest_status: StatusCode::OK,
            manifest_body: serde_json::to_string(&manifest).unwrap(),
            pack_status: StatusCode::OK,
            pack_body: pack_json,
            pack_delay: Duration::from_millis(120),
            manifest_hits: Arc::new(AtomicUsize::new(0)),
            pack_hits: Arc::clone(&pack_hits),
        })
        .await;

        let index = LocalSemanticIndex::new(dir.path(), true);
        let url = format!("{base_url}/manifest.json");
        let (a, b) = tokio::join!(
            run_download_once(&index, &url, true, false, false, |_| {}),
            run_download_once(&index, &url, true, false, false, |_| {}),
        );

        assert_eq!(pack_hits.load(Ordering::SeqCst), 1);
        let outcomes = [a, b];
        assert!(outcomes.contains(&DownloadOutcome::Installed));
        assert!(
            outcomes.contains(&DownloadOutcome::SkippedInFlight)
                || outcomes.contains(&DownloadOutcome::SkippedAlreadyInstalled)
        );

        server.abort();
    }

    #[tokio::test]
    async fn supports_inline_bundle_manifest_and_blocks_remote_to_loopback_ssrf() {
        let dir = tempfile::tempdir().unwrap();
        let bundle = sample_bundle("nodalstudio-inline-v1");
        let inline_json = serde_json::to_string(&bundle).unwrap();
        let (base_url, server) = start_mock_server(MockServerState {
            manifest_status: StatusCode::OK,
            manifest_body: inline_json,
            pack_status: StatusCode::NOT_FOUND,
            pack_body: String::new(),
            pack_delay: Duration::ZERO,
            manifest_hits: Arc::new(AtomicUsize::new(0)),
            pack_hits: Arc::new(AtomicUsize::new(0)),
        })
        .await;

        let index = LocalSemanticIndex::new(dir.path(), true);
        let outcome = run_download_once(
            &index,
            &format!("{base_url}/manifest.json"),
            true,
            false,
            false,
            |_| {},
        )
        .await;
        assert_eq!(outcome, DownloadOutcome::Installed);
        let status = index.status().await;
        assert_eq!(status.pack_state, SemanticPackState::Ready);
        assert_eq!(status.pack_source, SemanticPackSource::Downloaded);
        assert_eq!(status.model_id, "nodalstudio-inline-v1");

        // Remote HTTPS manifest pointing to loopback downloadUrl must be rejected (anti-SSRF).
        let remote_manifest_url = reqwest::Url::parse(DEFAULT_MANIFEST_URL).unwrap();
        let ssrf_manifest = SemanticPackManifest {
            format_version: FORMAT_VERSION,
            model_id: "ssrf-attempt".to_owned(),
            version: "1.0.0".to_owned(),
            sha256: String::new(),
            bytes: 0,
            download_url: Some("https://127.0.0.1:8443/pack.json".to_owned()),
            clusters_file: None,
        };
        assert!(resolve_payload_url(&remote_manifest_url, false, &ssrf_manifest).is_err());

        // Oversized manifest (> 16 MiB) must be rejected before download.
        let huge_manifest = SemanticPackManifest {
            format_version: FORMAT_VERSION,
            model_id: "huge".to_owned(),
            version: "1.0.0".to_owned(),
            sha256: String::new(),
            bytes: MAX_PACK_BYTES + 1,
            download_url: None,
            clusters_file: None,
        };
        assert!(validate_manifest(&huge_manifest).is_err());

        server.abort();
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn downloads_neural_bert_pack_hot_switches_searches_and_uninstalls_back_to_builtin() {
        use crate::local_semantic_neural::test_fixtures::{
            SYNTHETIC_HIDDEN_SIZE, build_synthetic_bert_files,
        };

        let dir = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let profile = make_profile("neural_e2e");
        store.save_data_source(&profile).await.unwrap();
        let snapshot = make_snapshot(
            profile.id,
            vec![
                make_table("influencer_sale_goods", &["id", "influencer", "goods"]),
                make_table("customer_ticket", &["id", "ticket", "user"]),
                make_table("payout_record", &["id", "payout", "record"]),
            ],
        );
        store.save_captured_snapshot(&snapshot).await.unwrap();

        let files = build_synthetic_bert_files();
        let config_bytes = Arc::new(files.config_bytes);
        let vocab_bytes = Arc::new(files.vocab_bytes);
        let weights_bytes = Arc::new(files.weights_bytes);

        let manifest = NeuralPackManifest {
            format_version: NEURAL_FORMAT_VERSION,
            kind: SemanticPackKind::NeuralBert,
            model_id: "synthetic-bge-small-zh-v1.5".to_owned(),
            version: "1.5.0".to_owned(),
            dimensions: SYNTHETIC_HIDDEN_SIZE,
            files: vec![
                NeuralPackFileEntry {
                    name: NEURAL_CONFIG_FILENAME.to_owned(),
                    sha256: hex::encode(Sha256::digest(config_bytes.as_slice())),
                    bytes: u64::try_from(config_bytes.len()).unwrap(),
                    download_url: None,
                },
                NeuralPackFileEntry {
                    name: NEURAL_VOCAB_FILENAME.to_owned(),
                    sha256: hex::encode(Sha256::digest(vocab_bytes.as_slice())),
                    bytes: u64::try_from(vocab_bytes.len()).unwrap(),
                    download_url: None,
                },
                NeuralPackFileEntry {
                    name: NEURAL_WEIGHTS_FILENAME.to_owned(),
                    sha256: hex::encode(Sha256::digest(weights_bytes.as_slice())),
                    bytes: u64::try_from(weights_bytes.len()).unwrap(),
                    download_url: None,
                },
            ],
        };
        let manifest_body = Arc::new(serde_json::to_string(&manifest).unwrap());

        let m = Arc::clone(&manifest_body);
        let c = Arc::clone(&config_bytes);
        let v = Arc::clone(&vocab_bytes);
        let w = Arc::clone(&weights_bytes);
        let app = Router::new()
            .route(
                "/neural-manifest.json",
                get(move || {
                    let body = Arc::clone(&m);
                    async move {
                        (
                            StatusCode::OK,
                            [("content-type", "application/json")],
                            (*body).clone(),
                        )
                    }
                }),
            )
            .route(
                "/config.json",
                get(move || {
                    let body = Arc::clone(&c);
                    async move { (StatusCode::OK, (*body).clone()) }
                }),
            )
            .route(
                "/vocab.txt",
                get(move || {
                    let body = Arc::clone(&v);
                    async move { (StatusCode::OK, (*body).clone()) }
                }),
            )
            .route(
                "/model.safetensors",
                get(move || {
                    let body = Arc::clone(&w);
                    async move { (StatusCode::OK, (*body).clone()) }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let index = LocalSemanticIndex::new(dir.path(), true);
        assert!(!index.is_neural_active());

        let observed = Arc::new(Mutex::new(Vec::new()));
        let observed_clone = Arc::clone(&observed);
        let outcome = run_download_once(
            &index,
            &format!("{base_url}/neural-manifest.json"),
            true,
            false,
            false,
            move |status| {
                observed_clone.lock().unwrap().push(status);
            },
        )
        .await;
        assert_eq!(outcome, DownloadOutcome::Installed);
        assert!(index.is_neural_active());

        let status = index.status().await;
        assert_eq!(status.pack_state, SemanticPackState::Ready);
        assert_eq!(status.pack_source, SemanticPackSource::Downloaded);
        assert_eq!(status.model_id, "synthetic-bge-small-zh-v1.5");

        // Sync indexes all 3 tables with the neural embedder via spawn_blocking.
        let sync = index
            .sync(
                &store,
                SemanticSyncInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                },
            )
            .await
            .unwrap();
        assert_eq!(sync.indexed_tables, 3);
        assert!(index.is_neural_model_loaded());

        // Search recalls the bilingual matching table through the neural embedder.
        let hits = index
            .search_for_recall(
                &store,
                SemanticSearchInput {
                    source_id: profile.id,
                    snapshot_id: snapshot.id,
                    query: "达人商品".into(),
                    limit: Some(5),
                },
            )
            .await
            .unwrap();
        assert!(!hits.is_empty(), "expected neural recall hits");
        assert_eq!(hits[0].table_key, r#"["public","influencer_sale_goods"]"#);

        // Idle unload drops neural tensors to 0 MB and transparently reloads on next query.
        assert!(index.unload_neural_if_idle(Duration::ZERO));
        assert!(!index.is_neural_model_loaded());

        // Release the original process's SQLite handles before simulating a restart.
        index.close_pool_for_restart().await;
        drop(index);
        let index = LocalSemanticIndex::new(dir.path(), true);
        assert!(index.is_neural_active());
        let restarted = index.status().await;
        assert_eq!(restarted.model_id, "synthetic-bge-small-zh-v1.5");
        assert_eq!(restarted.indexed_tables, 3);

        // Uninstall releases neural memory and reverts cleanly to builtin fallback.
        let uninstalled = index.uninstall_pack().await.unwrap();
        assert!(!index.is_neural_active());
        assert!(!index.is_neural_model_loaded());
        assert_eq!(uninstalled.pack_state, SemanticPackState::NotInstalled);
        assert_eq!(uninstalled.pack_source, SemanticPackSource::Builtin);
        assert_eq!(uninstalled.model_id, BUILTIN_MODEL_ID);
        assert_eq!(uninstalled.storage_bytes, 0);

        server.abort();
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn neural_dual_mirror_failover_and_sha256_tamper_rejection() {
        use crate::local_semantic_neural::test_fixtures::{
            SYNTHETIC_HIDDEN_SIZE, build_synthetic_bert_files,
        };

        let files = build_synthetic_bert_files();
        let config_bytes = Arc::new(files.config_bytes);
        let vocab_bytes = Arc::new(files.vocab_bytes);
        let weights_bytes = Arc::new(files.weights_bytes);

        let manifest = NeuralPackManifest {
            format_version: NEURAL_FORMAT_VERSION,
            kind: SemanticPackKind::NeuralBert,
            model_id: "mirror-test-bge".to_owned(),
            version: "1.5.0".to_owned(),
            dimensions: SYNTHETIC_HIDDEN_SIZE,
            files: vec![
                NeuralPackFileEntry {
                    name: NEURAL_CONFIG_FILENAME.to_owned(),
                    sha256: hex::encode(Sha256::digest(config_bytes.as_slice())),
                    bytes: u64::try_from(config_bytes.len()).unwrap(),
                    download_url: None,
                },
                NeuralPackFileEntry {
                    name: NEURAL_VOCAB_FILENAME.to_owned(),
                    sha256: hex::encode(Sha256::digest(vocab_bytes.as_slice())),
                    bytes: u64::try_from(vocab_bytes.len()).unwrap(),
                    download_url: None,
                },
                NeuralPackFileEntry {
                    name: NEURAL_WEIGHTS_FILENAME.to_owned(),
                    sha256: hex::encode(Sha256::digest(weights_bytes.as_slice())),
                    bytes: u64::try_from(weights_bytes.len()).unwrap(),
                    download_url: None,
                },
            ],
        };

        // Primary mirror returns 503 for everything; secondary mirror serves valid files.
        let primary_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let primary_url = format!("http://{}/bge", primary_listener.local_addr().unwrap());
        let primary_app = Router::new().fallback(|| async { StatusCode::SERVICE_UNAVAILABLE });
        let primary_server = tokio::spawn(async move {
            let _ = axum::serve(primary_listener, primary_app).await;
        });

        let c = Arc::clone(&config_bytes);
        let v = Arc::clone(&vocab_bytes);
        let w = Arc::clone(&weights_bytes);
        let mirror_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mirror_url = format!("http://{}/bge", mirror_listener.local_addr().unwrap());
        let mirror_app = Router::new()
            .route(
                "/bge/config.json",
                get(move || {
                    let body = Arc::clone(&c);
                    async move { (StatusCode::OK, (*body).clone()) }
                }),
            )
            .route(
                "/bge/vocab.txt",
                get(move || {
                    let body = Arc::clone(&v);
                    async move { (StatusCode::OK, (*body).clone()) }
                }),
            )
            .route(
                "/bge/model.safetensors",
                get(move || {
                    let body = Arc::clone(&w);
                    async move { (StatusCode::OK, (*body).clone()) }
                }),
            );
        let mirror_server = tokio::spawn(async move {
            let _ = axum::serve(mirror_listener, mirror_app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let packs_dir = dir.path().join(PACKS_DIR_NAME);
        let mut progress_events = Vec::new();
        let guard = download_neural_from_mirrors(
            &packs_dir,
            &[primary_url.as_str(), mirror_url.as_str()],
            &manifest,
            &mut |pct| progress_events.push(pct),
        )
        .await
        .expect("mirror failover should succeed");
        assert!(guard.path.join(MANIFEST_FILENAME).is_file());
        assert!(guard.path.join(NEURAL_WEIGHTS_FILENAME).is_file());
        assert!(!progress_events.is_empty());
        drop(guard);

        // Tampered SHA-256 on weights must fail both mirrors and leave no active files.
        let mut bad_manifest = manifest.clone();
        bad_manifest.files[2].sha256 = "f".repeat(64);
        assert!(
            download_neural_from_mirrors(
                &packs_dir,
                &[primary_url.as_str(), mirror_url.as_str()],
                &bad_manifest,
                &mut |_| {},
            )
            .await
            .is_err()
        );
        assert!(!active_pack_dir(&packs_dir).exists());

        // Official BGE manifest validates cleanly and pins all 3 HTTPS mirrors/files.
        let official = official_neural_manifest();
        assert!(validate_neural_manifest(&official, true).is_ok());
        assert_eq!(official.model_id, NEURAL_MODEL_ID);
        assert_eq!(official.dimensions, NEURAL_MODEL_DIMENSIONS);
        assert_eq!(OFFICIAL_NEURAL_MIRRORS.len(), 2);
        for &mirror in OFFICIAL_NEURAL_MIRRORS {
            assert!(validate_download_url(mirror, false).is_ok());
        }

        primary_server.abort();
        mirror_server.abort();
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn toggling_offline_mid_download_cancels_in_flight_and_prevents_subsequent_requests() {
        let dir = tempfile::tempdir().unwrap();
        let pack_hits = Arc::new(AtomicUsize::new(0));
        let manifest_hits = Arc::new(AtomicUsize::new(0));
        let manifest_entered = Arc::new(tokio::sync::Notify::new());
        let manifest_entered_clone = Arc::clone(&manifest_entered);
        let manifest_hits_clone = Arc::clone(&manifest_hits);
        let pack_hits_clone = Arc::clone(&pack_hits);

        let bundle = sample_bundle("offline-cancel-v1");
        let pack_body = serde_json::to_string(&bundle).unwrap();
        let pack_sha = hex::encode(Sha256::digest(pack_body.as_bytes()));
        let manifest_body = serde_json::to_string(&SemanticPackManifest {
            format_version: FORMAT_VERSION,
            model_id: "offline-cancel-v1".into(),
            version: "2.0.0".into(),
            sha256: pack_sha,
            bytes: pack_body.len() as u64,
            download_url: None,
            clusters_file: Some("pack.json".into()),
        })
        .unwrap();

        // Manifest endpoint pauses long enough for offline mode to flip while in-flight,
        // proving the active HTTP request is cancelled and pack.json is NEVER requested.
        let app = Router::new()
            .route(
                "/manifest.json",
                get(move || {
                    let entered = Arc::clone(&manifest_entered_clone);
                    let hits = Arc::clone(&manifest_hits_clone);
                    let body = manifest_body.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        entered.notify_one();
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        (StatusCode::OK, [("content-type", "application/json")], body)
                    }
                }),
            )
            .route(
                "/pack.json",
                get(move || {
                    let hits = Arc::clone(&pack_hits_clone);
                    let body = pack_body.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        (StatusCode::OK, [("content-type", "application/json")], body)
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let index = Arc::new(LocalSemanticIndex::new(dir.path(), true));
        let (offline_tx, offline_rx) = tokio::sync::watch::channel(false);
        let idx_clone = Arc::clone(&index);
        let url = format!("http://{addr}/manifest.json");
        let dl_task = tokio::spawn(async move {
            run_download_once_with_offline(
                &idx_clone,
                &url,
                true,
                false,
                false,
                Some(offline_rx),
                |_| {},
            )
            .await
        });

        // Wait until the manifest request is in flight, then toggle offline immediately.
        tokio::time::timeout(Duration::from_secs(2), manifest_entered.notified())
            .await
            .expect("download should start requesting manifest");
        offline_tx.send(true).unwrap();

        let outcome = tokio::time::timeout(Duration::from_secs(2), dl_task)
            .await
            .expect("download should cancel promptly when toggled offline")
            .unwrap();
        assert_eq!(outcome, DownloadOutcome::SkippedDisabledOrOffline);
        assert_eq!(manifest_hits.load(Ordering::SeqCst), 1);
        assert_eq!(
            pack_hits.load(Ordering::SeqCst),
            0,
            "subsequent pack.json request must NEVER be made after going offline"
        );
        assert!(!active_pack_dir(&dir.path().join(PACKS_DIR_NAME)).exists());
        assert_eq!(
            index.download_state(),
            PackDownloadState::Idle,
            "cancelling on offline must restore clean PackDownloadState::Idle, NOT Fallback"
        );
        // When the pack was previously uninstalled and a forced redownload is cancelled on offline,
        // `status().pack_state` must remain NotInstalled rather than switching to BuiltinFallback.
        write_uninstalled_marker(&dir.path().join(PACKS_DIR_NAME)).unwrap();
        let (offline_sender_uninstalled, offline_watch_uninstalled) =
            tokio::sync::watch::channel(true);
        let outcome2 = run_download_once_with_offline(
            &index,
            &format!("http://{addr}/manifest.json"),
            true,
            false,
            true,
            Some(offline_watch_uninstalled),
            |_| {},
        )
        .await;
        drop(offline_sender_uninstalled);
        assert_eq!(outcome2, DownloadOutcome::SkippedDisabledOrOffline);
        assert_eq!(index.download_state(), PackDownloadState::Idle);
        assert_eq!(
            index.status().await.pack_state,
            SemanticPackState::NotInstalled
        );
        server.abort();
    }
}
