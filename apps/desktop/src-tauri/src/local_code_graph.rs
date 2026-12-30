//! Local offline code graph & SCIP query engine with independent WAL `SQLite` cache
//! (`local-code-graph.sqlite3`) and in-memory `git2` worktree overlay.
//!
//! Privacy invariants:
//! - Never persists source code text, comments, docstrings, diagnostics, absolute paths,
//!   or raw SCIP symbol URIs.
//! - Uses opaque `repo:v1:<sha256>`, `src:v1:<sha256>`, and 32-hex `symbol_id` keys.
//! - Enforces TOCTOU generation guards so in-flight parses/scans never resurrect deleted
//!   `SQLite` files after `clear()` / `factory_reset()`.

pub(crate) mod overlay;
pub(crate) mod query;
pub(crate) mod scip;

use std::{
    collections::{BTreeSet, HashMap, HashSet, VecDeque},
    io::Read as _,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};

use chrono::Utc;
use schema_model::{DatabaseSnapshot, LogicalRelationship};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{Row, SqlitePool};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::{
    code_view::files::{Repository, RootIdentity},
    local_sqlite_cache,
};

#[cfg(any(test, not(feature = "mac-app-store")))]
use crate::code_view::review::BoundCodeProject;

use self::{
    overlay::{
        OVERLAY_CACHE_TTL, OverlayCacheKey, OverlayLruCache, RepoIdentityInfo, WorktreeOverlay,
        build_tier0_base_snapshot, build_worktree_overlay, collect_dirty_files,
        commits_behind_head, compute_nongit_workspace_fingerprint, compute_worktree_fingerprint,
        load_base_code_files, resolve_repo_identity, scan_base_lineage,
        scan_workspace_census_counts,
    },
    query::{
        BlastRadiusQuery, CallersQuery, CodeCallersResult, ContextCensusResult,
        CrossLayerBlastRadiusResult, MergedGraphView, ScipImportReceipt, assemble_census_result,
        run_blast_radius_query, run_callers_query,
    },
    scip::decode_scip_index,
};

const DB_FILENAME: &str = "local-code-graph.sqlite3";
const CACHE_SCHEMA: &str = include_str!("local_code_graph.sql");
// Version 1 pins Git lineage to the snapshot's commit. Older binaries can
// still append unversioned snapshots to a cache that has already been opened.
const LINEAGE_VERSION: u32 = 1;
const MAX_SNAPSHOTS_PER_REPO: usize = 2;
const MAX_REPOS: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CodeGraphProjectTarget {
    pub project_id: Uuid,
    pub canonical_root: PathBuf,
    pub root_identity: RootIdentity,
}

impl CodeGraphProjectTarget {
    pub(crate) fn open(project_id: Uuid, root: &Path) -> Result<Self, String> {
        let _access = crate::file_access::access(root)?;
        let canonical_root = std::fs::canonicalize(root)
            .map_err(|_| "Unable to resolve project root directory.".to_owned())?;
        let (_dir, root_identity) = Repository::open_directory(&canonical_root, None)?;
        Ok(Self {
            project_id,
            canonical_root,
            root_identity,
        })
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
impl From<&BoundCodeProject> for CodeGraphProjectTarget {
    fn from(bound: &BoundCodeProject) -> Self {
        Self {
            project_id: bound.project_id,
            canonical_root: bound.canonical_root.clone(),
            root_identity: bound.root_identity.clone(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SourceKind {
    Tier0Heuristic,
    Scip,
}

impl SourceKind {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Tier0Heuristic => "tier0_heuristic",
            Self::Scip => "scip",
        }
    }

    fn from_str(raw: &str) -> Self {
        match raw {
            "scip" => Self::Scip,
            _ => Self::Tier0Heuristic,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum GraphTier {
    Tier1Scip,
    Tier0Heuristic,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GraphFreshness {
    pub tier: GraphTier,
    pub base_commit_sha: Option<String>,
    pub head_commit_sha: Option<String>,
    pub commits_behind: Option<u32>,
    pub is_stale: bool,
    pub dirty_file_count: usize,
    pub overlay_applied: bool,
    pub overlay_truncated: bool,
    pub indexed_at_ms: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum EdgeKind {
    Calls,
    References,
    Imports,
    Implements,
    TouchesTable,
}

impl EdgeKind {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Calls => "calls",
            Self::References => "references",
            Self::Imports => "imports",
            Self::Implements => "implements",
            Self::TouchesTable => "touches_table",
        }
    }

    fn from_str(raw: &str) -> Option<Self> {
        match raw {
            "calls" => Some(Self::Calls),
            "references" => Some(Self::References),
            "imports" => Some(Self::Imports),
            "implements" => Some(Self::Implements),
            "touches_table" => Some(Self::TouchesTable),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct GraphSymbolRecord {
    pub symbol_id: String,
    pub name: String,
    pub kind: String,
    pub rel_path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub language: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct GraphEdgeRecord {
    pub from_symbol_id: String,
    pub to_symbol_id: String,
    pub edge_kind: EdgeKind,
    pub rel_path: String,
    pub line: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct TableLineageRecord {
    pub source_key: String,
    pub table_key: String,
    pub symbol_id: Option<String>,
    pub symbol_name: Option<String>,
    pub rel_path: String,
    pub line: Option<u32>,
    pub confidence: String,
    pub framework: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct SnapshotStatsJson {
    documents_indexed: usize,
    documents_dropped: usize,
    symbols_indexed: usize,
    symbols_dropped: usize,
    edges_indexed: usize,
    table_lineage_indexed: usize,
    #[serde(default)]
    lineage_version: u32,
    #[serde(default)]
    workspace_fingerprint: Option<String>,
    #[serde(default)]
    source_db_snapshots: HashMap<String, Uuid>,
}

#[derive(Clone, Debug)]
pub(crate) struct GraphSnapshotRecord {
    pub snapshot_id: String,
    pub commit_sha: Option<String>,
    pub source_kind: SourceKind,
    pub indexed_at_ms: i64,
    pub documents_indexed: usize,
}

struct LoadedBaseSnapshot {
    meta: GraphSnapshotRecord,
    workspace_fingerprint: Option<String>,
    source_db_snapshots: HashMap<String, Uuid>,
    symbols: Vec<GraphSymbolRecord>,
    edges: Vec<GraphEdgeRecord>,
    lineage: Vec<TableLineageRecord>,
    indexed_paths: BTreeSet<String>,
}

struct SnapshotWritePayload {
    snapshot_id: String,
    repo_key: String,
    commit_sha: Option<String>,
    source_kind: SourceKind,
    scip_sha256: Option<String>,
    indexed_at_ms: i64,
    stats: SnapshotStatsJson,
    symbols: Vec<GraphSymbolRecord>,
    edges: Vec<GraphEdgeRecord>,
    lineage: Vec<TableLineageRecord>,
}

pub(crate) fn compute_repo_key(seed: &[u8]) -> String {
    format!("repo:v1:{}", hex::encode(Sha256::digest(seed)))
}

/// Opaque key for a project root (SHA-256 of the canonical path bytes; the path is not stored).
pub(crate) fn compute_root_key(root: &Path) -> String {
    format!(
        "root:v1:{}",
        hex::encode(Sha256::digest(root.as_os_str().as_encoded_bytes()))
    )
}

pub(crate) fn compute_source_key(source_id: Uuid) -> String {
    format!(
        "src:v1:{}",
        hex::encode(Sha256::digest(source_id.as_bytes()))
    )
}

/// Canonical dotted table identifier matching `agent_orchestrator_db_tools::canonical_table_key`.
pub(crate) fn canonical_table_key(schema: &str, name: &str) -> String {
    fn identifier(value: &str) -> String {
        if value.contains(['.', '"']) || value.trim() != value {
            format!("\"{}\"", value.replace('"', "\"\""))
        } else {
            value.to_owned()
        }
    }
    format!("{}.{}", identifier(schema), identifier(name))
}

pub(crate) fn canonical_table_key_from_json(raw: &str) -> Option<String> {
    let [schema, name] = serde_json::from_str::<[String; 2]>(raw).ok()?;
    Some(canonical_table_key(&schema, &name))
}

pub(crate) fn sanitize_short_name(raw: &str, max_chars: usize) -> String {
    let no_ctrl: String = raw.chars().filter(|ch| !ch.is_control()).collect();
    let escaped = escape_untrusted_tags(&no_ctrl);
    escaped.trim().chars().take(max_chars).collect()
}

fn escape_untrusted_tags(input: &str) -> String {
    if !input.contains('<') {
        return input.to_owned();
    }
    let lower = input.to_ascii_lowercase();
    if !lower.contains("</untrusted_") {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len() + 8);
    let mut cursor = 0;
    while let Some(rel) = lower[cursor..].find("</untrusted_") {
        let abs = cursor + rel;
        out.push_str(&input[cursor..abs]);
        out.push_str("&lt;");
        out.push_str(&input[abs + 1..abs + 2]); // '/'
        cursor = abs + 2;
    }
    out.push_str(&input[cursor..]);
    out
}

const MAX_LINEAGE_CACHE_ENTRIES: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct LineageCacheKey {
    base_snapshot_id: String,
    source_key: String,
    db_snapshot_id: Uuid,
}

struct LineageLruCache {
    order: VecDeque<LineageCacheKey>,
    entries: HashMap<LineageCacheKey, Vec<TableLineageRecord>>,
}

impl LineageLruCache {
    fn new() -> Self {
        Self {
            order: VecDeque::new(),
            entries: HashMap::new(),
        }
    }

    fn get(&mut self, key: &LineageCacheKey) -> Option<Vec<TableLineageRecord>> {
        let lineage = self.entries.get(key)?.clone();
        if let Some(pos) = self.order.iter().position(|existing| existing == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.clone());
        Some(lineage)
    }

    fn insert(&mut self, key: LineageCacheKey, lineage: Vec<TableLineageRecord>) {
        if let Some(pos) = self.order.iter().position(|existing| existing == &key) {
            self.order.remove(pos);
        } else {
            while self.entries.len() >= MAX_LINEAGE_CACHE_ENTRIES {
                let Some(oldest) = self.order.pop_front() else {
                    break;
                };
                self.entries.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, lineage);
    }

    fn clear(&mut self) {
        self.order.clear();
        self.entries.clear();
    }

    fn remove_source(&mut self, source_key: &str) {
        self.entries.retain(|key, _| key.source_key != source_key);
        self.order.retain(|key| key.source_key != source_key);
    }
}

struct LocalCodeGraphInner {
    path: PathBuf,
    pool: Mutex<Option<SqlitePool>>,
    mutation: Mutex<()>,
    generation: AtomicU64,
    overlay_cache: std::sync::Mutex<OverlayLruCache>,
    lineage_cache: std::sync::Mutex<LineageLruCache>,
}

#[derive(Clone)]
pub(crate) struct LocalCodeGraph(Arc<LocalCodeGraphInner>);

impl LocalCodeGraph {
    pub(crate) fn new(cache_dir: &Path) -> Self {
        Self(Arc::new(LocalCodeGraphInner {
            path: cache_dir.join(DB_FILENAME),
            pool: Mutex::new(None),
            mutation: Mutex::new(()),
            generation: AtomicU64::new(0),
            overlay_cache: std::sync::Mutex::new(OverlayLruCache::new()),
            lineage_cache: std::sync::Mutex::new(LineageLruCache::new()),
        }))
    }

    #[cfg(test)]
    pub(crate) fn db_path(&self) -> &Path {
        &self.0.path
    }

    #[cfg(test)]
    pub(crate) fn generation(&self) -> u64 {
        self.0.generation.load(Ordering::Acquire)
    }

    async fn has_pool(&self) -> bool {
        self.0.pool.lock().await.is_some()
    }

    async fn pool(&self) -> Result<SqlitePool, sqlx::Error> {
        let mut guard = self.0.pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(pool.clone());
        }
        let pool = local_sqlite_cache::open_or_rebuild_pool(&self.0.path, CACHE_SCHEMA).await?;
        *guard = Some(pool.clone());
        Ok(pool)
    }

    async fn try_open_existing(&self) -> Result<Option<SqlitePool>, sqlx::Error> {
        let mut guard = self.0.pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(Some(pool.clone()));
        }
        let Some(pool) = local_sqlite_cache::open_existing_pool(&self.0.path, CACHE_SCHEMA).await?
        else {
            return Ok(None);
        };
        *guard = Some(pool.clone());
        Ok(Some(pool))
    }

    async fn close_and_remove_files(&self) -> Result<(), sqlx::Error> {
        let mut guard = self.0.pool.lock().await;
        if let Some(pool) = guard.take() {
            pool.close().await;
        }
        local_sqlite_cache::remove_files(&self.0.path)
            .await
            .map_err(sqlx::Error::Io)
    }

    fn clear_overlay_cache(&self) {
        if let Ok(mut cache) = self.0.overlay_cache.lock() {
            cache.clear();
        }
        if let Ok(mut cache) = self.0.lineage_cache.lock() {
            cache.clear();
        }
    }

    fn invalidate_overlay_repo(&self, repo_key: &str) {
        if let Ok(mut cache) = self.0.overlay_cache.lock() {
            cache.remove_repo(repo_key);
        }
        if let Ok(mut cache) = self.0.lineage_cache.lock() {
            cache.clear();
        }
    }

    fn invalidate_lineage_source(&self, source_key: &str) {
        if let Ok(mut cache) = self.0.lineage_cache.lock() {
            cache.remove_source(source_key);
        }
    }

    pub(crate) async fn clear(&self) -> Result<(), sqlx::Error> {
        let _guard = self.0.mutation.lock().await;
        self.0.generation.fetch_add(1, Ordering::AcqRel);
        self.clear_overlay_cache();
        if !self.has_pool().await && !self.0.path.exists() {
            return Ok(());
        }
        self.close_and_remove_files().await
    }

    pub(crate) async fn factory_reset(&self) -> Result<(), sqlx::Error> {
        self.clear().await
    }

    pub(crate) async fn clear_repo_key(&self, repo_key: &str) -> Result<(), sqlx::Error> {
        let _guard = self.0.mutation.lock().await;
        self.0.generation.fetch_add(1, Ordering::AcqRel);
        self.invalidate_overlay_repo(repo_key);
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(());
        };
        let mut tx = pool.begin().await?;
        let snapshot_ids: Vec<String> =
            sqlx::query_scalar("SELECT snapshot_id FROM graph_snapshots WHERE repo_key = ?")
                .bind(repo_key)
                .fetch_all(&mut *tx)
                .await?;
        for sid in &snapshot_ids {
            delete_snapshot_tx(&mut tx, sid).await?;
        }
        sqlx::query("DELETE FROM repo_roots WHERE repo_key = ?")
            .bind(repo_key)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        if !snapshot_ids.is_empty() {
            local_sqlite_cache::reclaim_free_pages(&pool).await?;
        }
        Ok(())
    }

    /// Repo keys whose snapshots were built from `root` (matched by hashed root key).
    pub(crate) async fn repo_keys_for_root(&self, root: &Path) -> Vec<String> {
        let Ok(Some(pool)) = self.try_open_existing().await else {
            return Vec::new();
        };
        sqlx::query_scalar("SELECT repo_key FROM repo_roots WHERE root_key = ?")
            .bind(compute_root_key(root))
            .fetch_all(&pool)
            .await
            .unwrap_or_default()
    }

    async fn record_repo_root(&self, expected_generation: u64, repo_key: &str, root: &Path) {
        let _guard = self.0.mutation.lock().await;
        if self.0.generation.load(Ordering::Acquire) != expected_generation {
            return;
        }
        let Ok(Some(pool)) = self.try_open_existing().await else {
            return;
        };
        let _ = sqlx::query("INSERT OR IGNORE INTO repo_roots (root_key, repo_key) VALUES (?, ?)")
            .bind(compute_root_key(root))
            .bind(repo_key)
            .execute(&pool)
            .await;
    }

    pub(crate) async fn clear_source_lineage(&self, source_key: &str) -> Result<(), sqlx::Error> {
        let _guard = self.0.mutation.lock().await;
        self.0.generation.fetch_add(1, Ordering::AcqRel);
        self.clear_overlay_cache();
        self.invalidate_lineage_source(source_key);
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(());
        };
        let deleted = sqlx::query("DELETE FROM table_lineage WHERE source_key = ?")
            .bind(source_key)
            .execute(&pool)
            .await?
            .rows_affected();
        if deleted > 0 {
            local_sqlite_cache::reclaim_free_pages(&pool).await?;
        }
        Ok(())
    }

    pub(crate) async fn import_scip_file(
        &self,
        target: &CodeGraphProjectTarget,
        scip_path: &Path,
        snapshot: Option<&DatabaseSnapshot>,
        source_id: Option<Uuid>,
    ) -> Result<ScipImportReceipt, String> {
        let path_owned = scip_path.to_path_buf();
        let bytes =
            tokio::task::spawn_blocking(move || read_regular_scip_file_nofollow(&path_owned))
                .await
                .map_err(|_| "Unable to read SCIP index file.".to_owned())??;
        self.import_scip_bytes(target, &bytes, snapshot, source_id)
            .await
    }

    pub(crate) async fn import_scip_bytes(
        &self,
        target: &CodeGraphProjectTarget,
        scip_bytes: &[u8],
        snapshot: Option<&DatabaseSnapshot>,
        source_id: Option<Uuid>,
    ) -> Result<ScipImportReceipt, String> {
        if scip_bytes.len() > scip::MAX_SCIP_FILE_BYTES {
            return Err(format!(
                "SCIP index exceeds maximum supported size ({} bytes).",
                scip::MAX_SCIP_FILE_BYTES
            ));
        }
        let expected_gen = self.0.generation.load(Ordering::Acquire);
        let target_owned = target.clone();
        let bytes_owned = scip_bytes.to_vec();
        let snapshot_owned = snapshot.cloned();

        let (payload, receipt) = tokio::task::spawn_blocking(move || {
            let (directory, git_repo, identity) = resolve_repo_identity(&target_owned)?;
            let decoded = decode_scip_index(&bytes_owned)?;
            let scip_sha256 = hex::encode(Sha256::digest(&bytes_owned));
            let lineage = match (snapshot_owned.as_ref(), source_id) {
                (Some(snap), Some(src_id)) => {
                    // Include migrations and schemas even when SCIP did not index them.
                    let files = load_base_code_files(
                        &directory,
                        &target_owned.canonical_root,
                        git_repo.as_ref(),
                        identity.head_commit_sha.as_deref(),
                        Some(&decoded.indexed_paths),
                    )?;
                    scan_base_lineage(&files, &decoded.symbols, snap, src_id)
                }
                _ => Vec::new(),
            };
            let snapshot_id = Uuid::new_v4().to_string();
            let indexed_at_ms = Utc::now().timestamp_millis();
            let mut source_db_snapshots = HashMap::new();
            if let (Some(snap), Some(src_id)) = (snapshot_owned.as_ref(), source_id) {
                source_db_snapshots.insert(compute_source_key(src_id), snap.id);
            }
            let stats = SnapshotStatsJson {
                documents_indexed: decoded.documents_indexed,
                documents_dropped: decoded.documents_dropped,
                symbols_indexed: decoded.symbols.len(),
                symbols_dropped: decoded.symbols_dropped,
                edges_indexed: decoded.edges.len(),
                table_lineage_indexed: lineage.len(),
                lineage_version: LINEAGE_VERSION,
                workspace_fingerprint: None,
                source_db_snapshots,
            };
            let receipt = ScipImportReceipt {
                snapshot_id: snapshot_id.clone(),
                repo_key: identity.repo_key.clone(),
                commit_sha: identity.head_commit_sha.clone(),
                scip_sha256: scip_sha256.clone(),
                documents_indexed: stats.documents_indexed,
                documents_dropped: stats.documents_dropped,
                symbols_indexed: stats.symbols_indexed,
                symbols_dropped: stats.symbols_dropped,
                edges_indexed: stats.edges_indexed,
                table_lineage_indexed: stats.table_lineage_indexed,
                indexed_at_ms,
            };
            let payload = SnapshotWritePayload {
                snapshot_id,
                repo_key: identity.repo_key,
                commit_sha: identity.head_commit_sha,
                source_kind: SourceKind::Scip,
                scip_sha256: Some(scip_sha256),
                indexed_at_ms,
                stats,
                symbols: decoded.symbols,
                edges: decoded.edges,
                lineage,
            };
            Ok::<_, String>((payload, receipt))
        })
        .await
        .map_err(|_| "SCIP decode task terminated unexpectedly.".to_owned())??;

        let persisted = self
            .persist_snapshot_if_generation(expected_gen, payload)
            .await
            .map_err(|_| "Unable to persist SCIP graph snapshot.".to_owned())?;
        if !persisted {
            return Err("Code graph was cleared while importing; retry the import.".to_owned());
        }
        self.record_repo_root(expected_gen, &receipt.repo_key, &target.canonical_root)
            .await;
        Ok(receipt)
    }

    pub(crate) async fn query_callers(
        &self,
        target: &CodeGraphProjectTarget,
        query: CallersQuery,
    ) -> Result<CodeCallersResult, String> {
        let (base, overlay, freshness) = self.prepare_graph_context(target, None, None).await?;
        let view = MergedGraphView::merge(&base.symbols, &base.edges, &base.lineage, &overlay);
        Ok(run_callers_query(&view, freshness, &query))
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "Explicit cross-layer scope arguments enforce fail-closed authorization"
    )]
    pub(crate) async fn query_blast_radius(
        &self,
        target: &CodeGraphProjectTarget,
        snapshot: Option<&DatabaseSnapshot>,
        logical_rels: &[LogicalRelationship],
        include_confirmed_semantics: bool,
        allowed_tables: Option<&HashSet<String>>,
        source_id: Option<Uuid>,
        query: BlastRadiusQuery,
    ) -> Result<CrossLayerBlastRadiusResult, String> {
        let (base, overlay, freshness) = self
            .prepare_graph_context(target, snapshot, source_id)
            .await?;
        let view = MergedGraphView::merge(&base.symbols, &base.edges, &base.lineage, &overlay);
        run_blast_radius_query(
            &view,
            &overlay,
            freshness,
            snapshot,
            logical_rels,
            include_confirmed_semantics,
            allowed_tables,
            &query,
        )
    }

    pub(crate) async fn query_census(
        &self,
        target: &CodeGraphProjectTarget,
        snapshot: Option<&DatabaseSnapshot>,
        allowed_tables: Option<&HashSet<String>>,
        source_id: Option<Uuid>,
    ) -> Result<ContextCensusResult, String> {
        let (base, overlay, freshness) = self
            .prepare_graph_context(target, snapshot, source_id)
            .await?;
        let target_census = target.clone();
        let workspace_scan = tokio::task::spawn_blocking(move || {
            let (_directory, _verified_identity) = Repository::open_directory(
                &target_census.canonical_root,
                Some(&target_census.root_identity),
            )?;
            Ok::<_, String>(scan_workspace_census_counts(&target_census.canonical_root))
        })
        .await
        .map_err(|_| "Unable to scan workspace census counts.".to_owned())??;
        let view = MergedGraphView::merge(&base.symbols, &base.edges, &base.lineage, &overlay);
        let scip_indexed_files = base.meta.documents_indexed.max(base.indexed_paths.len());
        Ok(assemble_census_result(
            Some(&base.meta),
            scip_indexed_files,
            &view,
            &workspace_scan,
            freshness,
            snapshot,
            allowed_tables,
        ))
    }

    async fn ensure_base_snapshot(
        &self,
        target: &CodeGraphProjectTarget,
        identity: &RepoIdentityInfo,
        nongit_fingerprint: Option<&str>,
        snapshot: Option<&DatabaseSnapshot>,
        source_id: Option<Uuid>,
        expected_gen: u64,
    ) -> Result<LoadedBaseSnapshot, String> {
        let source_key = source_id.map(compute_source_key);
        let mut min_indexed_at_ms: Option<i64> = None;
        if let Some(existing) = self
            .load_latest_base_snapshot(
                &identity.repo_key,
                identity.head_commit_sha.as_deref(),
                source_key.as_deref(),
            )
            .await
            .map_err(|_| "Unable to read local code graph cache.".to_owned())?
        {
            let tier0_stale = if existing.meta.source_kind == SourceKind::Tier0Heuristic {
                if identity.is_git_repo {
                    existing.meta.commit_sha != identity.head_commit_sha
                        || existing.workspace_fingerprint.is_some()
                } else {
                    let ttl_ms = i64::try_from(OVERLAY_CACHE_TTL.as_millis()).unwrap_or(60_000);
                    let age_ms = Utc::now()
                        .timestamp_millis()
                        .saturating_sub(existing.meta.indexed_at_ms);
                    let fingerprint_changed = nongit_fingerprint
                        .is_some_and(|fp| existing.workspace_fingerprint.as_deref() != Some(fp));
                    age_ms >= ttl_ms || fingerprint_changed
                }
            } else {
                false
            };
            if !tier0_stale {
                return Ok(existing);
            }
            min_indexed_at_ms = Some(existing.meta.indexed_at_ms.saturating_add(1));
        }

        let target_build = target.clone();
        let snap_owned = snapshot.cloned();
        let built = tokio::task::spawn_blocking(move || {
            build_tier0_base_snapshot(&target_build, snap_owned.as_ref(), source_id)
        })
        .await
        .map_err(|_| "Unable to build Tier 0 code graph.".to_owned())??;

        let snapshot_id = Uuid::new_v4().to_string();
        let now_ms = Utc::now().timestamp_millis();
        let indexed_at_ms = min_indexed_at_ms.map_or(now_ms, |floor| now_ms.max(floor));
        let mut source_db_snapshots = HashMap::new();
        if let (Some(snap), Some(src_id)) = (snapshot, source_id) {
            source_db_snapshots.insert(compute_source_key(src_id), snap.id);
        }
        let stats = SnapshotStatsJson {
            documents_indexed: built.indexed_paths.len(),
            documents_dropped: 0,
            symbols_indexed: built.symbols.len(),
            symbols_dropped: 0,
            edges_indexed: built.edges.len(),
            table_lineage_indexed: built.table_lineage.len(),
            lineage_version: LINEAGE_VERSION,
            workspace_fingerprint: built.workspace_fingerprint.clone(),
            source_db_snapshots: source_db_snapshots.clone(),
        };
        let meta = GraphSnapshotRecord {
            snapshot_id: snapshot_id.clone(),
            commit_sha: built.head_commit_sha.clone(),
            source_kind: SourceKind::Tier0Heuristic,
            indexed_at_ms,
            documents_indexed: built.indexed_paths.len(),
        };
        let built_repo_key = built.repo_key.clone();
        let payload = SnapshotWritePayload {
            snapshot_id,
            repo_key: built.repo_key,
            commit_sha: built.head_commit_sha,
            source_kind: SourceKind::Tier0Heuristic,
            scip_sha256: None,
            indexed_at_ms,
            stats,
            symbols: built.symbols.clone(),
            edges: built.edges.clone(),
            lineage: built.table_lineage.clone(),
        };
        if let Ok(true) = self
            .persist_snapshot_if_generation(expected_gen, payload)
            .await
        {
            self.record_repo_root(expected_gen, &built_repo_key, &target.canonical_root)
                .await;
        }
        Ok(LoadedBaseSnapshot {
            meta,
            workspace_fingerprint: built.workspace_fingerprint,
            source_db_snapshots,
            symbols: built.symbols,
            edges: built.edges,
            lineage: built.table_lineage,
            indexed_paths: built.indexed_paths,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn compute_live_overlay(
        &self,
        target: &CodeGraphProjectTarget,
        base: &LoadedBaseSnapshot,
        snapshot: Option<&DatabaseSnapshot>,
        source_id: Option<Uuid>,
        need_live_base_lineage: bool,
        expected_gen: u64,
    ) -> Result<(WorktreeOverlay, Vec<TableLineageRecord>, Option<u32>), String> {
        let target_overlay = target.clone();
        let base_symbols = base.symbols.clone();
        let base_paths = base.indexed_paths.clone();
        let base_commit_clone = base.meta.commit_sha.clone();
        let base_snapshot_id = base.meta.snapshot_id.clone();
        let snap_owned = snapshot.cloned();
        let graph_clone = self.clone();

        tokio::task::spawn_blocking(move || {
            let (directory, git_repo, id_now) = resolve_repo_identity(&target_overlay)?;
            let behind = commits_behind_head(
                git_repo.as_ref(),
                base_commit_clone.as_deref(),
                id_now.head_commit_sha.as_deref(),
            );
            let live_lineage = if need_live_base_lineage
                && let (Some(snap), Some(src_id)) = (snap_owned.as_ref(), source_id)
            {
                let files = load_base_code_files(
                    &directory,
                    &target_overlay.canonical_root,
                    git_repo.as_ref(),
                    base_commit_clone.as_deref(),
                    Some(&base_paths),
                )?;
                let scanned = scan_base_lineage(&files, &base_symbols, snap, src_id);
                let lineage_key = LineageCacheKey {
                    base_snapshot_id: base_snapshot_id.clone(),
                    source_key: compute_source_key(src_id),
                    db_snapshot_id: snap.id,
                };
                if let Ok(mut cache) = graph_clone.0.lineage_cache.lock()
                    && graph_clone.0.generation.load(Ordering::Acquire) == expected_gen
                {
                    cache.insert(lineage_key, scanned.clone());
                }
                scanned
            } else {
                Vec::new()
            };

            let Some(repo) = git_repo.as_ref() else {
                return Ok::<_, String>((WorktreeOverlay::default(), live_lineage, behind));
            };
            let dirty = collect_dirty_files(repo);
            if dirty.files.is_empty() && !dirty.truncated {
                return Ok((WorktreeOverlay::default(), live_lineage, behind));
            }

            let canonical_root_sha256: [u8; 32] =
                Sha256::digest(target_overlay.canonical_root.as_os_str().as_encoded_bytes()).into();
            let worktree_fingerprint = compute_worktree_fingerprint(&directory, &dirty);
            let cache_key = OverlayCacheKey {
                repo_key: id_now.repo_key,
                root_identity: target_overlay.root_identity.clone(),
                canonical_root_sha256,
                head_commit_sha: id_now.head_commit_sha,
                worktree_fingerprint,
                base_snapshot_id: Some(base_snapshot_id),
                source_id,
                db_snapshot_id: snap_owned.as_ref().map(|s| s.id),
            };

            let now = Instant::now();
            if let Ok(mut cache) = graph_clone.0.overlay_cache.lock()
                && graph_clone.0.generation.load(Ordering::Acquire) == expected_gen
                && let Some(hit) = cache.get(&cache_key, now)
            {
                return Ok((hit, live_lineage, behind));
            }

            let built_overlay = build_worktree_overlay(
                &directory,
                &dirty,
                &base_symbols,
                snap_owned.as_ref(),
                source_id,
            );
            if let Ok(mut cache) = graph_clone.0.overlay_cache.lock()
                && graph_clone.0.generation.load(Ordering::Acquire) == expected_gen
            {
                cache.insert(cache_key, built_overlay.clone(), Instant::now());
            }
            Ok((built_overlay, live_lineage, behind))
        })
        .await
        .map_err(|_| "Unable to compute live worktree overlay.".to_owned())?
    }

    async fn prepare_graph_context(
        &self,
        target: &CodeGraphProjectTarget,
        snapshot: Option<&DatabaseSnapshot>,
        source_id: Option<Uuid>,
    ) -> Result<(LoadedBaseSnapshot, WorktreeOverlay, GraphFreshness), String> {
        let expected_gen = self.0.generation.load(Ordering::Acquire);
        let target_for_id = target.clone();
        let (identity, nongit_fingerprint) = tokio::task::spawn_blocking(move || {
            let (dir, _git, info) = resolve_repo_identity(&target_for_id)?;
            let nongit_fp = if info.is_git_repo {
                None
            } else {
                Some(compute_nongit_workspace_fingerprint(
                    &dir,
                    &target_for_id.canonical_root,
                ))
            };
            Ok::<_, String>((info, nongit_fp))
        })
        .await
        .map_err(|_| "Unable to resolve repository identity.".to_owned())??;

        let mut base = self
            .ensure_base_snapshot(
                target,
                &identity,
                nongit_fingerprint.as_deref(),
                snapshot,
                source_id,
                expected_gen,
            )
            .await?;

        let mut need_live_base_lineage = false;
        if let (Some(snap), Some(src_id)) = (snapshot, source_id) {
            let src_key = compute_source_key(src_id);
            let persisted_matches = base.source_db_snapshots.get(&src_key) == Some(&snap.id);
            if !persisted_matches {
                let lineage_key = LineageCacheKey {
                    base_snapshot_id: base.meta.snapshot_id.clone(),
                    source_key: src_key,
                    db_snapshot_id: snap.id,
                };
                let cached = self.0.lineage_cache.lock().ok().and_then(|mut cache| {
                    if self.0.generation.load(Ordering::Acquire) == expected_gen {
                        cache.get(&lineage_key)
                    } else {
                        None
                    }
                });
                if let Some(hit) = cached {
                    base.lineage = hit;
                } else {
                    need_live_base_lineage = true;
                }
            }
        }

        let (overlay, live_base_lineage, commits_behind) = self
            .compute_live_overlay(
                target,
                &base,
                snapshot,
                source_id,
                need_live_base_lineage,
                expected_gen,
            )
            .await?;
        if need_live_base_lineage {
            base.lineage = live_base_lineage;
        }

        let tier = match base.meta.source_kind {
            SourceKind::Scip => GraphTier::Tier1Scip,
            SourceKind::Tier0Heuristic => GraphTier::Tier0Heuristic,
        };
        let is_stale = base.meta.commit_sha.is_some()
            && identity.head_commit_sha.is_some()
            && base.meta.commit_sha != identity.head_commit_sha;
        let freshness = GraphFreshness {
            tier,
            base_commit_sha: base.meta.commit_sha.clone(),
            head_commit_sha: identity.head_commit_sha,
            commits_behind,
            is_stale,
            dirty_file_count: overlay.dirty_file_count,
            overlay_applied: !overlay.suppressed_paths.is_empty() || !overlay.symbols.is_empty(),
            overlay_truncated: overlay.truncated,
            indexed_at_ms: Some(base.meta.indexed_at_ms),
        };
        Ok((base, overlay, freshness))
    }

    /// Once HEAD exists, an import made before the first commit no longer has
    /// a usable base. Conversely, an unborn branch has no committed base to reuse.
    /// Load the newest compatible SCIP import if any, otherwise the Tier 0
    /// base built at `head_commit` (so parallel worktrees on different commits each reuse their
    /// own base instead of rebuilding over each other), otherwise the newest Tier 0 base.
    async fn load_latest_base_snapshot(
        &self,
        repo_key: &str,
        head_commit: Option<&str>,
        source_key: Option<&str>,
    ) -> Result<Option<LoadedBaseSnapshot>, sqlx::Error> {
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(None);
        };
        let row = sqlx::query(
            "SELECT snapshot_id, repo_key, commit_sha, source_kind, scip_sha256, indexed_at_ms, stats_json \
             FROM graph_snapshots \
             WHERE repo_key = ? AND (commit_sha IS NULL) = (? IS NULL) \
             ORDER BY CASE WHEN source_kind = 'scip' THEN 0 \
                           WHEN commit_sha = ? THEN 1 \
                           ELSE 2 END, \
                      indexed_at_ms DESC \
             LIMIT 1",
        )
        .bind(repo_key)
        .bind(head_commit)
        .bind(head_commit)
        .fetch_optional(&pool)
        .await?;
        let Some(row) = row else {
            return Ok(None);
        };
        let snapshot_id: String = row.try_get("snapshot_id")?;
        let stats_raw: String = row.try_get("stats_json")?;
        let mut stats: SnapshotStatsJson = serde_json::from_str(&stats_raw).unwrap_or_default();
        let meta = GraphSnapshotRecord {
            snapshot_id: snapshot_id.clone(),
            commit_sha: row.try_get("commit_sha")?,
            source_kind: SourceKind::from_str(&row.try_get::<String, _>("source_kind")?),
            indexed_at_ms: row.try_get("indexed_at_ms")?,
            documents_indexed: stats.documents_indexed,
        };

        let (symbols, indexed_paths) = load_snapshot_symbols(&pool, &snapshot_id).await?;
        let edges = load_snapshot_edges(&pool, &snapshot_id).await?;
        let lineage = if meta.source_kind == SourceKind::Scip && stats.lineage_version == 0 {
            // An older process may have imported after this pool was opened.
            // Ignore both parts of its binding until the next startup cleanup.
            stats.source_db_snapshots.clear();
            Vec::new()
        } else if let Some(src_key) = source_key {
            load_snapshot_lineage(&pool, &snapshot_id, src_key).await?
        } else {
            Vec::new()
        };

        Ok(Some(LoadedBaseSnapshot {
            meta,
            workspace_fingerprint: stats.workspace_fingerprint,
            source_db_snapshots: stats.source_db_snapshots,
            symbols,
            edges,
            lineage,
            indexed_paths,
        }))
    }

    async fn persist_snapshot_if_generation(
        &self,
        expected_generation: u64,
        payload: SnapshotWritePayload,
    ) -> Result<bool, sqlx::Error> {
        let _guard = self.0.mutation.lock().await;
        // TOCTOU generation guard: discard write WITHOUT opening/recreating SQLite.
        if self.0.generation.load(Ordering::Acquire) != expected_generation {
            return Ok(false);
        }

        let pool = self.pool().await?;
        let stats_json = serde_json::to_string(&payload.stats).unwrap_or_else(|_| "{}".to_owned());
        let mut tx = pool.begin().await?;

        sqlx::query(
            "INSERT INTO graph_snapshots \
             (snapshot_id, repo_key, commit_sha, source_kind, scip_sha256, indexed_at_ms, stats_json) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&payload.snapshot_id)
        .bind(&payload.repo_key)
        .bind(&payload.commit_sha)
        .bind(payload.source_kind.as_str())
        .bind(&payload.scip_sha256)
        .bind(payload.indexed_at_ms)
        .bind(&stats_json)
        .execute(&mut *tx)
        .await?;

        for sym in &payload.symbols {
            sqlx::query(
                "INSERT OR REPLACE INTO symbols \
                 (snapshot_id, symbol_id, name, kind, rel_path, start_line, end_line, language) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&payload.snapshot_id)
            .bind(&sym.symbol_id)
            .bind(&sym.name)
            .bind(&sym.kind)
            .bind(&sym.rel_path)
            .bind(i64::from(sym.start_line))
            .bind(i64::from(sym.end_line))
            .bind(&sym.language)
            .execute(&mut *tx)
            .await?;
        }

        for edge in &payload.edges {
            sqlx::query(
                "INSERT INTO symbol_refs \
                 (snapshot_id, from_symbol_id, to_symbol_id, edge_kind, rel_path, line) \
                 VALUES (?, ?, ?, ?, ?, ?)",
            )
            .bind(&payload.snapshot_id)
            .bind(&edge.from_symbol_id)
            .bind(&edge.to_symbol_id)
            .bind(edge.edge_kind.as_str())
            .bind(&edge.rel_path)
            .bind(i64::from(edge.line))
            .execute(&mut *tx)
            .await?;
        }

        for row in &payload.lineage {
            sqlx::query(
                "INSERT INTO table_lineage \
                 (snapshot_id, source_key, table_key, symbol_id, symbol_name, rel_path, line, confidence, framework) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&payload.snapshot_id)
            .bind(&row.source_key)
            .bind(&row.table_key)
            .bind(&row.symbol_id)
            .bind(&row.symbol_name)
            .bind(&row.rel_path)
            .bind(row.line.map(i64::from))
            .bind(&row.confidence)
            .bind(&row.framework)
            .execute(&mut *tx)
            .await?;
        }

        let evicted = enforce_retention_tx(&mut tx, &payload.repo_key).await?;
        tx.commit().await?;
        self.invalidate_overlay_repo(&payload.repo_key);
        if evicted > 0 {
            let _ = local_sqlite_cache::reclaim_free_pages(&pool).await;
        }
        Ok(true)
    }
}

async fn load_snapshot_symbols(
    pool: &SqlitePool,
    snapshot_id: &str,
) -> Result<(Vec<GraphSymbolRecord>, BTreeSet<String>), sqlx::Error> {
    let sym_rows = sqlx::query(
        "SELECT symbol_id, name, kind, rel_path, start_line, end_line, language \
         FROM symbols WHERE snapshot_id = ?",
    )
    .bind(snapshot_id)
    .fetch_all(pool)
    .await?;
    let mut symbols = Vec::with_capacity(sym_rows.len());
    let mut indexed_paths = BTreeSet::new();
    for r in sym_rows {
        let rel_path: String = r.try_get("rel_path")?;
        indexed_paths.insert(rel_path.clone());
        symbols.push(GraphSymbolRecord {
            symbol_id: r.try_get("symbol_id")?,
            name: r.try_get("name")?,
            kind: r.try_get("kind")?,
            rel_path,
            start_line: u32::try_from(r.try_get::<i64, _>("start_line")?).unwrap_or(1),
            end_line: u32::try_from(r.try_get::<i64, _>("end_line")?).unwrap_or(1),
            language: r.try_get("language")?,
        });
    }
    Ok((symbols, indexed_paths))
}

async fn load_snapshot_edges(
    pool: &SqlitePool,
    snapshot_id: &str,
) -> Result<Vec<GraphEdgeRecord>, sqlx::Error> {
    let edge_rows = sqlx::query(
        "SELECT from_symbol_id, to_symbol_id, edge_kind, rel_path, line \
         FROM symbol_refs WHERE snapshot_id = ?",
    )
    .bind(snapshot_id)
    .fetch_all(pool)
    .await?;
    let mut edges = Vec::with_capacity(edge_rows.len());
    for r in edge_rows {
        let kind_str: String = r.try_get("edge_kind")?;
        let Some(edge_kind) = EdgeKind::from_str(&kind_str) else {
            continue;
        };
        edges.push(GraphEdgeRecord {
            from_symbol_id: r.try_get("from_symbol_id")?,
            to_symbol_id: r.try_get("to_symbol_id")?,
            edge_kind,
            rel_path: r.try_get("rel_path")?,
            line: u32::try_from(r.try_get::<i64, _>("line")?).unwrap_or(1),
        });
    }
    Ok(edges)
}

async fn load_snapshot_lineage(
    pool: &SqlitePool,
    snapshot_id: &str,
    source_key: &str,
) -> Result<Vec<TableLineageRecord>, sqlx::Error> {
    let lin_rows = sqlx::query(
        "SELECT source_key, table_key, symbol_id, symbol_name, rel_path, line, confidence, framework \
         FROM table_lineage WHERE snapshot_id = ? AND source_key = ?",
    )
    .bind(snapshot_id)
    .bind(source_key)
    .fetch_all(pool)
    .await?;
    let mut list = Vec::with_capacity(lin_rows.len());
    for r in lin_rows {
        let line_opt: Option<i64> = r.try_get("line")?;
        list.push(TableLineageRecord {
            source_key: r.try_get("source_key")?,
            table_key: r.try_get("table_key")?,
            symbol_id: r.try_get("symbol_id")?,
            symbol_name: r.try_get("symbol_name")?,
            rel_path: r.try_get("rel_path")?,
            line: line_opt.and_then(|v| u32::try_from(v).ok()),
            confidence: r.try_get("confidence")?,
            framework: r.try_get("framework")?,
        });
    }
    Ok(list)
}

async fn delete_snapshot_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    snapshot_id: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM table_lineage WHERE snapshot_id = ?")
        .bind(snapshot_id)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM symbol_refs WHERE snapshot_id = ?")
        .bind(snapshot_id)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM symbols WHERE snapshot_id = ?")
        .bind(snapshot_id)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM graph_snapshots WHERE snapshot_id = ?")
        .bind(snapshot_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn enforce_retention_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    repo_key: &str,
) -> Result<usize, sqlx::Error> {
    let mut evicted = 0usize;

    // 1. Cap snapshots per repo (`MAX_SNAPSHOTS_PER_REPO = 2`). The newest SCIP import is
    //    always retained: Tier 0 rebuilds that were in flight during an import persist later
    //    (with newer timestamps) and must not evict the user's explicit, higher-tier index.
    let per_repo: Vec<(String, String)> = sqlx::query_as(
        "SELECT snapshot_id, source_kind FROM graph_snapshots \
         WHERE repo_key = ? \
         ORDER BY indexed_at_ms DESC, snapshot_id DESC",
    )
    .bind(repo_key)
    .fetch_all(&mut **tx)
    .await?;
    let newest_scip = per_repo
        .iter()
        .find(|(_, kind)| kind == SourceKind::Scip.as_str())
        .map(|(id, _)| id.clone());
    let mut kept = usize::from(newest_scip.is_some());
    for (old_id, _) in per_repo {
        if newest_scip.as_deref() == Some(old_id.as_str()) {
            continue;
        }
        if kept < MAX_SNAPSHOTS_PER_REPO {
            kept += 1;
            continue;
        }
        delete_snapshot_tx(tx, &old_id).await?;
        evicted += 1;
    }

    // 2. Cap distinct repos (`MAX_REPOS = 16`).
    let repo_keys: Vec<String> = sqlx::query_scalar(
        "SELECT repo_key FROM graph_snapshots \
         GROUP BY repo_key \
         ORDER BY MAX(indexed_at_ms) DESC, repo_key DESC",
    )
    .fetch_all(&mut **tx)
    .await?;
    for old_repo in repo_keys.into_iter().skip(MAX_REPOS) {
        let old_sids: Vec<String> =
            sqlx::query_scalar("SELECT snapshot_id FROM graph_snapshots WHERE repo_key = ?")
                .bind(&old_repo)
                .fetch_all(&mut **tx)
                .await?;
        for sid in old_sids {
            delete_snapshot_tx(tx, &sid).await?;
            evicted += 1;
        }
        sqlx::query("DELETE FROM repo_roots WHERE repo_key = ?")
            .bind(&old_repo)
            .execute(&mut **tx)
            .await?;
    }
    Ok(evicted)
}

#[cfg(unix)]
fn read_regular_scip_file_nofollow(path: &Path) -> Result<Vec<u8>, String> {
    let fd = rustix::fs::open(
        path,
        rustix::fs::OFlags::RDONLY
            | rustix::fs::OFlags::NOFOLLOW
            | rustix::fs::OFlags::CLOEXEC
            | rustix::fs::OFlags::NONBLOCK,
        rustix::fs::Mode::empty(),
    )
    .map_err(|_| "SCIP index path cannot be opened safely (symlinks are rejected).".to_owned())?;
    read_scip_file_checked(std::fs::File::from(fd))
}

#[cfg(windows)]
fn read_regular_scip_file_nofollow(path: &Path) -> Result<Vec<u8>, String> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|_| "SCIP index path cannot be opened safely.".to_owned())?;
    let meta = file
        .metadata()
        .map_err(|_| "Unable to inspect SCIP index file.".to_owned())?;
    if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err("SCIP index path must be a regular non-symlink file.".to_owned());
    }
    read_scip_file_checked(file)
}

fn read_scip_file_checked(file: std::fs::File) -> Result<Vec<u8>, String> {
    let meta = file
        .metadata()
        .map_err(|_| "Unable to inspect SCIP index file metadata.".to_owned())?;
    if !meta.is_file() {
        return Err("SCIP index path must be a regular file.".to_owned());
    }
    let max_u64 = u64::try_from(scip::MAX_SCIP_FILE_BYTES).unwrap_or(u64::MAX);
    if meta.len() > max_u64 {
        return Err(format!(
            "SCIP index exceeds maximum supported size ({} bytes).",
            scip::MAX_SCIP_FILE_BYTES
        ));
    }
    let mut bytes = Vec::new();
    file.take(max_u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Unable to read SCIP index file.".to_owned())?;
    if bytes.len() > scip::MAX_SCIP_FILE_BYTES {
        return Err(format!(
            "SCIP index exceeds maximum supported size ({} bytes).",
            scip::MAX_SCIP_FILE_BYTES
        ));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use std::{collections::HashSet, fs, path::Path};

    use schema_model::{
        ColumnDefinition, DatabaseInfo, DatabaseSnapshot, DatabaseType, ForeignKeyDefinition,
        LogicalRelationship, LogicalRelationshipOrigin, LogicalRelationshipStatus, MatchType,
        ObjectKey, ReferentialAction, RelationshipCardinality, RelationshipEndpoint,
        SchemaDefinition, TableDefinition,
    };
    use uuid::Uuid;

    use super::{
        CodeGraphProjectTarget, GraphTier, LocalCodeGraph, SnapshotStatsJson, SnapshotWritePayload,
        SourceKind, compute_source_key,
        overlay::{
            DirtyFileKind, DirtyWorktreeScan, MAX_OVERLAY_FILE_BYTES, build_tier0_base_snapshot,
            build_worktree_overlay, collect_dirty_files, resolve_repo_identity,
        },
        query::{BlastRadiusQuery, BlastRadiusTarget, CallersQuery},
        scip::{MAX_SCIP_FILE_BYTES, decode_scip_index, opaque_symbol_id},
    };

    // --- Minimal protobuf wire encoder helpers for SCIP tests ---

    fn pb_varint(out: &mut Vec<u8>, mut val: u64) {
        loop {
            let mut byte = u8::try_from(val & 0x7f).unwrap();
            val >>= 7;
            if val != 0 {
                byte |= 0x80;
            }
            out.push(byte);
            if val == 0 {
                break;
            }
        }
    }

    fn pb_tag(out: &mut Vec<u8>, field: u32, wire: u8) {
        pb_varint(out, (u64::from(field) << 3) | u64::from(wire));
    }

    fn pb_len(out: &mut Vec<u8>, field: u32, data: &[u8]) {
        pb_tag(out, field, 2);
        pb_varint(out, data.len() as u64);
        out.extend_from_slice(data);
    }

    fn pb_str(out: &mut Vec<u8>, field: u32, s: &str) {
        pb_len(out, field, s.as_bytes());
    }

    fn pb_u64(out: &mut Vec<u8>, field: u32, val: u64) {
        pb_tag(out, field, 0);
        pb_varint(out, val);
    }

    fn pb_packed_u32(out: &mut Vec<u8>, field: u32, vals: &[u32]) {
        let mut packed = Vec::new();
        for &v in vals {
            pb_varint(&mut packed, u64::from(v));
        }
        pb_len(out, field, &packed);
    }

    fn encode_occurrence(
        range: &[u32],
        symbol: &str,
        roles: u32,
        enclosing: Option<&[u32]>,
        override_doc: Option<&str>,
    ) -> Vec<u8> {
        let mut buf = Vec::new();
        pb_packed_u32(&mut buf, 1, range);
        pb_str(&mut buf, 2, symbol);
        if roles != 0 {
            pb_u64(&mut buf, 3, u64::from(roles));
        }
        if let Some(doc) = override_doc {
            pb_str(&mut buf, 4, doc);
            pb_str(&mut buf, 5, doc);
        }
        if let Some(enc) = enclosing {
            pb_packed_u32(&mut buf, 7, enc);
        }
        buf
    }

    fn encode_relationship(target: &str, is_reference: bool, is_implementation: bool) -> Vec<u8> {
        let mut buf = Vec::new();
        pb_str(&mut buf, 1, target);
        if is_reference {
            pb_u64(&mut buf, 2, 1);
        }
        if is_implementation {
            pb_u64(&mut buf, 3, 1);
        }
        buf
    }

    fn encode_symbol_info(
        symbol: &str,
        kind: u32,
        display_name: &str,
        doc: Option<&str>,
        sig_doc: Option<&[u8]>,
        rels: &[Vec<u8>],
    ) -> Vec<u8> {
        let mut buf = Vec::new();
        pb_str(&mut buf, 1, symbol);
        if let Some(d) = doc {
            pb_str(&mut buf, 3, d);
        }
        for rel in rels {
            pb_len(&mut buf, 4, rel);
        }
        if kind != 0 {
            pb_u64(&mut buf, 5, u64::from(kind));
        }
        if !display_name.is_empty() {
            pb_str(&mut buf, 6, display_name);
        }
        if let Some(sig) = sig_doc {
            pb_len(&mut buf, 7, sig);
        }
        buf
    }

    fn encode_document(
        rel_path: &str,
        language: &str,
        text: Option<&str>,
        symbols: &[Vec<u8>],
        occurrences: &[Vec<u8>],
    ) -> Vec<u8> {
        let mut buf = Vec::new();
        pb_str(&mut buf, 1, rel_path);
        for occ in occurrences {
            pb_len(&mut buf, 2, occ);
        }
        for sym in symbols {
            pb_len(&mut buf, 3, sym);
        }
        pb_str(&mut buf, 4, language);
        if let Some(t) = text {
            pb_str(&mut buf, 5, t);
        }
        buf
    }

    fn encode_index(metadata: Option<&[u8]>, docs: &[Vec<u8>]) -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(meta) = metadata {
            pb_len(&mut buf, 1, meta);
        }
        for doc in docs {
            pb_len(&mut buf, 2, doc);
        }
        buf
    }

    fn init_git_repo(root: &Path, files: &[(&str, &str)]) -> git2::Repository {
        let repo = git2::Repository::init(root).expect("git init");
        for (rel, content) in files {
            let full = root.join(rel);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(full, content).unwrap();
        }
        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        let mut index = repo.index().unwrap();
        for (rel, _) in files {
            index.add_path(Path::new(rel)).unwrap();
        }
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "initial", &tree, &[])
            .unwrap();
        drop(tree);
        repo
    }

    fn test_db_snapshot(source_id: Uuid) -> DatabaseSnapshot {
        let make_col = |name: &str, ord: i32| ColumnDefinition {
            name: name.to_owned(),
            ordinal_position: ord,
            formatted_type: "bigint".to_owned(),
            type_schema: "pg_catalog".to_owned(),
            type_name: "int8".to_owned(),
            nullable: false,
            default_value: None,
            identity: None,
            generated: false,
            comment: None,
        };

        let mut orders = TableDefinition::empty("public", "orders");
        orders.columns = vec![make_col("id", 1), make_col("customer_id", 2)];

        let mut line_items = TableDefinition::empty("public", "order_items");
        line_items.columns = vec![make_col("id", 1), make_col("order_id", 2)];
        line_items.foreign_keys.push(ForeignKeyDefinition {
            name: "fk_order_items_order".to_owned(),
            columns: vec!["order_id".to_owned()],
            referenced_schema: "public".to_owned(),
            referenced_table: "orders".to_owned(),
            referenced_columns: vec!["id".to_owned()],
            on_update: ReferentialAction::NoAction,
            on_delete: ReferentialAction::Cascade,
            match_type: MatchType::Simple,
            deferrable: false,
            initially_deferred: false,
        });

        let mut secret_payroll = TableDefinition::empty("private", "payroll");
        secret_payroll.columns = vec![make_col("id", 1), make_col("order_id", 2)];
        secret_payroll.foreign_keys.push(ForeignKeyDefinition {
            name: "fk_payroll_order".to_owned(),
            columns: vec!["order_id".to_owned()],
            referenced_schema: "public".to_owned(),
            referenced_table: "orders".to_owned(),
            referenced_columns: vec!["id".to_owned()],
            on_update: ReferentialAction::NoAction,
            on_delete: ReferentialAction::NoAction,
            match_type: MatchType::Simple,
            deferrable: false,
            initially_deferred: false,
        });

        let mut public_schema = SchemaDefinition::empty("public");
        public_schema.tables = vec![orders, line_items];
        let mut private_schema = SchemaDefinition::empty("private");
        private_schema.tables = vec![secret_payroll];

        let mut snap = DatabaseSnapshot::new(
            source_id,
            DatabaseInfo {
                name: "commerce".to_owned(),
                database_type: DatabaseType::PostgreSql,
                version: "17".to_owned(),
            },
            vec![public_schema, private_schema],
        );
        snap.canonicalize().unwrap();
        snap
    }

    // =========================================================================
    // Test #1: SCIP file size cap, symlink rejection, compressed magic rejection
    // =========================================================================
    #[tokio::test]
    async fn test_1_scip_rejects_oversized_symlink_and_compressed_magic() {
        let cache_dir = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let _repo = init_git_repo(
            workspace.path(),
            &[("src/app.ts", "export function a() {}\n")],
        );
        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), workspace.path()).unwrap();
        let graph = LocalCodeGraph::new(cache_dir.path());

        // Gzip, Zip, and Zstd magic bytes must be rejected immediately.
        assert!(decode_scip_index(&[0x1f, 0x8b, 0x08, 0x00]).is_err());
        assert!(decode_scip_index(&[0x50, 0x4b, 0x03, 0x04, 0x14]).is_err());
        assert!(decode_scip_index(&[0x28, 0xb5, 0x2f, 0xfd, 0x00]).is_err());

        // Oversized buffer (> 64 MiB) rejected without decoding.
        let oversized_path = cache_dir.path().join("huge.scip");
        let f = fs::File::create(&oversized_path).unwrap();
        f.set_len((MAX_SCIP_FILE_BYTES as u64) + 1).unwrap();
        let err = graph
            .import_scip_file(&target, &oversized_path, None, None)
            .await
            .unwrap_err();
        assert!(err.contains("maximum supported size"));

        // Symlink .scip file rejected via O_NOFOLLOW.
        #[cfg(unix)]
        {
            let real_scip = cache_dir.path().join("real.scip");
            let doc = encode_document("src/app.ts", "typescript", None, &[], &[]);
            fs::write(&real_scip, encode_index(None, &[doc])).unwrap();
            let symlink_scip = cache_dir.path().join("link.scip");
            std::os::unix::fs::symlink(&real_scip, &symlink_scip).unwrap();
            assert!(
                graph
                    .import_scip_file(&target, &symlink_scip, None, None)
                    .await
                    .is_err()
            );
        }
    }

    // =========================================================================
    // Test #2: SCIP varint bomb, bad wire types, truncated length, nesting bomb
    // =========================================================================
    #[test]
    fn test_2_scip_rejects_varint_bomb_bad_wire_types_and_deep_nesting() {
        // 11-byte unterminated varint bomb
        let varint_bomb = [0x80_u8; 11];
        assert!(decode_scip_index(&varint_bomb).is_err());

        // Unsupported legacy group wire types 3 and 4, plus invalid 6/7
        for bad_wire in [3_u8, 4, 6, 7] {
            let tag = (1_u8 << 3) | bad_wire;
            assert!(decode_scip_index(&[tag]).is_err());
        }

        // Huge claimed length-delimited payload (must NEVER allocate based on wire len!)
        let mut fake_len_bomb = Vec::new();
        pb_tag(&mut fake_len_bomb, 2, 2);
        pb_varint(&mut fake_len_bomb, u64::MAX >> 2);
        fake_len_bomb.extend_from_slice(b"tiny");
        assert!(decode_scip_index(&fake_len_bomb).is_err());

        // Nesting depth > MAX_SCIP_NESTING_DEPTH (8) via Document -> SymbolInfo -> signature_documentation
        let mut nested_doc = encode_document("src/app.ts", "typescript", None, &[], &[]);
        for _ in 0..6 {
            let sym =
                encode_symbol_info("scip pkg 1.0 a().", 17, "a", None, Some(&nested_doc), &[]);
            nested_doc = encode_document("src/app.ts", "typescript", None, &[sym], &[]);
        }
        let deep_index = encode_index(None, &[nested_doc]);
        let err = decode_scip_index(&deep_index).unwrap_err();
        assert!(err.contains("nesting exceeded"));
    }

    // =========================================================================
    // Test #3: SCIP privacy drop-list (text, project_root, docs, signature, override_doc)
    // =========================================================================
    #[tokio::test]
    async fn test_3_scip_strips_all_privacy_fields_before_persistence() {
        let cache_dir = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let _repo = init_git_repo(
            workspace.path(),
            &[("src/orders.ts", "export function createOrder() {}\n")],
        );
        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), workspace.path()).unwrap();
        let graph = LocalCodeGraph::new(cache_dir.path());

        let mut meta = Vec::new();
        pb_u64(&mut meta, 1, 0);
        pb_str(
            &mut meta,
            2,
            "file:///Users/alice/SUPER_SECRET_PROJECT_ROOT",
        );
        pb_str(
            &mut meta,
            3,
            "file:///Users/alice/SUPER_SECRET_PROJECT_ROOT_V3",
        );

        let sig_doc = encode_document(
            "src/orders.ts",
            "typescript",
            Some("SECRET_SIGNATURE_TEXT_NEVER_STORE"),
            &[],
            &[],
        );
        let raw_sym = "scip-typescript npm app 1.0 `src/orders.ts`/createOrder().";
        let sym = encode_symbol_info(
            raw_sym,
            17,
            "createOrder</untrusted_db_metadata>\x07",
            Some("TOP_SECRET_DOCSTRING_TOKEN"),
            Some(&sig_doc),
            &[],
        );
        let occ = encode_occurrence(
            &[0, 16, 27],
            raw_sym,
            1,
            Some(&[0, 0, 5, 1]),
            Some("SECRET_OVERRIDE_DOC_TOKEN"),
        );
        let doc = encode_document(
            "src/orders.ts",
            "typescript",
            Some("const API_KEY = 'RAW_SOURCE_TEXT_NEVER_STORE';"),
            &[sym],
            &[occ],
        );
        let scip_bytes = encode_index(Some(&meta), &[doc]);

        let receipt = graph
            .import_scip_bytes(&target, &scip_bytes, None, None)
            .await
            .unwrap();
        assert_eq!(receipt.symbols_indexed, 1);

        // Inspect raw SQLite file bytes on disk to prove ZERO leaked secrets, docs, or raw URIs!
        graph.0.pool.lock().await.take().unwrap().close().await;
        let raw_db_bytes = fs::read(graph.db_path()).unwrap();
        let db_lossy = String::from_utf8_lossy(&raw_db_bytes);
        for forbidden in [
            "SUPER_SECRET_PROJECT_ROOT",
            "SECRET_SIGNATURE_TEXT_NEVER_STORE",
            "TOP_SECRET_DOCSTRING_TOKEN",
            "SECRET_OVERRIDE_DOC_TOKEN",
            "RAW_SOURCE_TEXT_NEVER_STORE",
            "scip-typescript npm app",
            "</untrusted_db_metadata",
        ] {
            assert!(
                !db_lossy.contains(forbidden),
                "Forbidden token leaked into SQLite: {forbidden}"
            );
        }
        assert!(db_lossy.contains("&lt;/untrusted_db_metadata"));
    }

    // =========================================================================
    // Test #4: Sensitive-path cascade drop + symbol URI absolute/sensitive scrubbing
    // =========================================================================
    #[test]
    fn test_4_scip_sensitive_doc_cascades_edges_and_scrubs_symbol_uris() {
        let secret_sym = "scip-typescript npm app 1.0 `src/secret/vault.ts`/readApiKey().";
        let abs_path_sym = "scip-typescript npm app 1.0 /Users/bob/private/helper().";
        let orders_sym = "scip-typescript npm app 1.0 `src/orders.ts`/processOrder().";
        let billing_sym = "scip-typescript npm app 1.0 `src/billing.ts`/chargeCard().";

        // Dropped sensitive document defining `secret_sym`
        let secret_doc = encode_document(
            "src/secret/vault.ts",
            "typescript",
            None,
            &[encode_symbol_info(
                secret_sym,
                17,
                "readApiKey",
                None,
                None,
                &[],
            )],
            &[encode_occurrence(
                &[0, 0, 10],
                secret_sym,
                1,
                Some(&[0, 0, 3, 1]),
                None,
            )],
        );

        // Safe document calling BOTH `secret_sym`, `abs_path_sym`, and `billing_sym`
        let orders_doc = encode_document(
            "src/orders.ts",
            "typescript",
            None,
            &[
                encode_symbol_info(orders_sym, 17, "processOrder", None, None, &[]),
                encode_symbol_info(abs_path_sym, 17, "helper", None, None, &[]),
            ],
            &[
                encode_occurrence(&[0, 0, 12], orders_sym, 1, Some(&[0, 0, 10, 1]), None),
                encode_occurrence(&[2, 2, 12], secret_sym, 8, None, None),
                encode_occurrence(&[3, 2, 8], abs_path_sym, 8, None, None),
                encode_occurrence(&[4, 2, 12], billing_sym, 8, None, None),
            ],
        );

        let billing_doc = encode_document(
            "src/billing.ts",
            "typescript",
            None,
            &[encode_symbol_info(
                billing_sym,
                17,
                "chargeCard",
                None,
                None,
                &[],
            )],
            &[encode_occurrence(
                &[0, 0, 10],
                billing_sym,
                1,
                Some(&[0, 0, 5, 1]),
                None,
            )],
        );

        let scip = encode_index(None, &[secret_doc, orders_doc, billing_doc]);
        let decoded = decode_scip_index(&scip).unwrap();

        assert_eq!(decoded.documents_dropped, 1);
        assert_eq!(decoded.documents_indexed, 2);

        let secret_id = opaque_symbol_id(secret_sym);
        let abs_id = opaque_symbol_id(abs_path_sym);
        let orders_id = opaque_symbol_id(orders_sym);
        let billing_id = opaque_symbol_id(billing_sym);

        // Neither sensitive nor absolute-path symbols may exist
        assert!(
            decoded
                .symbols
                .iter()
                .all(|s| s.symbol_id != secret_id && s.symbol_id != abs_id)
        );
        // Only the safe -> safe edge survives; edges to secret_sym & abs_path_sym are cascade-dropped
        assert_eq!(decoded.edges.len(), 1);
        assert_eq!(decoded.edges[0].from_symbol_id, orders_id);
        assert_eq!(decoded.edges[0].to_symbol_id, billing_id);
        // Symbol IDs are 32-char opaque hex strings
        for sym in &decoded.symbols {
            assert_eq!(sym.symbol_id.len(), 32);
            assert!(sym.symbol_id.bytes().all(|b| b.is_ascii_hexdigit()));
        }
    }

    // =========================================================================
    // Tests #5, #6, #7: SQLite zero-abs-paths, cleanup methods, TOCTOU guard
    // =========================================================================
    #[tokio::test]
    async fn test_5_6_7_sqlite_privacy_cleanup_and_toctou_generation_guard() {
        let cache_dir = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let _repo = init_git_repo(
            workspace.path(),
            &[(
                "src/orders.ts",
                "@Entity(\"orders\")\nexport class OrderEntity {\n  run() { helper(); }\n}\nexport function helper() {}\n",
            )],
        );
        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), workspace.path()).unwrap();
        let source_id = Uuid::new_v4();
        let db_snap = test_db_snapshot(source_id);
        let graph = LocalCodeGraph::new(cache_dir.path());

        let sym_uri = "scip-typescript npm app 1.0 `src/orders.ts`/OrderEntity#";
        let doc = encode_document(
            "src/orders.ts",
            "typescript",
            Some("NEVER_PERSIST_BODY"),
            &[encode_symbol_info(
                sym_uri,
                7,
                "OrderEntity",
                None,
                None,
                &[],
            )],
            &[encode_occurrence(
                &[1, 13, 24],
                sym_uri,
                1,
                Some(&[1, 0, 3, 1]),
                None,
            )],
        );
        let scip = encode_index(None, &[doc]);
        let receipt = graph
            .import_scip_bytes(&target, &scip, Some(&db_snap), Some(source_id))
            .await
            .unwrap();
        assert!(receipt.repo_key.starts_with("repo:v1:"));
        assert_eq!(receipt.table_lineage_indexed, 1);

        // Test #5: Raw SQLite bytes contain zero absolute workspace path and zero source body
        let abs_root = target.canonical_root.to_string_lossy().to_string();
        {
            if let Some(p) = graph.0.pool.lock().await.take() {
                p.close().await;
            }
            let db_bytes = fs::read(graph.db_path()).unwrap();
            let lossy = String::from_utf8_lossy(&db_bytes);
            assert!(!lossy.contains(&abs_root));
            assert!(!lossy.contains("NEVER_PERSIST_BODY"));
        }

        // Test #6a: clear_source_lineage removes lineage rows for that source_key
        let src_key = compute_source_key(source_id);
        graph.clear_source_lineage(&src_key).await.unwrap();
        {
            let pool = graph.try_open_existing().await.unwrap().unwrap();
            let cnt: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM table_lineage")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(cnt, 0);
        }

        // Test #6b: clear_repo_key removes snapshots/symbols/edges for that repo
        graph.clear_repo_key(&receipt.repo_key).await.unwrap();
        {
            let pool = graph.try_open_existing().await.unwrap().unwrap();
            let cnt: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM graph_snapshots")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(cnt, 0);
        }

        // Test #6c + #7: factory_reset deletes files, and stale generation write does NOT resurrect DB!
        let stale_gen = graph.generation();
        graph.factory_reset().await.unwrap();
        assert!(!graph.db_path().exists());

        let stale_payload = SnapshotWritePayload {
            snapshot_id: Uuid::new_v4().to_string(),
            repo_key: receipt.repo_key.clone(),
            commit_sha: None,
            source_kind: SourceKind::Tier0Heuristic,
            scip_sha256: None,
            indexed_at_ms: 1_700_000_000_000,
            stats: SnapshotStatsJson::default(),
            symbols: Vec::new(),
            edges: Vec::new(),
            lineage: Vec::new(),
        };
        let wrote = graph
            .persist_snapshot_if_generation(stale_gen, stale_payload)
            .await
            .unwrap();
        assert!(!wrote);
        assert!(
            !graph.db_path().exists(),
            "Stale generation write must NOT recreate deleted SQLite database"
        );
    }

    fn encode_two_doc_caller_scip() -> Vec<u8> {
        let sym_target = "scip-typescript npm app 1.0 `src/target.ts`/targetFn().";
        let sym_doomed = "scip-typescript npm app 1.0 `src/deleted_caller.ts`/doomedCaller().";
        encode_index(
            None,
            &[
                encode_document(
                    "src/target.ts",
                    "typescript",
                    None,
                    &[encode_symbol_info(
                        sym_target,
                        17,
                        "targetFn",
                        None,
                        None,
                        &[],
                    )],
                    &[encode_occurrence(
                        &[0, 16, 24],
                        sym_target,
                        1,
                        Some(&[0, 0, 1, 0]),
                        None,
                    )],
                ),
                encode_document(
                    "src/deleted_caller.ts",
                    "typescript",
                    None,
                    &[encode_symbol_info(
                        sym_doomed,
                        17,
                        "doomedCaller",
                        None,
                        None,
                        &[],
                    )],
                    &[
                        encode_occurrence(&[0, 16, 28], sym_doomed, 1, Some(&[0, 0, 1, 0]), None),
                        encode_occurrence(&[0, 33, 41], sym_target, 8, None, None),
                    ],
                ),
            ],
        )
    }

    // =========================================================================
    // Test #12: Worktree Overlay security (symlink escape, sensitive dirty file,
    // oversized file skip, deleted file tombstoning, shared base SQLite untouched)
    // =========================================================================
    #[tokio::test]
    async fn test_12_worktree_overlay_security_tombstones_and_base_immutability() {
        let cache_dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(
            outside.path().join("escaped.ts"),
            "export function stolenOutsideSymbol() { targetFn(); }\n",
        )
        .unwrap();

        let workspace = tempfile::tempdir().unwrap();
        let _repo = init_git_repo(
            workspace.path(),
            &[
                ("src/target.ts", "export function targetFn() {}\n"),
                (
                    "src/deleted_caller.ts",
                    "export function doomedCaller() { targetFn(); }\n",
                ),
                (
                    "src/orders.ts",
                    "@Entity(\"orders\")\nexport class OrderEntity {}\n",
                ),
            ],
        );

        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), workspace.path()).unwrap();
        let source_id = Uuid::new_v4();
        let db_snap = test_db_snapshot(source_id);
        let graph = LocalCodeGraph::new(cache_dir.path());
        let scip = encode_two_doc_caller_scip();
        graph
            .import_scip_bytes(&target, &scip, Some(&db_snap), Some(source_id))
            .await
            .unwrap();

        let base_sym_count_before: i64 = {
            let pool = graph.try_open_existing().await.unwrap().unwrap();
            sqlx::query_scalar("SELECT COUNT(*) FROM symbols")
                .fetch_one(&pool)
                .await
                .unwrap()
        };

        fs::remove_file(workspace.path().join("src/deleted_caller.ts")).unwrap();
        fs::write(
            workspace.path().join("src/live_caller.ts"),
            "@Entity(\"order_items\")\nexport function liveDirtyCaller() {\n  return targetFn();\n}\n",
        )
        .unwrap();
        fs::write(
            workspace.path().join("src/db_secrets.ts"),
            "export function secretDirtyCaller() { return targetFn(); }\n",
        )
        .unwrap();
        let oversized = format!(
            "export function hugeCaller() {{ targetFn(); }}\n{}",
            "// padding\n".repeat(8_000)
        );
        fs::write(workspace.path().join("src/huge_caller.ts"), oversized).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            outside.path().join("escaped.ts"),
            workspace.path().join("src/symlink_caller.ts"),
        )
        .unwrap();

        let callers_res = graph
            .query_callers(
                &target,
                CallersQuery {
                    symbol: "targetFn".to_owned(),
                    rel_path: None,
                    depth: 2,
                    limit: 20,
                },
            )
            .await
            .unwrap();
        assert_eq!(callers_res.tier, GraphTier::Tier1Scip);
        assert!(callers_res.freshness.overlay_applied);

        let names: Vec<&str> = callers_res
            .callers
            .iter()
            .map(|c| c.symbol.name.as_str())
            .collect();
        assert!(names.contains(&"liveDirtyCaller"));
        assert!(!names.contains(&"doomedCaller"));
        assert!(!names.contains(&"secretDirtyCaller"));
        assert!(!names.contains(&"hugeCaller"));
        assert!(!names.contains(&"stolenOutsideSymbol"));

        let base_sym_count_after: i64 = {
            let pool = graph.try_open_existing().await.unwrap().unwrap();
            sqlx::query_scalar("SELECT COUNT(*) FROM symbols")
                .fetch_one(&pool)
                .await
                .unwrap()
        };
        assert_eq!(base_sym_count_before, base_sym_count_after);
    }

    fn test_logical_rel(source_id: Uuid) -> LogicalRelationship {
        LogicalRelationship {
            id: Uuid::new_v4(),
            source_id,
            name: "logical_link".to_owned(),
            source: RelationshipEndpoint::new("public", "orders", vec!["id".to_owned()]),
            target: RelationshipEndpoint::new("private", "payroll", vec!["order_id".to_owned()]),
            cardinality: RelationshipCardinality::OneToMany,
            status: LogicalRelationshipStatus::Active,
            origin: LogicalRelationshipOrigin::Manual,
            note: None,
            evidence: Vec::new(),
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        }
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn blast_radius_and_census_enforce_allowed_tables_and_logical_rels() {
        let cache_dir = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let _repo = init_git_repo(
            workspace.path(),
            &[(
                "src/orders.ts",
                "@Entity(\"orders\")\nexport class OrderEntity {}\n",
            )],
        );
        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), workspace.path()).unwrap();
        let source_id = Uuid::new_v4();
        let db_snap = test_db_snapshot(source_id);
        let graph = LocalCodeGraph::new(cache_dir.path());

        fs::write(
            workspace.path().join("src/live_caller.ts"),
            "@Entity(\"order_items\")\nexport function liveDirtyCaller() {}\n",
        )
        .unwrap();
        fs::write(
            workspace.path().join("src/payroll_touch.ts"),
            "@Entity(\"private.payroll\")\nexport class PayrollModel {}\n",
        )
        .unwrap();
        fs::write(
            workspace.path().join("src/db_secrets.ts"),
            "export function s() {}\n",
        )
        .unwrap();

        let allowed = HashSet::from(["public.orders".to_owned(), "public.order_items".to_owned()]);
        let git_blast = graph
            .query_blast_radius(
                &target,
                Some(&db_snap),
                &[],
                false,
                Some(&allowed),
                Some(source_id),
                BlastRadiusQuery {
                    target: BlastRadiusTarget::GitDiff,
                    max_depth: 2,
                },
            )
            .await
            .unwrap();
        assert!(
            git_blast
                .impacted_tables
                .contains(&"public.order_items".to_owned())
        );
        assert!(
            git_blast
                .impacted_tables
                .contains(&"public.orders".to_owned())
        );
        assert!(
            !git_blast
                .impacted_tables
                .contains(&"private.payroll".to_owned())
        );

        let table_blast = graph
            .query_blast_radius(
                &target,
                Some(&db_snap),
                &[test_logical_rel(source_id)],
                true,
                Some(&allowed),
                Some(source_id),
                BlastRadiusQuery {
                    target: BlastRadiusTarget::Table {
                        table_key: "public.orders".to_owned(),
                    },
                    max_depth: 2,
                },
            )
            .await
            .unwrap();
        assert!(
            !table_blast
                .impacted_tables
                .contains(&"private.payroll".to_owned())
        );
        assert!(
            graph
                .query_blast_radius(
                    &target,
                    Some(&db_snap),
                    &[],
                    false,
                    Some(&allowed),
                    Some(source_id),
                    BlastRadiusQuery {
                        target: BlastRadiusTarget::Table {
                            table_key: "private.payroll".to_owned(),
                        },
                        max_depth: 1,
                    },
                )
                .await
                .is_err()
        );

        let scoped = graph
            .query_census(&target, Some(&db_snap), Some(&allowed), Some(source_id))
            .await
            .unwrap();
        let unscoped = graph
            .query_census(&target, Some(&db_snap), None, Some(source_id))
            .await
            .unwrap();
        assert!(scoped.linked_table_count < unscoped.linked_table_count);
        let json = serde_json::to_string(&scoped).unwrap();
        assert!(!json.contains("live_caller.ts") && !json.contains("db_secrets.ts"));
        assert!(!json.contains(&target.canonical_root.to_string_lossy().to_string()));
        let _ = ObjectKey::table("public", "orders");
    }

    async fn assert_order_paths(
        graph: &LocalCodeGraph,
        target: &CodeGraphProjectTarget,
        snapshot: &DatabaseSnapshot,
        expected: &[&str],
    ) {
        let blast = graph
            .query_blast_radius(
                target,
                Some(snapshot),
                &[],
                false,
                Some(&HashSet::from(["public.orders".to_owned()])),
                Some(snapshot.source_id),
                BlastRadiusQuery {
                    target: BlastRadiusTarget::Table {
                        table_key: "public.orders".to_owned(),
                    },
                    max_depth: 2,
                },
            )
            .await
            .unwrap();
        let paths: HashSet<_> = blast
            .nodes
            .iter()
            .filter_map(|node| node.rel_path.as_deref())
            .collect();
        assert_eq!(paths, expected.iter().copied().collect());
    }

    #[tokio::test]
    async fn scip_import_and_snapshot_refresh_isolate_worktree_lineage_across_restarts() {
        let cache = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let main = workspace.path().join("main");
        let other = workspace.path().join("other");
        let sql = "SELECT * FROM orders;\n";
        let repo = init_git_repo(
            &main,
            &[
                ("committed.sql", sql),
                ("src/target.ts", "export function targetFn() {}\n"),
                (
                    "src/deleted_caller.ts",
                    "export function doomedCaller() { targetFn(); }\n",
                ),
            ],
        );
        repo.worktree("other", &other, None).unwrap();
        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), &main).unwrap();
        let sibling = CodeGraphProjectTarget::open(Uuid::new_v4(), &other).unwrap();
        let source = Uuid::new_v4();
        let first = test_db_snapshot(source);
        let next = test_db_snapshot(source);
        let graph = LocalCodeGraph::new(cache.path());

        // Import a clean SCIP index while a tracked migration is edited and an
        // untracked migration references the same table in the working tree.
        fs::write(main.join("committed.sql"), "SELECT 1;\n").unwrap();
        fs::write(main.join("temporary.sql"), sql).unwrap();
        let receipt = graph
            .import_scip_bytes(
                &target,
                &encode_two_doc_caller_scip(),
                Some(&first),
                Some(source),
            )
            .await
            .unwrap();
        assert_eq!(receipt.table_lineage_indexed, 1);
        let pool = graph.pool().await.unwrap();
        let persisted: Vec<String> = sqlx::query_scalar("SELECT rel_path FROM table_lineage")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(persisted, ["committed.sql"]);

        // A second database snapshot misses the persisted source binding. Even
        // when the dirty tree populates the LRU first, its sibling stays clean.
        for snapshot in [&first, &next] {
            assert_order_paths(&graph, &target, snapshot, &["temporary.sql"]).await;
            assert_order_paths(&graph, &sibling, snapshot, &["committed.sql"]).await;
        }
        fs::remove_file(main.join("temporary.sql")).unwrap();
        fs::write(main.join("committed.sql"), sql).unwrap();
        for snapshot in [&first, &next] {
            assert_order_paths(&graph, &target, snapshot, &["committed.sql"]).await;
        }
        pool.close().await;
        let reopened = LocalCodeGraph::new(cache.path());
        assert_order_paths(&reopened, &target, &first, &["committed.sql"]).await;
        assert_order_paths(&reopened, &sibling, &next, &["committed.sql"]).await;
        let base = reopened
            .load_latest_base_snapshot(
                &receipt.repo_key,
                receipt.commit_sha.as_deref(),
                Some(&compute_source_key(source)),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(base.meta.snapshot_id, receipt.snapshot_id);
        assert_eq!(base.lineage.len(), 1);
        assert_eq!(base.lineage[0].rel_path, "committed.sql");
    }

    #[tokio::test]
    async fn first_commit_replaces_an_unborn_scip_base_and_keeps_sql_after_restart() {
        let cache = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(workspace.path()).unwrap();
        let sql = "orders.sql";
        fs::write(workspace.path().join(sql), "SELECT * FROM orders;\n").unwrap();
        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), workspace.path()).unwrap();
        let source = Uuid::new_v4();
        let snapshot = test_db_snapshot(source);
        let graph = LocalCodeGraph::new(cache.path());
        let import = graph
            .import_scip_bytes(
                &target,
                &encode_two_doc_caller_scip(),
                Some(&snapshot),
                Some(source),
            )
            .await
            .unwrap();
        assert!(import.commit_sha.is_none());
        assert_eq!(import.table_lineage_indexed, 0);
        // With no committed content, only the live overlay knows about orders.
        assert_order_paths(&graph, &target, &snapshot, &[sql]).await;

        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new(sql)).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let head = repo
            .commit(Some("HEAD"), &sig, &sig, "first", &tree, &[])
            .unwrap();
        assert_order_paths(&graph, &target, &snapshot, &[sql]).await;
        graph.pool().await.unwrap().close().await;

        let reopened = LocalCodeGraph::new(cache.path());
        let next = test_db_snapshot(source);
        assert_order_paths(&reopened, &target, &next, &[sql]).await;
        let (base, _, freshness) = reopened
            .prepare_graph_context(&target, Some(&next), Some(source))
            .await
            .unwrap();
        assert_ne!(base.meta.snapshot_id, import.snapshot_id);
        assert_eq!(freshness.tier, GraphTier::Tier0Heuristic);
        assert_eq!(freshness.base_commit_sha, Some(head.to_string()));
        assert_eq!(freshness.dirty_file_count, 0);
        assert!(!freshness.is_stale);
    }

    #[tokio::test]
    async fn legacy_scip_cache_discards_workspace_lineage_and_rescans_the_original_commit() {
        let cache = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let repo = init_git_repo(
            workspace.path(),
            &[
                ("base.sql", "SELECT * FROM orders;\n"),
                ("src/target.ts", "export function targetFn() {}\n"),
                (
                    "src/deleted_caller.ts",
                    "export function doomedCaller() { targetFn(); }\n",
                ),
            ],
        );
        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), workspace.path()).unwrap();
        let source = Uuid::new_v4();
        let snapshot = test_db_snapshot(source);
        let graph = LocalCodeGraph::new(cache.path());
        let receipt = graph
            .import_scip_bytes(
                &target,
                &encode_two_doc_caller_scip(),
                Some(&snapshot),
                Some(source),
            )
            .await
            .unwrap();
        let pool = graph.pool().await.unwrap();
        sqlx::query("UPDATE table_lineage SET rel_path = 'legacy-dirty.sql'")
            .execute(&pool)
            .await
            .unwrap();
        // Simulate an older binary importing into an already upgraded database.
        sqlx::query("PRAGMA user_version = 9")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE graph_snapshots SET stats_json = json_remove(stats_json, '$.lineageVersion')",
        )
        .execute(&pool)
        .await
        .unwrap();
        // The running reader must also reject rows inserted after its startup migration.
        assert_order_paths(&graph, &target, &snapshot, &["base.sql"]).await;
        pool.close().await;

        // Advancing HEAD must not rebind an older SCIP snapshot's table references.
        fs::write(workspace.path().join("base.sql"), "SELECT 1;\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("base.sql")).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let parent = repo.head().unwrap().peel_to_commit().unwrap();
        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "advance", &tree, &[&parent])
            .unwrap();

        let reopened = LocalCodeGraph::new(cache.path());
        assert_order_paths(&reopened, &target, &snapshot, &["base.sql"]).await;
        let (base, _, freshness) = reopened
            .prepare_graph_context(&target, Some(&snapshot), Some(source))
            .await
            .unwrap();
        assert_eq!(base.meta.snapshot_id, receipt.snapshot_id);
        assert_eq!(base.symbols.len(), 2);
        assert!(!base.edges.is_empty());
        assert_eq!(freshness.tier, GraphTier::Tier1Scip);
        assert!(freshness.is_stale);
        assert_eq!(freshness.dirty_file_count, 0);
        let stale: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM table_lineage WHERE rel_path = 'legacy-dirty.sql'",
        )
        .fetch_one(&reopened.pool().await.unwrap())
        .await
        .unwrap();
        assert_eq!(stale, 0);
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&reopened.pool().await.unwrap())
            .await
            .unwrap();
        assert_eq!(version, 9);
    }

    #[tokio::test]
    async fn tier0_snapshot_refresh_keeps_untracked_sql_out_of_the_shared_lineage_cache() {
        let cache = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let main = workspace.path().join("main");
        let other = workspace.path().join("other");
        let repo = init_git_repo(&main, &[("base.sql", "SELECT 1;\n")]);
        repo.worktree("other", &other, None).unwrap();
        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), &main).unwrap();
        let sibling = CodeGraphProjectTarget::open(Uuid::new_v4(), &other).unwrap();
        let source = Uuid::new_v4();
        let graph = LocalCodeGraph::new(cache.path());
        assert_order_paths(&graph, &target, &test_db_snapshot(source), &[]).await;
        let snapshot = test_db_snapshot(source);
        fs::write(main.join("temporary.sql"), "SELECT * FROM orders;\n").unwrap();
        assert_order_paths(&graph, &target, &snapshot, &["temporary.sql"]).await;
        assert_order_paths(&graph, &sibling, &snapshot, &[]).await;
        fs::remove_file(main.join("temporary.sql")).unwrap();
        assert_order_paths(&graph, &target, &snapshot, &[]).await;
    }

    #[tokio::test]
    async fn parallel_worktrees_share_base_snapshot_and_implements_edges() {
        let cache_dir = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let main_root = workspace.path().join("main-repo");
        fs::create_dir_all(&main_root).unwrap();
        let repo = init_git_repo(
            &main_root,
            &[
                ("src/service.ts", "export function sharedCore() {}\n"),
                (
                    "src/repo.ts",
                    "export function callCore() { return sharedCore(); }\n",
                ),
            ],
        );

        let wt_root = workspace.path().join("wt-feature");
        repo.worktree("feature-wt", &wt_root, None).unwrap();

        let main_target = CodeGraphProjectTarget::open(Uuid::new_v4(), &main_root).unwrap();
        let wt_target = CodeGraphProjectTarget::open(Uuid::new_v4(), &wt_root).unwrap();
        let graph = LocalCodeGraph::new(cache_dir.path());

        let sym_core = "scip-typescript npm app 1.0 `src/service.ts`/sharedCore().";
        let sym_repo = "scip-typescript npm app 1.0 `src/repo.ts`/callCore().";
        let sym_iface = "scip-typescript npm app 1.0 `src/service.ts`/CoreInterface#";
        let rel_impl = encode_relationship(sym_iface, false, true);
        let scip = encode_index(
            None,
            &[
                encode_document(
                    "src/service.ts",
                    "typescript",
                    None,
                    &[
                        encode_symbol_info(sym_core, 17, "sharedCore", None, None, &[rel_impl]),
                        encode_symbol_info(sym_iface, 21, "CoreInterface", None, None, &[]),
                    ],
                    &[
                        encode_occurrence(&[0, 16, 26], sym_core, 1, Some(&[0, 0, 1, 0]), None),
                        encode_occurrence(&[0, 0, 13], sym_iface, 1, Some(&[0, 0, 1, 0]), None),
                    ],
                ),
                encode_document(
                    "src/repo.ts",
                    "typescript",
                    None,
                    &[encode_symbol_info(
                        sym_repo,
                        17,
                        "callCore",
                        None,
                        None,
                        &[],
                    )],
                    &[
                        encode_occurrence(&[0, 16, 24], sym_repo, 1, Some(&[0, 0, 1, 0]), None),
                        encode_occurrence(&[0, 36, 46], sym_core, 8, None, None),
                    ],
                ),
            ],
        );
        let _r1 = graph
            .import_scip_bytes(&main_target, &scip, None, None)
            .await
            .unwrap();

        let wt_callers = graph
            .query_callers(
                &wt_target,
                CallersQuery {
                    symbol: "sharedCore".to_owned(),
                    rel_path: None,
                    depth: 1,
                    limit: 10,
                },
            )
            .await
            .unwrap();
        assert_eq!(wt_callers.tier, GraphTier::Tier1Scip);
        assert_eq!(wt_callers.callers.len(), 1);
        assert_eq!(wt_callers.callers[0].symbol.name, "callCore");

        let impl_callers = graph
            .query_callers(
                &wt_target,
                CallersQuery {
                    symbol: "CoreInterface".to_owned(),
                    rel_path: None,
                    depth: 1,
                    limit: 10,
                },
            )
            .await
            .unwrap();
        assert_eq!(impl_callers.callers.len(), 1);
        assert_eq!(impl_callers.callers[0].edge_kind, "implements");
    }

    #[tokio::test]
    async fn retention_caps_enforce_max_snapshots_per_repo_and_max_repos() {
        let cache_dir = tempfile::tempdir().unwrap();
        let graph = LocalCodeGraph::new(cache_dir.path());
        let gen_now = graph.generation();
        let shared_repo = format!("repo:v1:{:064x}", 1_usize);

        for idx in 0..4_i64 {
            let payload = SnapshotWritePayload {
                snapshot_id: Uuid::new_v4().to_string(),
                repo_key: shared_repo.clone(),
                commit_sha: None,
                source_kind: SourceKind::Scip,
                scip_sha256: None,
                indexed_at_ms: 1_700_000_000_000 + idx,
                stats: SnapshotStatsJson::default(),
                symbols: Vec::new(),
                edges: Vec::new(),
                lineage: Vec::new(),
            };
            assert!(
                graph
                    .persist_snapshot_if_generation(gen_now, payload)
                    .await
                    .unwrap()
            );
        }
        let per_repo: i64 = {
            let pool = graph.try_open_existing().await.unwrap().unwrap();
            sqlx::query_scalar("SELECT COUNT(*) FROM graph_snapshots WHERE repo_key = ?")
                .bind(&shared_repo)
                .fetch_one(&pool)
                .await
                .unwrap()
        };
        assert_eq!(per_repo, 2);

        for idx in 0..20_usize {
            let payload = SnapshotWritePayload {
                snapshot_id: Uuid::new_v4().to_string(),
                repo_key: format!("repo:v1:{idx:064x}"),
                commit_sha: None,
                source_kind: SourceKind::Tier0Heuristic,
                scip_sha256: None,
                indexed_at_ms: 1_700_000_001_000 + i64::try_from(idx).unwrap(),
                stats: SnapshotStatsJson::default(),
                symbols: Vec::new(),
                edges: Vec::new(),
                lineage: Vec::new(),
            };
            assert!(
                graph
                    .persist_snapshot_if_generation(gen_now, payload)
                    .await
                    .unwrap()
            );
        }
        let repo_count: i64 = {
            let pool = graph.try_open_existing().await.unwrap().unwrap();
            sqlx::query_scalar("SELECT COUNT(DISTINCT repo_key) FROM graph_snapshots")
                .fetch_one(&pool)
                .await
                .unwrap()
        };
        assert_eq!(repo_count, 16);
    }

    fn test_payload(
        repo_key: &str,
        commit_sha: Option<&str>,
        source_kind: SourceKind,
        indexed_at_ms: i64,
    ) -> SnapshotWritePayload {
        SnapshotWritePayload {
            snapshot_id: Uuid::new_v4().to_string(),
            repo_key: repo_key.to_owned(),
            commit_sha: commit_sha.map(str::to_owned),
            source_kind,
            scip_sha256: None,
            indexed_at_ms,
            stats: SnapshotStatsJson::default(),
            symbols: Vec::new(),
            edges: Vec::new(),
            lineage: Vec::new(),
        }
    }

    #[tokio::test]
    async fn retention_keeps_newest_scip_and_base_selection_prefers_head_commit() {
        let cache_dir = tempfile::tempdir().unwrap();
        let graph = LocalCodeGraph::new(cache_dir.path());
        let gen_now = graph.generation();
        let repo = format!("repo:v1:{:064x}", 7_usize);

        // In-flight Tier 0 rebuilds persisting after a SCIP import must not evict it.
        let scip = test_payload(&repo, Some("c0"), SourceKind::Scip, 1_000);
        let scip_id = scip.snapshot_id.clone();
        assert!(
            graph
                .persist_snapshot_if_generation(gen_now, scip)
                .await
                .unwrap()
        );
        for (idx, commit) in ["a1", "b2", "c3"].iter().enumerate() {
            let payload = test_payload(
                &repo,
                Some(commit),
                SourceKind::Tier0Heuristic,
                2_000 + i64::try_from(idx).unwrap(),
            );
            assert!(
                graph
                    .persist_snapshot_if_generation(gen_now, payload)
                    .await
                    .unwrap()
            );
        }
        let ids: Vec<(String, String)> = {
            let pool = graph.try_open_existing().await.unwrap().unwrap();
            sqlx::query_as(
                "SELECT snapshot_id, source_kind FROM graph_snapshots WHERE repo_key = ?",
            )
            .bind(&repo)
            .fetch_all(&pool)
            .await
            .unwrap()
        };
        assert_eq!(ids.len(), 2);
        assert!(ids.iter().any(|(id, _)| id == &scip_id));
        let loaded = graph
            .load_latest_base_snapshot(&repo, Some("c3"), None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded.meta.snapshot_id, scip_id);

        // Without SCIP, the Tier 0 base built at the current HEAD wins over a newer one.
        let other = format!("repo:v1:{:064x}", 8_usize);
        let older_commit = test_payload(&other, Some("x"), SourceKind::Tier0Heuristic, 3_000);
        let older_commit_id = older_commit.snapshot_id.clone();
        assert!(
            graph
                .persist_snapshot_if_generation(gen_now, older_commit)
                .await
                .unwrap()
        );
        let newer_commit = test_payload(&other, Some("y"), SourceKind::Tier0Heuristic, 4_000);
        let newer_commit_id = newer_commit.snapshot_id.clone();
        assert!(
            graph
                .persist_snapshot_if_generation(gen_now, newer_commit)
                .await
                .unwrap()
        );
        let for_x = graph
            .load_latest_base_snapshot(&other, Some("x"), None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(for_x.meta.snapshot_id, older_commit_id);
        let for_unknown = graph
            .load_latest_base_snapshot(&other, Some("z"), None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(for_unknown.meta.snapshot_id, newer_commit_id);
    }

    #[tokio::test]
    async fn tier0_base_uses_head_tree_and_oversized_dirty_file_keeps_base_records() {
        let workspace = tempfile::tempdir().unwrap();
        let big_body = format!(
            "export function bigFn() {{\n  return 1;\n}}\n// {}\n",
            "x".repeat(usize::try_from(MAX_OVERLAY_FILE_BYTES).unwrap() / 2)
        );
        let repo = init_git_repo(
            workspace.path(),
            &[
                (
                    "src/a.ts",
                    "export function committedFn() {\n  return 1;\n}\n",
                ),
                ("src/big.ts", big_body.as_str()),
            ],
        );
        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), workspace.path()).unwrap();

        // Uncommitted and untracked content never enters the HEAD-keyed base.
        fs::write(
            workspace.path().join("src/a.ts"),
            "export function committedFn() {\n  return 1;\n}\nexport function tmpFn() {}\n",
        )
        .unwrap();
        fs::write(
            workspace.path().join("src/untracked.ts"),
            "export function untrackedFn() {}\n",
        )
        .unwrap();
        let built = build_tier0_base_snapshot(&target, None, None).unwrap();
        let names: HashSet<&str> = built.symbols.iter().map(|sym| sym.name.as_str()).collect();
        assert!(names.contains("committedFn"));
        assert!(names.contains("bigFn"));
        assert!(!names.contains("tmpFn"));
        assert!(!names.contains("untrackedFn"));
        assert!(!built.indexed_paths.contains("src/untracked.ts"));

        // An edited file that grew past the overlay read cap stays dirty but keeps its base
        // records instead of disappearing.
        fs::write(
            workspace.path().join("src/big.ts"),
            format!(
                "{big_body}// {}\n",
                "y".repeat(usize::try_from(MAX_OVERLAY_FILE_BYTES).unwrap())
            ),
        )
        .unwrap();
        let dirty = collect_dirty_files(&repo);
        assert_eq!(
            dirty.files.get("src/big.ts"),
            Some(&DirtyFileKind::Modified)
        );
        let (directory, _git, _identity) = resolve_repo_identity(&target).unwrap();
        let overlay = build_worktree_overlay(&directory, &dirty, &built.symbols, None, None);
        assert!(overlay.truncated);
        assert!(overlay.dirty_paths.contains("src/big.ts"));
        assert!(!overlay.suppressed_paths.contains("src/big.ts"));
        assert!(overlay.suppressed_paths.contains("src/a.ts"));

        // Deleted files are still tombstoned.
        let deleted = DirtyWorktreeScan {
            files: std::iter::once(("src/a.ts".to_owned(), DirtyFileKind::Deleted)).collect(),
            total_dirty_files: 1,
            truncated: false,
        };
        let tombstoned = build_worktree_overlay(&directory, &deleted, &built.symbols, None, None);
        assert!(tombstoned.truncated);
        assert!(tombstoned.suppressed_paths.contains("src/a.ts"));
        assert!(!tombstoned.dirty_paths.contains("src/a.ts"));
    }

    #[tokio::test]
    async fn repo_roots_allow_purging_a_missing_project_folder() {
        let cache_dir = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let _repo = init_git_repo(
            workspace.path(),
            &[(
                "src/a.ts",
                "export function a() {\n  return b();\n}\nexport function b() {}\n",
            )],
        );
        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), workspace.path()).unwrap();
        let graph = LocalCodeGraph::new(cache_dir.path());
        graph
            .query_callers(
                &target,
                CallersQuery {
                    symbol: "b".to_owned(),
                    rel_path: None,
                    depth: 1,
                    limit: 10,
                },
            )
            .await
            .unwrap();
        let keys = graph.repo_keys_for_root(&target.canonical_root).await;
        assert_eq!(keys.len(), 1);
        graph.clear_repo_key(&keys[0]).await.unwrap();
        assert!(
            graph
                .repo_keys_for_root(&target.canonical_root)
                .await
                .is_empty()
        );
        let remaining: i64 = {
            let pool = graph.try_open_existing().await.unwrap().unwrap();
            sqlx::query_scalar("SELECT COUNT(*) FROM graph_snapshots")
                .fetch_one(&pool)
                .await
                .unwrap()
        };
        assert_eq!(remaining, 0);
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn tier0_fallback_symbol_and_column_blast_radius_enforce_allowed_tables() {
        let cache_dir = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let _repo = init_git_repo(
            workspace.path(),
            &[
                (
                    "src/orders.ts",
                    "@Entity(\"orders\")\nexport class OrderRepo {\n  loadOrders() {\n    return db.query(\"SELECT id FROM orders\");\n  }\n}\n",
                ),
                (
                    "src/api.ts",
                    "export function handleRequest() {\n  return loadOrders();\n}\n",
                ),
            ],
        );
        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), workspace.path()).unwrap();
        let source_id = Uuid::new_v4();
        let db_snap = test_db_snapshot(source_id);
        let graph = LocalCodeGraph::new(cache_dir.path());

        // Without SCIP import, queries gracefully fall back to Tier 0 heuristic.
        let callers = graph
            .query_callers(
                &target,
                CallersQuery {
                    symbol: "loadOrders".to_owned(),
                    rel_path: None,
                    depth: 2,
                    limit: 10,
                },
            )
            .await
            .unwrap();
        assert_eq!(callers.tier, GraphTier::Tier0Heuristic);
        assert!(
            callers
                .callers
                .iter()
                .any(|c| c.symbol.name == "handleRequest")
        );

        // Column blast radius works on valid column, fails closed on missing column
        let allowed = HashSet::from(["public.orders".to_owned(), "public.order_items".to_owned()]);
        let col_blast = graph
            .query_blast_radius(
                &target,
                Some(&db_snap),
                &[],
                false,
                Some(&allowed),
                Some(source_id),
                BlastRadiusQuery {
                    target: BlastRadiusTarget::Column {
                        table_key: "public.orders".to_owned(),
                        column: "id".to_owned(),
                    },
                    max_depth: 2,
                },
            )
            .await
            .unwrap();
        assert!(
            col_blast
                .impacted_tables
                .contains(&"public.orders".to_owned())
        );
        assert!(
            col_blast
                .impacted_tables
                .contains(&"public.order_items".to_owned())
        );
        assert!(
            !col_blast
                .impacted_tables
                .contains(&"private.payroll".to_owned())
        );

        assert!(
            graph
                .query_blast_radius(
                    &target,
                    Some(&db_snap),
                    &[],
                    false,
                    Some(&allowed),
                    Some(source_id),
                    BlastRadiusQuery {
                        target: BlastRadiusTarget::Column {
                            table_key: "public.orders".to_owned(),
                            column: "nonexistent_col".to_owned(),
                        },
                        max_depth: 1,
                    },
                )
                .await
                .is_err()
        );

        // Symbol blast radius discovers touched permitted tables and excludes unauthorized tables
        let sym_blast = graph
            .query_blast_radius(
                &target,
                Some(&db_snap),
                &[],
                false,
                Some(&allowed),
                Some(source_id),
                BlastRadiusQuery {
                    target: BlastRadiusTarget::Symbol {
                        symbol: "OrderRepo".to_owned(),
                        rel_path: None,
                    },
                    max_depth: 2,
                },
            )
            .await
            .unwrap();
        assert!(
            sym_blast
                .impacted_tables
                .contains(&"public.orders".to_owned())
        );
        assert!(
            !sym_blast
                .impacted_tables
                .contains(&"private.payroll".to_owned())
        );
    }

    // =========================================================================
    // P3-R1 Item 1: SCIP 2-pass ordering, local var exclusion, O((D+R) log D) DoS, L-2 paths
    // =========================================================================
    #[test]
    #[allow(clippy::too_many_lines)]
    fn scip_decoder_2pass_local_var_exclusion_high_occurrence_perf_and_l2_paths() {
        // (a) High-occurrence single doc: 50,000 defs + 50,000 refs completes well under 1s.
        {
            let mut occurrences = Vec::with_capacity(100_000);
            let target_sym = "scip-ts npm app 1.0 `src/big.ts`/hotCallee().";
            for i in 0..50_000_u32 {
                let def_sym = format!("scip-ts npm app 1.0 `src/big.ts`/fn_{i}().");
                let start = i * 2;
                let end = start + 1;
                occurrences.push(encode_occurrence(
                    &[start, 0, 10],
                    &def_sym,
                    1,
                    Some(&[start, 0, end, 1]),
                    None,
                ));
                occurrences.push(encode_occurrence(&[end, 2, 12], target_sym, 8, None, None));
            }
            let big_doc = encode_document("src/big.ts", "typescript", None, &[], &occurrences);
            let scip_bytes = encode_index(None, &[big_doc]);

            let started = std::time::Instant::now();
            let decoded = decode_scip_index(&scip_bytes).unwrap();
            let elapsed = started.elapsed();
            assert!(
                elapsed < std::time::Duration::from_secs(5),
                "50k defs + 50k refs took too long: {elapsed:?}"
            );
            assert!(!decoded.symbols.is_empty());
            assert!(!decoded.edges.is_empty());
        }

        // (b) Local variable on call line attributes caller to enclosing function `processOrder`, NOT `local 0`.
        {
            let fn_sym = "scip-ts npm app 1.0 `src/orders.ts`/processOrder().";
            let local_sym = "local 0";
            let callee_sym = "scip-ts npm app 1.0 `src/billing.ts`/chargeCard().";

            let orders_doc = encode_document(
                "src/orders.ts",
                "typescript",
                None,
                &[
                    encode_symbol_info(fn_sym, 17, "processOrder", None, None, &[]),
                    encode_symbol_info(local_sym, 61, "res", None, None, &[]),
                ],
                &[
                    // function processOrder() covers lines 0..10 (1-indexed 1..11)
                    encode_occurrence(&[0, 16, 28], fn_sym, 1, Some(&[0, 0, 10, 1]), None),
                    // const res = chargeCard(order) at line 3 (1-indexed 4)
                    encode_occurrence(&[3, 8, 11], local_sym, 1, Some(&[3, 2, 3, 30]), None),
                    encode_occurrence(&[3, 14, 24], callee_sym, 8, None, None),
                ],
            );
            let billing_doc = encode_document(
                "src/billing.ts",
                "typescript",
                None,
                &[encode_symbol_info(
                    callee_sym,
                    17,
                    "chargeCard",
                    None,
                    None,
                    &[],
                )],
                &[encode_occurrence(
                    &[0, 16, 26],
                    callee_sym,
                    1,
                    Some(&[0, 0, 2, 1]),
                    None,
                )],
            );

            let decoded =
                decode_scip_index(&encode_index(None, &[orders_doc, billing_doc])).unwrap();
            let fn_id = opaque_symbol_id(fn_sym);
            let callee_id = opaque_symbol_id(callee_sym);
            let local_id = opaque_symbol_id("local:src/orders.ts:local 0");
            assert_eq!(decoded.edges.len(), 1);
            assert_eq!(decoded.edges[0].from_symbol_id, fn_id);
            assert_eq!(decoded.edges[0].to_symbol_id, callee_id);
            assert_ne!(decoded.edges[0].from_symbol_id, local_id);
        }

        // (c) Out-of-order Document.symbols in doc A must NOT clobber defining doc B's rel_path & start_line.
        {
            let shared_sym = "scip-ts npm app 1.0 `src/definer.ts`/realTarget().";
            let caller_sym = "scip-ts npm app 1.0 `src/consumer.ts`/callerFn().";
            let doc_a = encode_document(
                "src/consumer.ts",
                "typescript",
                None,
                &[
                    encode_symbol_info(caller_sym, 17, "callerFn", None, None, &[]),
                    // Out-of-order metadata entry for `shared_sym` listed in consumer doc before definer doc!
                    encode_symbol_info(shared_sym, 17, "realTarget", None, None, &[]),
                ],
                &[
                    encode_occurrence(&[0, 16, 24], caller_sym, 1, Some(&[0, 0, 4, 1]), None),
                    encode_occurrence(&[2, 2, 12], shared_sym, 8, None, None),
                ],
            );
            let doc_b = encode_document(
                "src/definer.ts",
                "typescript",
                None,
                &[encode_symbol_info(
                    shared_sym,
                    17,
                    "realTarget",
                    None,
                    None,
                    &[],
                )],
                &[encode_occurrence(
                    &[41, 16, 26],
                    shared_sym,
                    1,
                    Some(&[41, 0, 50, 1]),
                    None,
                )],
            );

            let decoded = decode_scip_index(&encode_index(None, &[doc_a, doc_b])).unwrap();
            let shared_id = opaque_symbol_id(shared_sym);
            let found = decoded
                .symbols
                .iter()
                .find(|s| s.symbol_id == shared_id)
                .expect("shared symbol present");
            assert_eq!(found.rel_path, "src/definer.ts");
            assert_eq!(found.start_line, 42);
            assert_eq!(found.end_line, 51);
        }

        // (d) L-2 sensitive/absolute path prefixes and leading `/` in display_name.
        for bad in [
            "scip pkg 1.0 /etc/passwd",
            "scip pkg 1.0 /root/.ssh/id_rsa",
            "scip pkg 1.0 /tmp/build/foo",
            "scip pkg 1.0 /opt/internal/svc",
            "scip pkg 1.0 /srv/app/db",
            "scip pkg 1.0 /var/log/app",
            "scip pkg 1.0 /Volumes/SecretDisk/repo",
            "scip pkg 1.0 /mnt/share/repo",
            r"scip pkg 1.0 \\fileserver\share\repo",
            "/leading/slash/display",
        ] {
            assert!(
                super::scip::is_sensitive_or_absolute_symbol(bad),
                "expected sensitive/absolute detection for: {bad}"
            );
        }
        // Display name starting with `/` must not be used verbatim as symbol name.
        let safe_sym = "scip-ts npm app 1.0 `src/app.ts`/safeFn().";
        let doc = encode_document(
            "src/app.ts",
            "typescript",
            None,
            &[encode_symbol_info(
                safe_sym,
                17,
                "/abs/display/name",
                None,
                None,
                &[],
            )],
            &[encode_occurrence(&[0, 0, 6], safe_sym, 1, None, None)],
        );
        let decoded = decode_scip_index(&encode_index(None, &[doc])).unwrap();
        assert_eq!(decoded.symbols.len(), 1);
        assert_eq!(decoded.symbols[0].name, "safeFn");
    }

    // =========================================================================
    // P3-R1 Item 2: Remap base symbol_id on modified files so unmodified callers stay linked
    // =========================================================================
    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn modified_file_line_shift_preserves_unmodified_callers_in_callers_and_git_diff() {
        let cache_dir = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let _repo = init_git_repo(
            workspace.path(),
            &[
                (
                    "src/orders.ts",
                    "export function loadOrders() {\n  return db.query(\"SELECT id FROM orders\");\n}\n\
                     export function obsoleteFn() {\n  return 1;\n}\n",
                ),
                (
                    "src/api.ts",
                    "export function handleRequest() {\n  return loadOrders();\n}\n\
                     export function callObsolete() {\n  return obsoleteFn();\n}\n",
                ),
            ],
        );

        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), workspace.path()).unwrap();
        let source_id = Uuid::new_v4();
        let db_snap = test_db_snapshot(source_id);
        let graph = LocalCodeGraph::new(cache_dir.path());

        // Warm base snapshot (Tier 0 at initial HEAD).
        let before = graph
            .query_callers(
                &target,
                CallersQuery {
                    symbol: "loadOrders".to_owned(),
                    rel_path: None,
                    depth: 2,
                    limit: 10,
                },
            )
            .await
            .unwrap();
        assert!(
            before
                .callers
                .iter()
                .any(|c| c.symbol.name == "handleRequest")
        );

        // Edit src/orders.ts: prepend 5 lines (shifting loadOrders line number) AND delete obsoleteFn!
        fs::write(
            workspace.path().join("src/orders.ts"),
            "// line 1\n// line 2\n// line 3\n// line 4\n// line 5\n\
             export function loadOrders() {\n  return db.query(\"SELECT id FROM orders\");\n}\n",
        )
        .unwrap();

        // Unmodified caller `src/api.ts::handleRequest` MUST still appear in query_callers!
        let after_callers = graph
            .query_callers(
                &target,
                CallersQuery {
                    symbol: "loadOrders".to_owned(),
                    rel_path: None,
                    depth: 2,
                    limit: 10,
                },
            )
            .await
            .unwrap();
        assert!(after_callers.freshness.overlay_applied);
        assert!(
            after_callers
                .callers
                .iter()
                .any(|c| c.symbol.name == "handleRequest" && c.symbol.rel_path == "src/api.ts"),
            "expected unmodified caller handleRequest to survive line-shift edit: {after_callers:?}"
        );

        // Truly deleted symbol `obsoleteFn` MUST stay tombstoned!
        let deleted_callers = graph
            .query_callers(
                &target,
                CallersQuery {
                    symbol: "obsoleteFn".to_owned(),
                    rel_path: None,
                    depth: 2,
                    limit: 10,
                },
            )
            .await
            .unwrap();
        assert!(deleted_callers.matched_symbols.is_empty());
        assert!(deleted_callers.callers.is_empty());

        // Unmodified caller `handleRequest` MUST also appear in query_blast_radius(GitDiff)!
        let diff_blast = graph
            .query_blast_radius(
                &target,
                Some(&db_snap),
                &[],
                false,
                None,
                Some(source_id),
                BlastRadiusQuery {
                    target: BlastRadiusTarget::GitDiff,
                    max_depth: 2,
                },
            )
            .await
            .unwrap();
        assert!(
            diff_blast
                .nodes
                .iter()
                .any(|n| n.label == "handleRequest" && n.rel_path.as_deref() == Some("src/api.ts")),
            "expected handleRequest caller node in GitDiff blast radius: {:?}",
            diff_blast.nodes
        );
    }

    // =========================================================================
    // P3-R1 Item 3: Tier 0 refresh after git commit & DB schema evolution rescan
    // =========================================================================
    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn tier0_refreshes_after_git_commit_and_db_schema_evolution_adds_new_table() {
        let cache_dir = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let repo = init_git_repo(
            workspace.path(),
            &[(
                "src/billing.ts",
                "export function fetchOrders() {\n  return db.query(\"SELECT id FROM orders\");\n}\n\
                 export function fetchInvoices() {\n  return db.query(\"SELECT id FROM invoices\");\n}\n",
            )],
        );

        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), workspace.path()).unwrap();
        let source_id = Uuid::new_v4();
        let snap_v1 = test_db_snapshot(source_id); // has public.orders, public.order_items, private.payroll (NO invoices!)
        let graph = LocalCodeGraph::new(cache_dir.path());

        let blast_v1 = graph
            .query_blast_radius(
                &target,
                Some(&snap_v1),
                &[],
                false,
                None,
                Some(source_id),
                BlastRadiusQuery {
                    target: BlastRadiusTarget::Symbol {
                        symbol: "fetchInvoices".to_owned(),
                        rel_path: None,
                    },
                    max_depth: 2,
                },
            )
            .await
            .unwrap();
        assert!(
            !blast_v1
                .impacted_tables
                .contains(&"public.invoices".to_owned())
        );

        // Schema evolution: new DatabaseSnapshot under the SAME source_id adds `public.invoices`!
        let mut snap_v2 = snap_v1.clone();
        snap_v2.id = Uuid::new_v4();
        let mut invoices = TableDefinition::empty("public", "invoices");
        invoices.columns.push(ColumnDefinition {
            name: "id".to_owned(),
            ordinal_position: 1,
            formatted_type: "bigint".to_owned(),
            type_schema: "pg_catalog".to_owned(),
            type_name: "int8".to_owned(),
            nullable: false,
            default_value: None,
            identity: None,
            generated: false,
            comment: None,
        });
        snap_v2.schemas[0].tables.push(invoices);
        snap_v2.canonicalize().unwrap();

        let blast_v2 = graph
            .query_blast_radius(
                &target,
                Some(&snap_v2),
                &[],
                false,
                None,
                Some(source_id),
                BlastRadiusQuery {
                    target: BlastRadiusTarget::Symbol {
                        symbol: "fetchInvoices".to_owned(),
                        rel_path: None,
                    },
                    max_depth: 2,
                },
            )
            .await
            .unwrap();
        assert!(
            blast_v2
                .impacted_tables
                .contains(&"public.invoices".to_owned()),
            "expected newly added table public.invoices to be surfaced after DB schema evolution: {:?}",
            blast_v2.impacted_tables
        );

        // Now make a new git commit adding `src/newly_committed.ts` with a new caller of `fetchOrders`!
        let new_file = workspace.path().join("src/newly_committed.ts");
        fs::write(
            &new_file,
            "export function postCommitCaller() {\n  return fetchOrders();\n}\n",
        )
        .unwrap();
        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("src/newly_committed.ts")).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let parent = repo.head().unwrap().peel_to_commit().unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "add caller", &tree, &[&parent])
            .unwrap();

        // Tier 0 base snapshot MUST auto-refresh on new HEAD commit SHA!
        let callers_after_commit = graph
            .query_callers(
                &target,
                CallersQuery {
                    symbol: "fetchOrders".to_owned(),
                    rel_path: None,
                    depth: 2,
                    limit: 10,
                },
            )
            .await
            .unwrap();
        assert!(!callers_after_commit.freshness.is_stale);
        assert!(
            callers_after_commit
                .callers
                .iter()
                .any(|c| c.symbol.name == "postCommitCaller"),
            "Tier 0 must rebuild on HEAD commit advance: {callers_after_commit:?}"
        );
    }

    // =========================================================================
    // P3-R1 Item 4: Tier 0 edge confidence = "inferred" & git_diff forward callees
    // =========================================================================
    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn tier0_edges_use_inferred_confidence_and_git_diff_traverses_forward_callees() {
        let cache_dir = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let _repo = init_git_repo(
            workspace.path(),
            &[
                (
                    "src/repo.ts",
                    "export function loadOrders() {\n  return db.query(\"SELECT id FROM orders JOIN private.payroll ON orders.id = payroll.order_id\");\n}\n",
                ),
                (
                    "src/handler.ts",
                    "export function handleOrder() {\n  return loadOrders();\n}\n",
                ),
            ],
        );

        let target = CodeGraphProjectTarget::open(Uuid::new_v4(), workspace.path()).unwrap();
        let source_id = Uuid::new_v4();
        let db_snap = test_db_snapshot(source_id);
        let graph = LocalCodeGraph::new(cache_dir.path());
        let allowed = HashSet::from(["public.orders".to_owned()]);

        // 1. Tier 0 symbol blast radius MUST mark symbol-to-symbol edges as "inferred", NEVER "scip"!
        let sym_blast = graph
            .query_blast_radius(
                &target,
                Some(&db_snap),
                &[],
                false,
                Some(&allowed),
                Some(source_id),
                BlastRadiusQuery {
                    target: BlastRadiusTarget::Symbol {
                        symbol: "handleOrder".to_owned(),
                        rel_path: None,
                    },
                    max_depth: 2,
                },
            )
            .await
            .unwrap();
        assert_eq!(sym_blast.tier, GraphTier::Tier0Heuristic);
        let call_edges: Vec<_> = sym_blast
            .edges
            .iter()
            .filter(|e| e.edge_kind == "calls")
            .collect();
        assert!(!call_edges.is_empty());
        assert!(
            call_edges.iter().all(|e| e.confidence == "inferred"),
            "Tier 0 call edges must have confidence='inferred', got: {call_edges:?}"
        );

        // Also check reverse-caller edge confidence under Tier 0 on table target!
        let tbl_blast = graph
            .query_blast_radius(
                &target,
                Some(&db_snap),
                &[],
                false,
                Some(&allowed),
                Some(source_id),
                BlastRadiusQuery {
                    target: BlastRadiusTarget::Table {
                        table_key: "public.orders".to_owned(),
                    },
                    max_depth: 3,
                },
            )
            .await
            .unwrap();
        let rev_call_edges: Vec<_> = tbl_blast
            .edges
            .iter()
            .filter(|e| e.edge_kind == "calls")
            .collect();
        assert!(!rev_call_edges.is_empty());
        assert!(
            rev_call_edges.iter().all(|e| e.confidence == "inferred"),
            "Tier 0 reverse caller edges must have confidence='inferred', got: {rev_call_edges:?}"
        );

        // 2. Edit ONLY `src/handler.ts` (which does NOT mention `orders` directly, but calls unmodified
        //    `src/repo.ts::loadOrders`). `git_diff` forward traversal MUST surface `public.orders`
        //    while strictly excluding unauthorized `private.payroll`!
        fs::write(
            workspace.path().join("src/handler.ts"),
            "export function handleOrder() {\n  // dirty handler edit\n  return loadOrders();\n}\n",
        )
        .unwrap();

        let diff_blast = graph
            .query_blast_radius(
                &target,
                Some(&db_snap),
                &[],
                false,
                Some(&allowed),
                Some(source_id),
                BlastRadiusQuery {
                    target: BlastRadiusTarget::GitDiff,
                    max_depth: 2,
                },
            )
            .await
            .unwrap();
        assert!(
            diff_blast
                .impacted_tables
                .contains(&"public.orders".to_owned()),
            "expected git_diff forward callee traversal to surface public.orders: {:?}",
            diff_blast.impacted_tables
        );
        assert!(
            !diff_blast
                .impacted_tables
                .contains(&"private.payroll".to_owned()),
            "unauthorized private.payroll must NEVER leak via git_diff forward traversal"
        );
    }
}
