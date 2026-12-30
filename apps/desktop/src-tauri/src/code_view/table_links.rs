//! Read-only in-memory indexer linking code/SQL assets to real database tables
//! in the current snapshot. Never persists source code text or comments to disk.

#[cfg(any(test, not(feature = "mac-app-store")))]
use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant, UNIX_EPOCH},
};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    ops::ControlFlow,
    path::{Component, Path},
    sync::OnceLock,
};

use extension_model::LineageConfidence;
use regex::Regex;
use schema_model::{DatabaseSnapshot, DatabaseType, ObjectKey};
use serde::{Deserialize, Serialize};
#[cfg(any(test, not(feature = "mac-app-store")))]
use sha2::{Digest, Sha256};
use snapshot_store::LocalSnapshotStore;
use sqlparser::{
    ast::{
        FromTable, Ident, ObjectName, Query, Select, SetExpr, Statement, TableFactor, TableObject,
        TableWithJoins, UpdateTableFromKind, Visit, Visitor,
    },
    dialect::{Dialect, MySqlDialect, PostgreSqlDialect, SQLiteDialect},
    parser::Parser,
    tokenizer::{Token, Tokenizer},
};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

use crate::AppState;

#[cfg(any(test, not(feature = "mac-app-store")))]
use super::files::{Repository, RootIdentity, open_nested_directory};
use super::files::{read_nested, review_relative_path};
#[cfg(any(test, not(feature = "mac-app-store")))]
use super::review::{BoundCodeProject, open_bound_project};
use super::review::{ReviewState, ScannableProject, UNAVAILABLE, open_scannable_project};

const MAX_SCANNED_FILES: usize = 600;
const MAX_FILE_BYTES: u64 = 64 * 1024;
const MAX_LINKS: usize = 800;
/// Link cap for the cached detailed (MCP) scan. It is shared by every table lookup against
/// the same project, so it is deliberately larger than the per-request UI cap.
#[cfg(any(test, not(feature = "mac-app-store")))]
const MAX_DETAILED_LINKS: usize = 5_000;
const MAX_TERMS_PER_LINK: usize = 6;
const MAX_TERM_CHARS: usize = 24;
#[cfg(any(test, not(feature = "mac-app-store")))]
const MAX_CACHED_CODE_LINK_ENTRIES: usize = 16;
#[cfg(any(test, not(feature = "mac-app-store")))]
const CODE_LINK_CACHE_TTL: Duration = Duration::from_mins(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CodeRefSourceKind {
    Sql,
    Orm,
    EmbeddedSql,
}

/// Comment-free, snippet-free structural link from a database table to a project-relative
/// code or SQL file for read-only MCP consumption. Never contains `terms`, comments,
/// SQL snippets, source lines, or absolute paths.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DetailedCodeTableLink {
    pub table_key: String,
    pub file_path: String,
    pub symbol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub source_kind: CodeRefSourceKind,
    pub confidence: LineageConfidence,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct CodeLinksCacheKey {
    root_identity: RootIdentity,
    canonical_root_sha256: [u8; 32],
    workspace_digest: String,
    snapshot_id: Uuid,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
struct CachedCodeLinksEntry {
    cached_at: Instant,
    scan: CodeTableLinkScan,
}

/// Result of a detailed project scan. `truncated` is true when candidate files or links were
/// dropped because of the scan caps, so an empty result for a table is not authoritative.
#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Clone, Debug, Default)]
pub(crate) struct CodeTableLinkScan {
    pub(crate) links: Vec<DetailedCodeTableLink>,
    pub(crate) truncated: bool,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
struct CodeLinksLruCache {
    generation: u64,
    order: VecDeque<CodeLinksCacheKey>,
    entries: HashMap<CodeLinksCacheKey, CachedCodeLinksEntry>,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
impl CodeLinksLruCache {
    fn new() -> Self {
        Self {
            generation: 0,
            order: VecDeque::new(),
            entries: HashMap::new(),
        }
    }

    fn prune_expired(&mut self, now: Instant) {
        self.entries.retain(|_, entry| {
            now.saturating_duration_since(entry.cached_at) < CODE_LINK_CACHE_TTL
        });
        self.order.retain(|key| self.entries.contains_key(key));
    }

    fn get(&mut self, key: &CodeLinksCacheKey, now: Instant) -> Option<CodeTableLinkScan> {
        self.prune_expired(now);
        let scan = self.entries.get(key)?.scan.clone();
        if let Some(pos) = self.order.iter().position(|existing| existing == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.clone());
        Some(scan)
    }

    fn insert(&mut self, key: CodeLinksCacheKey, scan: CodeTableLinkScan, now: Instant) {
        self.prune_expired(now);
        if let Some(pos) = self.order.iter().position(|existing| existing == &key) {
            self.order.remove(pos);
        } else {
            while self.entries.len() >= MAX_CACHED_CODE_LINK_ENTRIES {
                let Some(oldest) = self.order.pop_front() else {
                    break;
                };
                self.entries.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.entries.insert(
            key,
            CachedCodeLinksEntry {
                cached_at: now,
                scan,
            },
        );
    }

    fn insert_if_generation(
        &mut self,
        expected_generation: u64,
        key: CodeLinksCacheKey,
        scan: CodeTableLinkScan,
        now: Instant,
    ) -> bool {
        if self.generation != expected_generation {
            return false;
        }
        self.insert(key, scan, now);
        true
    }

    fn clear(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.order.clear();
        self.entries.clear();
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
static CODE_LINKS_CACHE: LazyLock<Mutex<CodeLinksLruCache>> =
    LazyLock::new(|| Mutex::new(CodeLinksLruCache::new()));

#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) fn clear_code_table_links_cache() {
    if let Ok(mut cache) = CODE_LINKS_CACHE.lock() {
        cache.clear();
    }
}

/// Queries pre-scope, comment-free, sensitive-file-filtered structural code-table links
/// for an immutably bound authorized project and database snapshot, backed by a bounded
/// in-memory LRU cache (16 entries, 60s TTL).
#[cfg(all(test, not(feature = "mac-app-store")))]
pub(crate) async fn query_cached_code_table_links(
    bound: &BoundCodeProject,
    snapshot: &DatabaseSnapshot,
) -> Result<Vec<DetailedCodeTableLink>, String> {
    query_cached_code_table_link_scan(bound, snapshot)
        .await
        .map(|scan| scan.links)
}

/// Like [`query_cached_code_table_links`], but also reports whether the scan hit its caps.
#[cfg(any(test, not(feature = "mac-app-store")))]
pub(crate) async fn query_cached_code_table_link_scan(
    bound: &BoundCodeProject,
    snapshot: &DatabaseSnapshot,
) -> Result<CodeTableLinkScan, String> {
    let bound = bound.clone();
    let snapshot_id = snapshot.id;
    let lookup = TableLookup::from_snapshot(snapshot);
    let captured_generation = CODE_LINKS_CACHE.lock().ok().map(|cache| cache.generation);
    tokio::task::spawn_blocking(move || {
        // Always re-verify the bound project directory (O_NOFOLLOW + RootIdentity) before
        // serving from cache or scanning, so replaced/deleted directories fail closed.
        if lookup.is_empty() {
            let _ = Repository::open_directory(&bound.canonical_root, Some(&bound.root_identity))?;
            return Ok(CodeTableLinkScan::default());
        }
        let scannable = open_bound_project(&bound)?;
        let (candidates, candidates_truncated) = detailed_candidate_files(&scannable);
        let canonical_root_sha256: [u8; 32] =
            Sha256::digest(bound.canonical_root.as_os_str().as_encoded_bytes()).into();
        let workspace_digest = compute_workspace_digest(&scannable.directory, &candidates);
        let cache_key = CodeLinksCacheKey {
            root_identity: bound.root_identity.clone(),
            canonical_root_sha256,
            workspace_digest,
            snapshot_id,
        };
        let now = Instant::now();
        if let Some(expected_generation) = captured_generation
            && let Ok(mut cache) = CODE_LINKS_CACHE.lock()
            && cache.generation == expected_generation
            && let Some(hit) = cache.get(&cache_key, now)
        {
            return Ok(hit);
        }

        let (links, links_truncated) =
            scan_scannable_project_detailed(&scannable.directory, &candidates, &lookup);
        let scan = CodeTableLinkScan {
            links,
            truncated: candidates_truncated || links_truncated,
        };
        if let Some(expected_generation) = captured_generation
            && let Ok(mut cache) = CODE_LINKS_CACHE.lock()
        {
            cache.insert_if_generation(
                expected_generation,
                cache_key,
                scan.clone(),
                Instant::now(),
            );
        }
        Ok(scan)
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?
}

pub(crate) fn is_sensitive_code_path(rel_path: &str) -> bool {
    const SENSITIVE_STEM_SUFFIXES: [&str; 6] = [
        "_secret",
        "_secrets",
        "_credentials",
        "-secret",
        "-secrets",
        "-credentials",
    ];
    if crate::commands::project_context::is_sensitive_relative_path(rel_path) {
        return true;
    }
    if rel_path.split('/').any(|seg| {
        let lower = seg.to_ascii_lowercase();
        matches!(
            lower.as_str(),
            "secret" | ".secret" | "secrets" | ".secrets" | "credentials" | ".env"
        ) || lower.starts_with(".env.")
            || lower.contains("service-account")
            || lower.contains("service_account")
    }) {
        return true;
    }
    Path::new(rel_path)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .is_some_and(|stem| {
            let lower = stem.to_ascii_lowercase();
            SENSITIVE_STEM_SUFFIXES
                .iter()
                .any(|suffix| lower.ends_with(suffix))
                || lower.contains("private_key")
                || lower.contains("private-key")
        })
}

pub(crate) fn is_safe_mcp_relative_path(rel_path: &str) -> bool {
    if rel_path.is_empty()
        || rel_path.contains('\\')
        || Path::new(rel_path).is_absolute()
        || Path::new(rel_path)
            .components()
            .any(|comp| !matches!(comp, Component::Normal(_)))
    {
        return false;
    }
    if review_relative_path(rel_path, false).is_err() {
        return false;
    }
    !is_sensitive_code_path(rel_path)
}

pub(crate) fn classify_language_label(path: &str) -> Option<&'static str> {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".min.js") || lower.ends_with(".d.ts") {
        return None;
    }
    let ext = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "sql" => Some("sql"),
        "ts" | "tsx" | "mts" | "cts" => Some("typescript"),
        "js" | "jsx" | "mjs" | "cjs" => Some("javascript"),
        "py" | "pyi" => Some("python"),
        "rs" => Some("rust"),
        "go" => Some("go"),
        "java" => Some("java"),
        "kt" | "kts" => Some("kotlin"),
        "rb" => Some("ruby"),
        "php" => Some("php"),
        "cs" => Some("csharp"),
        "prisma" => Some("prisma"),
        "graphql" | "gql" => Some("graphql"),
        "swift" => Some("swift"),
        "c" | "h" => Some("c"),
        "cc" | "cpp" | "cxx" | "hpp" | "hh" => Some("cpp"),
        "scala" => Some("scala"),
        "dart" => Some("dart"),
        _ => None,
    }
}

pub(crate) struct DetailedTableLookup(TableLookup);

impl DetailedTableLookup {
    pub(crate) fn from_snapshot(snapshot: &DatabaseSnapshot) -> Self {
        Self(TableLookup::from_snapshot(snapshot))
    }

    pub(super) fn for_review(snapshot: &DatabaseSnapshot) -> Self {
        let mut lookup = Self::from_snapshot(snapshot);
        lookup.0.review = true;
        // Count views when resolving a name, but never offer a view as a table.
        for view in snapshot.schemas.iter().flat_map(|schema| &schema.views) {
            lookup
                .0
                .by_bare
                .entry(view.key.name.to_ascii_lowercase())
                .or_default()
                .push(view.key.clone());
        }
        lookup
    }

    pub(super) fn statement_tables(&self, statements: &[Statement]) -> Vec<ObjectKey> {
        collect_statement_tables(statements, &self.0)
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(crate) fn scan_file(&self, rel_path: &str, content: &str) -> Vec<DetailedCodeTableLink> {
        if self.0.is_empty() || !is_safe_mcp_relative_path(rel_path) || content.contains('\0') {
            return Vec::new();
        }
        let Some(kind) = classify_file(rel_path) else {
            return Vec::new();
        };
        let mut acc = FileLinkAccumulator::new_detailed(rel_path);
        match kind {
            FileKind::Sql => collect_sql_file(content, &self.0, &mut acc),
            FileKind::Code(lang) => collect_code_file(content, lang, &self.0, &mut acc),
        }
        acc.finish_detailed()
            .into_iter()
            .filter(|link| is_safe_mcp_relative_path(&link.file_path))
            .collect()
    }
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn cap_mtime_sig(meta: &cap_std::fs::Metadata) -> (u64, u32) {
    meta.modified()
        .ok()
        .and_then(|ts| ts.into_std().duration_since(UNIX_EPOCH).ok())
        .map_or((0, 0), |dur| (dur.as_secs(), dur.subsec_nanos()))
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn compute_workspace_digest(directory: &Repository, candidates: &[(&str, FileKind)]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"scannable-v1\0");
    hasher.update((candidates.len() as u64).to_le_bytes());

    let mut dir_cache: HashMap<PathBuf, Option<cap_std::fs::Dir>> = HashMap::new();
    for &(rel_path, _) in candidates {
        hasher.update(rel_path.as_bytes());
        hasher.update(b"\0");
        let Ok(validated_rel) = review_relative_path(rel_path, false) else {
            hasher.update([0u8]);
            continue;
        };
        let Some(file_name) = validated_rel.file_name() else {
            hasher.update([0u8]);
            continue;
        };
        let parent = validated_rel.parent().unwrap_or_else(|| Path::new(""));
        let meta = if parent.as_os_str().is_empty() {
            directory.dir.symlink_metadata(file_name).ok()
        } else {
            let parent_dir = dir_cache
                .entry(parent.to_path_buf())
                .or_insert_with(|| open_nested_directory(&directory.dir, parent).ok())
                .as_ref();
            parent_dir.and_then(|dir| dir.symlink_metadata(file_name).ok())
        };
        if let Some(meta) = meta
            && meta.is_file()
        {
            let (secs, nanos) = cap_mtime_sig(&meta);
            hasher.update([1u8]);
            hasher.update(meta.len().to_le_bytes());
            hasher.update(secs.to_le_bytes());
            hasher.update(nanos.to_le_bytes());
        } else {
            hasher.update([0u8]);
        }
    }
    format!("{:x}", hasher.finalize())
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_field_names)]
pub(crate) struct IndexCodeTableLinksInput {
    pub project_id: Uuid,
    pub source_id: Uuid,
    #[serde(default)]
    pub snapshot_id: Option<Uuid>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodeTableLink {
    pub table_key: String,
    pub file_path: String,
    pub terms: Vec<String>,
    pub symbol: Option<String>,
}

#[tauri::command]
pub(crate) async fn index_code_table_links(
    app: AppHandle,
    input: IndexCodeTableLinksInput,
    state: State<'_, AppState>,
    review: State<'_, ReviewState>,
) -> Result<Vec<CodeTableLink>, String> {
    let catalog_file = app
        .path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("code-review-projects.json"));
    index_code_table_links_with_store(&state.store, &review, catalog_file, input).await
}

async fn index_code_table_links_with_store(
    store: &LocalSnapshotStore,
    review: &ReviewState,
    catalog_file: Option<std::path::PathBuf>,
    input: IndexCodeTableLinksInput,
) -> Result<Vec<CodeTableLink>, String> {
    let Some(snapshot) = store
        .latest_snapshot(input.source_id)
        .await
        .map_err(|_| UNAVAILABLE.to_owned())?
    else {
        return Ok(Vec::new());
    };
    if input
        .snapshot_id
        .is_some_and(|requested| requested != snapshot.id)
    {
        return Ok(Vec::new());
    }
    let lookup = TableLookup::from_snapshot(&snapshot);
    if lookup.is_empty() {
        return Ok(Vec::new());
    }
    let active = review.project_matching(input.project_id)?;
    let project_id = input.project_id;
    tokio::task::spawn_blocking(move || {
        let scannable = open_scannable_project(active, catalog_file.as_deref(), project_id)?;
        Ok(scan_scannable_project(&scannable, &lookup))
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?
}

struct TableLookup {
    database_type: DatabaseType,
    review: bool,
    default_schema: Option<String>,
    by_qualified: HashMap<String, ObjectKey>,
    by_bare: HashMap<String, Vec<ObjectKey>>,
}

impl TableLookup {
    fn from_snapshot(snapshot: &DatabaseSnapshot) -> Self {
        let default_schema = match snapshot.database.database_type {
            DatabaseType::PostgreSql => Some("public".to_owned()),
            DatabaseType::Sqlite => Some("main".to_owned()),
            DatabaseType::MySql => (!snapshot.database.name.is_empty())
                .then(|| snapshot.database.name.to_ascii_lowercase()),
        };
        let mut by_qualified = HashMap::new();
        let mut by_bare: HashMap<String, Vec<ObjectKey>> = HashMap::new();
        for schema in &snapshot.schemas {
            for table in &schema.tables {
                let key = table.key.clone();
                let qualified = format!(
                    "{}.{}",
                    key.schema.to_ascii_lowercase(),
                    key.name.to_ascii_lowercase()
                );
                by_qualified.entry(qualified).or_insert_with(|| key.clone());
                let bare = key.name.to_ascii_lowercase();
                let entries = by_bare.entry(bare).or_default();
                if !entries.contains(&key) {
                    entries.push(key);
                }
            }
        }
        for entries in by_bare.values_mut() {
            entries.sort();
        }
        Self {
            database_type: snapshot.database.database_type,
            review: false,
            default_schema,
            by_qualified,
            by_bare,
        }
    }

    fn is_empty(&self) -> bool {
        self.by_qualified.is_empty()
    }

    fn resolve(&self, schema: Option<&str>, table: &str) -> Vec<&ObjectKey> {
        if self.review {
            // Preserve quoted names and never infer search_path or pick one
            // of two case-sensitive identifiers that share a lowercase key.
            let same = |a: &str, b: &str| {
                a == b || (self.database_type == DatabaseType::Sqlite && a.eq_ignore_ascii_case(b))
            };
            let mut matches = self
                .by_bare
                .get(&table.to_ascii_lowercase())
                .into_iter()
                .flatten()
                .filter(|key| {
                    same(&key.name, table) && schema.is_none_or(|schema| same(&key.schema, schema))
                });
            return matches
                .next()
                .filter(|key| {
                    key.kind == schema_model::ObjectKind::Table && matches.next().is_none()
                })
                .into_iter()
                .collect();
        }
        let table = clean_identifier(table);
        if table.is_empty() {
            return Vec::new();
        }
        let table_lower = table.to_ascii_lowercase();
        if let Some(schema) = schema.map(clean_identifier).filter(|s| !s.is_empty()) {
            let qualified = format!("{}.{table_lower}", schema.to_ascii_lowercase());
            return self.by_qualified.get(&qualified).into_iter().collect();
        }
        let Some(matches) = self.by_bare.get(&table_lower) else {
            return Vec::new();
        };
        if matches.len() == 1 {
            return vec![&matches[0]];
        }
        if let Some(default_schema) = &self.default_schema {
            let defaults: Vec<&ObjectKey> = matches
                .iter()
                .filter(|key| key.schema.eq_ignore_ascii_case(default_schema))
                .collect();
            if defaults.len() == 1 {
                return defaults;
            }
        }
        matches.iter().collect()
    }

    fn resolve_raw(&self, raw: &str) -> Vec<&ObjectKey> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Vec::new();
        }
        if self.review {
            // A dotted mapping can refer to a literal table name as well as
            // a qualified name. Require unambiguous structured identifiers.
            return match trimmed.split_once('.') {
                None => self.resolve(None, trimmed),
                Some((schema, table))
                    if !table.contains('.')
                        && !self.by_bare.contains_key(&trimmed.to_ascii_lowercase()) =>
                {
                    self.resolve(Some(schema), table)
                }
                Some(_) => Vec::new(),
            };
        }
        let parts: Vec<&str> = trimmed
            .split('.')
            .map(clean_identifier)
            .filter(|part| !part.is_empty())
            .collect();
        match parts.as_slice() {
            [table] => self.resolve(None, table),
            [schema, table] | [_, schema, table] => self.resolve(Some(schema), table),
            _ => Vec::new(),
        }
    }
}

fn clean_identifier(raw: &str) -> &str {
    raw.trim()
        .trim_matches(|ch| matches!(ch, '"' | '\'' | '`' | '[' | ']'))
        .trim()
}

fn table_key_json(key: &ObjectKey) -> Option<String> {
    serde_json::to_string(&[&key.schema, &key.name]).ok()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FileKind {
    Sql,
    Code(CodeLang),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CodeLang {
    TsJs,
    Python,
    Rust,
    Go,
    JavaKotlin,
    Ruby,
    Php,
    CSharp,
    Prisma,
    Graphql,
}

fn classify_file(path: &str) -> Option<FileKind> {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".min.js") || lower.ends_with(".d.ts") {
        return None;
    }
    let ext = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "sql" => Some(FileKind::Sql),
        "ts" | "tsx" | "js" | "jsx" => Some(FileKind::Code(CodeLang::TsJs)),
        "py" => Some(FileKind::Code(CodeLang::Python)),
        "rs" => Some(FileKind::Code(CodeLang::Rust)),
        "go" => Some(FileKind::Code(CodeLang::Go)),
        "java" | "kt" => Some(FileKind::Code(CodeLang::JavaKotlin)),
        "rb" => Some(FileKind::Code(CodeLang::Ruby)),
        "php" => Some(FileKind::Code(CodeLang::Php)),
        "cs" => Some(FileKind::Code(CodeLang::CSharp)),
        "prisma" => Some(FileKind::Code(CodeLang::Prisma)),
        "graphql" => Some(FileKind::Code(CodeLang::Graphql)),
        _ => None,
    }
}

fn file_priority(path: &str, kind: FileKind) -> u8 {
    let lower = path.to_ascii_lowercase();
    let is_test = lower.contains("/test/")
        || lower.contains("/tests/")
        || lower.contains("/__tests__/")
        || lower.contains("/fixtures/")
        || lower.contains(".test.")
        || lower.contains(".spec.")
        || lower.ends_with("_test.go")
        || lower.ends_with("_test.py")
        || lower.ends_with("_spec.rb");
    if is_test {
        return 2;
    }
    if matches!(
        kind,
        FileKind::Sql | FileKind::Code(CodeLang::Prisma | CodeLang::Graphql)
    ) {
        return 0;
    }
    let high_signal = [
        "model",
        "entity",
        "entities",
        "schema",
        "repo",
        "dao",
        "query",
        "queries",
        "sql",
        "migration",
        "table",
        "db",
        "database",
        "store",
        "domain",
        "mapper",
    ];
    u8::from(!high_signal.iter().any(|hint| lower.contains(hint)))
}

fn scan_scannable_project(
    scannable: &ScannableProject,
    lookup: &TableLookup,
) -> Vec<CodeTableLink> {
    let mut candidates: Vec<(u8, &str, FileKind)> = scannable
        .paths
        .iter()
        .filter_map(|path| {
            let kind = classify_file(path)?;
            Some((file_priority(path, kind), path.as_str(), kind))
        })
        .collect();
    candidates.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(right.1)));

    let mut links = Vec::new();
    for (_, rel_path, kind) in candidates.into_iter().take(MAX_SCANNED_FILES) {
        if links.len() >= MAX_LINKS {
            break;
        }
        let Ok(validated_rel) = review_relative_path(rel_path, false) else {
            continue;
        };
        let Ok(content) = read_nested(&scannable.directory.dir, &validated_rel, MAX_FILE_BYTES)
        else {
            continue;
        };
        if content.contains('\0') {
            continue;
        }
        let file_links = match kind {
            FileKind::Sql => extract_sql_file(rel_path, &content, lookup),
            FileKind::Code(lang) => extract_code_file(rel_path, &content, lang, lookup),
        };
        for link in file_links {
            if links.len() >= MAX_LINKS {
                break;
            }
            links.push(link);
        }
    }
    links.sort_by(|left, right| {
        left.file_path
            .cmp(&right.file_path)
            .then_with(|| left.table_key.cmp(&right.table_key))
    });
    links
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn detailed_candidate_files(scannable: &ScannableProject) -> (Vec<(&str, FileKind)>, bool) {
    let mut candidates: Vec<(u8, &str, FileKind)> = scannable
        .paths
        .iter()
        .filter(|path| is_safe_mcp_relative_path(path))
        .filter_map(|path| {
            let kind = classify_file(path)?;
            Some((file_priority(path, kind), path.as_str(), kind))
        })
        .collect();
    candidates.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(right.1)));
    let truncated = candidates.len() > MAX_SCANNED_FILES;
    let candidates = candidates
        .into_iter()
        .take(MAX_SCANNED_FILES)
        .map(|(_, path, kind)| (path, kind))
        .collect();
    (candidates, truncated)
}

#[cfg(any(test, not(feature = "mac-app-store")))]
fn scan_scannable_project_detailed(
    directory: &Repository,
    candidates: &[(&str, FileKind)],
    lookup: &TableLookup,
) -> (Vec<DetailedCodeTableLink>, bool) {
    let mut links = Vec::new();
    let mut truncated = false;
    for &(rel_path, kind) in candidates {
        if links.len() >= MAX_DETAILED_LINKS {
            truncated = true;
            break;
        }
        if !is_safe_mcp_relative_path(rel_path) {
            continue;
        }
        let Ok(validated_rel) = review_relative_path(rel_path, false) else {
            continue;
        };
        let Ok(content) = read_nested(&directory.dir, &validated_rel, MAX_FILE_BYTES) else {
            continue;
        };
        if content.contains('\0') {
            continue;
        }
        let mut acc = FileLinkAccumulator::new_detailed(rel_path);
        match kind {
            FileKind::Sql => collect_sql_file(&content, lookup, &mut acc),
            FileKind::Code(lang) => collect_code_file(&content, lang, lookup, &mut acc),
        }
        for link in acc.finish_detailed() {
            if !is_safe_mcp_relative_path(&link.file_path) {
                continue;
            }
            if links.len() >= MAX_DETAILED_LINKS {
                truncated = true;
                break;
            }
            links.push(link);
        }
    }
    links.sort_by(|left, right| {
        left.file_path
            .cmp(&right.file_path)
            .then_with(|| left.table_key.cmp(&right.table_key))
    });
    (links, truncated)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MatchOrigin {
    OrmDeclared,
    OrmConvention,
    SqlAst,
    SqlLexical,
    EmbeddedSql,
}

impl MatchOrigin {
    const fn is_orm(self) -> bool {
        matches!(self, Self::OrmDeclared | Self::OrmConvention)
    }

    const fn rank(self) -> u8 {
        match self {
            Self::OrmDeclared => 5,
            Self::SqlAst => 4,
            Self::OrmConvention => 3,
            Self::SqlLexical => 2,
            Self::EmbeddedSql => 1,
        }
    }

    const fn source_and_confidence(self) -> (CodeRefSourceKind, LineageConfidence) {
        match self {
            Self::OrmDeclared => (CodeRefSourceKind::Orm, LineageConfidence::Declared),
            Self::OrmConvention => (CodeRefSourceKind::Orm, LineageConfidence::Convention),
            Self::SqlAst => (CodeRefSourceKind::Sql, LineageConfidence::Declared),
            Self::SqlLexical => (CodeRefSourceKind::Sql, LineageConfidence::Inferred),
            Self::EmbeddedSql => (CodeRefSourceKind::EmbeddedSql, LineageConfidence::Inferred),
        }
    }
}

#[derive(Default)]
struct LinkDraft {
    symbol: Option<String>,
    symbol_from_orm: bool,
    comment_terms: Vec<String>,
    symbol_terms: Vec<String>,
    best_origin: Option<MatchOrigin>,
    best_line: Option<u32>,
}

struct FileLinkAccumulator<'a> {
    file_path: &'a str,
    collect_terms: bool,
    file_stem_terms: Vec<String>,
    by_table: BTreeMap<String, LinkDraft>,
}

impl<'a> FileLinkAccumulator<'a> {
    fn new(file_path: &'a str) -> Self {
        Self {
            file_path,
            collect_terms: true,
            file_stem_terms: extract_file_stem_terms(file_path),
            by_table: BTreeMap::new(),
        }
    }

    fn new_detailed(file_path: &'a str) -> Self {
        Self {
            file_path,
            collect_terms: false,
            file_stem_terms: Vec::new(),
            by_table: BTreeMap::new(),
        }
    }

    fn record(
        &mut self,
        key: &ObjectKey,
        symbol: Option<String>,
        origin: MatchOrigin,
        comment_terms: &[String],
        line: Option<u32>,
    ) {
        let Some(table_key) = table_key_json(key) else {
            return;
        };
        let from_orm = origin.is_orm();
        let draft = self.by_table.entry(table_key).or_default();
        if draft
            .best_origin
            .is_none_or(|prev| origin.rank() > prev.rank())
        {
            draft.best_origin = Some(origin);
            if line.is_some() {
                draft.best_line = line;
            }
        } else if draft.best_line.is_none() && line.is_some() {
            draft.best_line = line;
        }
        if let Some(sym) = symbol {
            let should_replace = draft.symbol.is_none() || (from_orm && !draft.symbol_from_orm);
            if should_replace {
                draft.symbol = Some(sym.clone());
                draft.symbol_from_orm = from_orm;
            }
            if self.collect_terms {
                draft.symbol_terms.extend(extract_identifier_terms(&sym));
            }
        }
        if self.collect_terms {
            draft.comment_terms.extend(comment_terms.iter().cloned());
        }
    }

    fn finish(self) -> Vec<CodeTableLink> {
        self.by_table
            .into_iter()
            .map(|(table_key, draft)| {
                let mut terms = Vec::new();
                let mut seen = HashSet::new();
                for candidate in draft
                    .comment_terms
                    .into_iter()
                    .chain(draft.symbol_terms)
                    .chain(self.file_stem_terms.iter().cloned())
                {
                    if terms.len() >= MAX_TERMS_PER_LINK {
                        break;
                    }
                    push_normalized_term(&mut terms, &mut seen, &candidate);
                }
                CodeTableLink {
                    table_key,
                    file_path: self.file_path.to_owned(),
                    terms,
                    symbol: draft.symbol,
                }
            })
            .collect()
    }

    fn finish_detailed(self) -> Vec<DetailedCodeTableLink> {
        self.by_table
            .into_iter()
            .map(|(table_key, draft)| {
                let (source_kind, confidence) = draft
                    .best_origin
                    .unwrap_or(MatchOrigin::EmbeddedSql)
                    .source_and_confidence();
                DetailedCodeTableLink {
                    table_key,
                    file_path: self.file_path.to_owned(),
                    symbol: draft.symbol,
                    line: draft.best_line,
                    source_kind,
                    confidence,
                }
            })
            .collect()
    }
}

// =============================================================================
// SQL file extraction
// =============================================================================

struct SqlSegment {
    leading_comments: String,
    sql: String,
    start_line: u32,
}

fn split_sql_segments(contents: &str) -> Vec<SqlSegment> {
    let bytes = contents.as_bytes();
    let len = bytes.len();
    let line_starts = build_line_starts(contents);
    let mut index = 0;
    let mut segments = Vec::new();
    let mut pending_comments = String::new();
    let mut blank_lines_since_comment = 0usize;
    let mut stmt_start: Option<usize> = None;

    while index < len {
        let b = bytes[index];
        // Line comment: --
        if b == b'-' && index + 1 < len && bytes[index + 1] == b'-' {
            let start = index + 2;
            index += 2;
            while index < len && bytes[index] != b'\n' {
                index += 1;
            }
            if stmt_start.is_none() {
                if blank_lines_since_comment > 1 {
                    pending_comments.clear();
                }
                pending_comments.push_str(&contents[start..index]);
                pending_comments.push('\n');
                blank_lines_since_comment = 0;
            }
            continue;
        }
        // Block comment: /* ... */
        if b == b'/' && index + 1 < len && bytes[index + 1] == b'*' {
            let start = index + 2;
            let is_conditional =
                contents[index..].starts_with("/*!") || contents[index..].starts_with("/*M!");
            index += 2;
            let mut depth = 1usize;
            while index < len && depth > 0 {
                if bytes[index] == b'/' && index + 1 < len && bytes[index + 1] == b'*' {
                    depth += 1;
                    index += 2;
                } else if bytes[index] == b'*' && index + 1 < len && bytes[index + 1] == b'/' {
                    depth -= 1;
                    index += 2;
                } else {
                    index += 1;
                }
            }
            let comment_end = if depth == 0 {
                index.saturating_sub(2).max(start)
            } else {
                len
            };
            if stmt_start.is_none() && !is_conditional {
                if blank_lines_since_comment > 1 {
                    pending_comments.clear();
                }
                pending_comments.push_str(&contents[start..comment_end]);
                pending_comments.push('\n');
                blank_lines_since_comment = 0;
            }
            continue;
        }
        // Whitespace
        if b.is_ascii_whitespace() {
            if b == b'\n' && stmt_start.is_none() {
                blank_lines_since_comment += 1;
                if blank_lines_since_comment > 2 {
                    pending_comments.clear();
                }
            }
            index += 1;
            continue;
        }
        // Statement terminator
        if b == b';' {
            if let Some(start) = stmt_start.take() {
                let sql = contents[start..index].trim();
                if !sql.is_empty() {
                    let start_line =
                        u32::try_from(line_for_offset(&line_starts, start) + 1).unwrap_or(u32::MAX);
                    segments.push(SqlSegment {
                        leading_comments: std::mem::take(&mut pending_comments),
                        sql: sql.to_owned(),
                        start_line,
                    });
                }
            }
            pending_comments.clear();
            blank_lines_since_comment = 0;
            index += 1;
            continue;
        }
        if stmt_start.is_none() {
            stmt_start = Some(index);
        }
        // Single-quoted string literal
        if b == b'\'' {
            index = advance_sql_quoted(bytes, index, b'\'');
            continue;
        }
        // Double-quoted or backtick identifier
        if b == b'"' || b == b'`' {
            index = advance_sql_quoted(bytes, index, b);
            continue;
        }
        // Dollar-quoted Postgres string: $tag$...$tag$
        if b == b'$'
            && let Some(next_index) = advance_dollar_quoted(contents, index)
        {
            index = next_index;
            continue;
        }
        index += 1;
    }

    if let Some(start) = stmt_start {
        let sql = contents[start..].trim();
        if !sql.is_empty() {
            let start_line =
                u32::try_from(line_for_offset(&line_starts, start) + 1).unwrap_or(u32::MAX);
            segments.push(SqlSegment {
                leading_comments: pending_comments,
                sql: sql.to_owned(),
                start_line,
            });
        }
    }
    segments
}

fn advance_sql_quoted_body(bytes: &[u8], start: usize, quote: u8) -> (usize, usize) {
    let len = bytes.len();
    let mut index = start + 1;
    while index < len {
        let current = bytes[index];
        if current == b'\\' && quote == b'\'' && index + 1 < len {
            index += 2;
            continue;
        }
        if current == quote {
            if index + 1 < len && bytes[index + 1] == quote {
                index += 2;
                continue;
            }
            return (index + 1, index);
        }
        index += 1;
    }
    (len, len)
}

fn advance_sql_quoted(bytes: &[u8], start: usize, quote: u8) -> usize {
    advance_sql_quoted_body(bytes, start, quote).0
}

fn advance_dollar_quoted(text: &str, start: usize) -> Option<usize> {
    let rest = &text[start + 1..];
    let close_offset = rest.find('$')?;
    let tag = &rest[..close_offset];
    if !tag.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return None;
    }
    let marker = format!("${tag}$");
    let body_start = start + marker.len();
    let end_offset = text[body_start..].find(&marker)?;
    Some(body_start + end_offset + marker.len())
}

fn extract_sql_file(file_path: &str, contents: &str, lookup: &TableLookup) -> Vec<CodeTableLink> {
    let mut acc = FileLinkAccumulator::new(file_path);
    collect_sql_file(contents, lookup, &mut acc);
    acc.finish()
}

fn collect_sql_file(contents: &str, lookup: &TableLookup, acc: &mut FileLinkAccumulator<'_>) {
    for segment in split_sql_segments(contents) {
        let (tables, from_ast) = extract_sql_tables_with_source(&segment.sql, lookup);
        if tables.is_empty() {
            continue;
        }
        let origin = if from_ast {
            MatchOrigin::SqlAst
        } else {
            MatchOrigin::SqlLexical
        };
        let comment_terms = if acc.collect_terms {
            extract_comment_terms(&segment.leading_comments)
        } else {
            Vec::new()
        };
        for key in tables {
            acc.record(&key, None, origin, &comment_terms, Some(segment.start_line));
        }
    }
}

fn extract_sql_tables_with_source(sql: &str, lookup: &TableLookup) -> (Vec<ObjectKey>, bool) {
    if !sql.contains("/*!")
        && !sql.contains("/*M!")
        && let Some(tables) = extract_sql_tables_ast(sql, lookup)
    {
        return (tables, true);
    }
    if lookup.review {
        return (Vec::new(), false);
    }
    (extract_sql_tables_lexical(sql, lookup), false)
}

fn extract_sql_tables_with_fallback(sql: &str, lookup: &TableLookup) -> Vec<ObjectKey> {
    extract_sql_tables_with_source(sql, lookup).0
}

fn dialect(database_type: DatabaseType) -> &'static dyn Dialect {
    match database_type {
        DatabaseType::PostgreSql => &PostgreSqlDialect {},
        DatabaseType::MySql => &MySqlDialect {},
        DatabaseType::Sqlite => &SQLiteDialect {},
    }
}

// A script can change how a later name resolves. Both the column binder and
// the fallback table collector must stop at the same statement boundary.
struct ScopeChange;

fn changes_search_path(name: &ObjectName) -> bool {
    name.0
        .last()
        .and_then(sqlparser::ast::ObjectNamePart::as_ident)
        .is_some_and(|name| name.value.eq_ignore_ascii_case("set_config"))
}

impl Visitor for ScopeChange {
    type Break = ();

    fn pre_visit_statement(&mut self, statement: &Statement) -> ControlFlow<()> {
        match statement {
            Statement::Query(_)
            | Statement::Insert(_)
            | Statement::Update(_)
            | Statement::Delete(_)
            | Statement::Merge(_) => ControlFlow::Continue(()),
            _ => ControlFlow::Break(()),
        }
    }

    fn pre_visit_select(&mut self, select: &Select) -> ControlFlow<()> {
        if select.into.is_some() {
            return ControlFlow::Break(());
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_expr(&mut self, expr: &sqlparser::ast::Expr) -> ControlFlow<()> {
        if let sqlparser::ast::Expr::Function(f) = expr
            && changes_search_path(&f.name)
        {
            return ControlFlow::Break(());
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_table_factor(&mut self, factor: &TableFactor) -> ControlFlow<()> {
        // FROM [LATERAL] fn(...) holds the name on the relation itself.
        match factor {
            TableFactor::Table {
                name,
                args: Some(_),
                ..
            }
            | TableFactor::Function { name, .. }
                if changes_search_path(name) =>
            {
                ControlFlow::Break(())
            }
            _ => ControlFlow::Continue(()),
        }
    }
}

pub(super) fn parse_reference_sql(
    sql: &str,
    database_type: DatabaseType,
) -> Option<(Vec<Statement>, bool)> {
    if sql.contains("/*!") || sql.contains("/*M!") {
        return None;
    }
    let dialect = dialect(database_type);
    let tokens = Tokenizer::new(dialect, sql).tokenize().ok()?;
    // A byte cap alone cannot bound the depth of a flat expression tree.
    if tokens.len() > 16_384
        || tokens
            .split(|token| matches!(token, Token::SemiColon))
            .any(|statement| {
                statement
                    .iter()
                    .filter(|token| !matches!(token, Token::Whitespace(_)))
                    .count()
                    > 512
            })
    {
        return None;
    }
    let mut statements = Parser::new(dialect)
        .with_recursion_limit(32)
        .with_tokens(tokens)
        .parse_statements()
        .ok()?;
    let cutoff = statements
        .iter()
        .position(|statement| statement.visit(&mut ScopeChange).is_break());
    if let Some(index) = cutoff {
        statements.truncate(index);
    }
    Some((statements, cutoff.is_some()))
}

fn extract_sql_tables_ast(sql: &str, lookup: &TableLookup) -> Option<Vec<ObjectKey>> {
    let statements = if lookup.review {
        parse_reference_sql(sql, lookup.database_type)?.0
    } else {
        Parser::parse_sql(dialect(lookup.database_type), sql).ok()?
    };
    Some(collect_statement_tables(&statements, lookup))
}

fn collect_statement_tables(statements: &[Statement], lookup: &TableLookup) -> Vec<ObjectKey> {
    let mut collector = SqlAstCollector {
        lookup,
        found: BTreeSet::new(),
    };
    for statement in statements {
        collector.visit_statement(statement);
    }
    collector.found.into_iter().collect()
}

struct SqlAstCollector<'a> {
    lookup: &'a TableLookup,
    found: BTreeSet<ObjectKey>,
}

impl SqlAstCollector<'_> {
    fn shadow_key(&self, name: &str) -> String {
        match self.lookup.database_type {
            DatabaseType::MySql | DatabaseType::Sqlite => name.to_ascii_lowercase(),
            DatabaseType::PostgreSql => name.to_owned(),
        }
    }

    fn ident_value(&self, ident: &Ident) -> String {
        match self.lookup.database_type {
            DatabaseType::PostgreSql if ident.quote_style.is_none() => {
                ident.value.to_ascii_lowercase()
            }
            DatabaseType::Sqlite => ident.value.to_ascii_lowercase(),
            _ => ident.value.clone(),
        }
    }

    fn record_object_name(&mut self, name: &ObjectName, shadowed: &HashSet<String>) {
        let Some(parts) = name
            .0
            .iter()
            .map(|part| part.as_ident().map(|id| self.ident_value(id)))
            .collect::<Option<Vec<_>>>()
        else {
            return;
        };
        let resolved = match parts.as_slice() {
            [table] if !shadowed.contains(&self.shadow_key(table)) => {
                self.lookup.resolve(None, table)
            }
            [_, _, _] if self.lookup.review => Vec::new(),
            [schema, table] | [_, schema, table] => self.lookup.resolve(Some(schema), table),
            _ => Vec::new(),
        };
        for key in resolved {
            self.found.insert(key.clone());
        }
    }

    fn visit_statement(&mut self, statement: &Statement) {
        let empty = HashSet::new();
        match statement {
            Statement::Query(query) => self.visit_query(query, &empty),
            Statement::Insert(insert) => {
                if let TableObject::TableName(name) = &insert.table {
                    self.record_object_name(name, &empty);
                }
                if let Some(source) = &insert.source {
                    self.visit_query(source, &empty);
                }
            }
            Statement::Update(update) => {
                self.visit_table_with_joins(&update.table, &empty);
                if let Some(from) = &update.from {
                    let tables = match from {
                        UpdateTableFromKind::BeforeSet(tables)
                        | UpdateTableFromKind::AfterSet(tables) => tables,
                    };
                    for table in tables {
                        self.visit_table_with_joins(table, &empty);
                    }
                }
                if let Some(selection) = &update.selection {
                    self.visit_expr_subqueries(selection, &empty);
                }
            }
            Statement::Delete(delete) => {
                // In MySQL multi-table deletes these can be aliases for
                // relations declared in FROM (or in USING for the second form).
                if !self.lookup.review {
                    for table in &delete.tables {
                        self.record_object_name(table, &empty);
                    }
                }
                let from_tables = match &delete.from {
                    FromTable::WithFromKeyword(tables) | FromTable::WithoutKeyword(tables) => {
                        tables
                    }
                };
                if !(self.lookup.review
                    && self.lookup.database_type == DatabaseType::MySql
                    && delete.using.is_some())
                {
                    for table in from_tables {
                        self.visit_table_with_joins(table, &empty);
                    }
                }
                if let Some(using) = &delete.using {
                    for table in using {
                        self.visit_table_with_joins(table, &empty);
                    }
                }
                if let Some(selection) = &delete.selection {
                    self.visit_expr_subqueries(selection, &empty);
                }
            }
            Statement::Merge(merge) => {
                self.visit_table_factor(&merge.table, &empty);
                self.visit_table_factor(&merge.source, &empty);
            }
            Statement::CreateView(view) => {
                self.visit_query(&view.query, &empty);
            }
            Statement::CreateTable(table) => {
                self.record_object_name(&table.name, &empty);
                if let Some(query) = &table.query {
                    self.visit_query(query, &empty);
                }
            }
            Statement::AlterTable(alter) => {
                self.record_object_name(&alter.name, &empty);
            }
            _ => {}
        }
    }

    fn visit_query(&mut self, query: &Query, inherited: &HashSet<String>) {
        let mut shadowed = inherited.clone();
        if let Some(with) = &query.with {
            if with.recursive {
                for cte in &with.cte_tables {
                    let name = self.ident_value(&cte.alias.name);
                    shadowed.insert(self.shadow_key(&name));
                }
            }
            for cte in &with.cte_tables {
                self.visit_query(&cte.query, &shadowed);
                let name = self.ident_value(&cte.alias.name);
                shadowed.insert(self.shadow_key(&name));
            }
        }
        self.visit_set_expr(&query.body, &shadowed);
    }

    fn visit_set_expr(&mut self, set: &SetExpr, shadowed: &HashSet<String>) {
        match set {
            SetExpr::Select(select) => self.visit_select(select, shadowed),
            SetExpr::Query(query) => self.visit_query(query, shadowed),
            SetExpr::SetOperation { left, right, .. } => {
                self.visit_set_expr(left, shadowed);
                self.visit_set_expr(right, shadowed);
            }
            _ => {}
        }
    }

    fn visit_select(&mut self, select: &Select, shadowed: &HashSet<String>) {
        for source in &select.from {
            self.visit_table_with_joins(source, shadowed);
        }
        if let Some(selection) = &select.selection {
            self.visit_expr_subqueries(selection, shadowed);
        }
        if let Some(having) = &select.having {
            self.visit_expr_subqueries(having, shadowed);
        }
        for item in &select.projection {
            self.visit_expr_subqueries(item, shadowed);
        }
    }

    fn visit_table_with_joins(&mut self, table: &TableWithJoins, shadowed: &HashSet<String>) {
        self.visit_table_factor(&table.relation, shadowed);
        for join in &table.joins {
            self.visit_table_factor(&join.relation, shadowed);
        }
    }

    fn visit_table_factor(&mut self, factor: &TableFactor, shadowed: &HashSet<String>) {
        match factor {
            TableFactor::Table {
                name, args: None, ..
            } => self.record_object_name(name, shadowed),
            TableFactor::Derived { subquery, .. } => self.visit_query(subquery, shadowed),
            TableFactor::NestedJoin {
                table_with_joins, ..
            } => self.visit_table_with_joins(table_with_joins, shadowed),
            _ => {}
        }
    }

    fn visit_expr_subqueries<T: Visit>(&mut self, node: &T, shadowed: &HashSet<String>) {
        struct SubqueryFinder<'a, 'b> {
            collector: &'a mut SqlAstCollector<'b>,
            shadowed: &'a HashSet<String>,
            depth: usize,
        }
        impl Visitor for SubqueryFinder<'_, '_> {
            type Break = ();

            fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<()> {
                if self.depth == 0 {
                    self.collector.visit_query(query, self.shadowed);
                }
                self.depth += 1;
                ControlFlow::Continue(())
            }

            fn post_visit_query(&mut self, _: &Query) -> ControlFlow<()> {
                self.depth -= 1;
                ControlFlow::Continue(())
            }
        }
        let mut finder = SubqueryFinder {
            collector: self,
            shadowed,
            depth: 0,
        };
        let _ = node.visit(&mut finder);
    }
}

#[derive(Debug, PartialEq, Eq)]
enum SqlLexToken {
    Word(String),
    QuotedIdent(String),
    Dot,
    Comma,
    LParen,
    RParen,
    Other,
}

impl SqlLexToken {
    fn ident(&self) -> Option<&str> {
        match self {
            Self::Word(word) | Self::QuotedIdent(word) => Some(word.as_str()),
            _ => None,
        }
    }

    fn is_keyword(&self, expected: &str) -> bool {
        matches!(self, Self::Word(word) if word.eq_ignore_ascii_case(expected))
    }
}

fn lex_sql_for_tables(sql: &str) -> Vec<SqlLexToken> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut index = 0;
    let mut tokens = Vec::new();

    while index < len {
        let b = bytes[index];
        if b.is_ascii_whitespace() {
            index += 1;
            continue;
        }
        if b == b'-' && index + 1 < len && bytes[index + 1] == b'-' {
            index += 2;
            while index < len && bytes[index] != b'\n' {
                index += 1;
            }
            continue;
        }
        if b == b'/' && index + 1 < len && bytes[index + 1] == b'*' {
            index += 2;
            while index + 1 < len && !(bytes[index] == b'*' && bytes[index + 1] == b'/') {
                index += 1;
            }
            index = (index + 2).min(len);
            continue;
        }
        // Skip string literals
        if b == b'\'' {
            index = advance_sql_quoted(bytes, index, b'\'');
            tokens.push(SqlLexToken::Other);
            continue;
        }
        if b == b'$'
            && let Some(next_index) = advance_dollar_quoted(sql, index)
        {
            index = next_index;
            tokens.push(SqlLexToken::Other);
            continue;
        }
        if b == b'"' || b == b'`' {
            let (end, body_end) = advance_sql_quoted_body(bytes, index, b);
            let inner = if index < body_end {
                sql[index + 1..body_end].to_owned()
            } else {
                String::new()
            };
            tokens.push(SqlLexToken::QuotedIdent(inner));
            index = end;
            continue;
        }
        if b == b'[' {
            let start = index + 1;
            index += 1;
            while index < len && bytes[index] != b']' {
                index += 1;
            }
            tokens.push(SqlLexToken::QuotedIdent(sql[start..index].to_owned()));
            if index < len {
                index += 1;
            }
            continue;
        }
        match b {
            b'.' => {
                tokens.push(SqlLexToken::Dot);
                index += 1;
            }
            b',' => {
                tokens.push(SqlLexToken::Comma);
                index += 1;
            }
            b'(' => {
                tokens.push(SqlLexToken::LParen);
                index += 1;
            }
            b')' => {
                tokens.push(SqlLexToken::RParen);
                index += 1;
            }
            _ if b.is_ascii_alphabetic() || b == b'_' => {
                let start = index;
                index += 1;
                while index < len
                    && (bytes[index].is_ascii_alphanumeric()
                        || bytes[index] == b'_'
                        || bytes[index] == b'$')
                {
                    index += 1;
                }
                tokens.push(SqlLexToken::Word(sql[start..index].to_owned()));
            }
            _ => {
                tokens.push(SqlLexToken::Other);
                index += 1;
            }
        }
    }
    tokens
}

fn extract_cte_names_lexical(tokens: &[SqlLexToken]) -> HashSet<String> {
    let mut ctes = HashSet::new();
    let mut index = 0;
    while index < tokens.len() {
        if tokens[index].is_keyword("WITH") {
            let mut cursor = index + 1;
            if tokens
                .get(cursor)
                .is_some_and(|t| t.is_keyword("RECURSIVE"))
            {
                cursor += 1;
            }
            while let Some(name) = tokens.get(cursor).and_then(SqlLexToken::ident) {
                cursor += 1;
                // Optional column list: cte_name (col1, col2) AS (
                if tokens.get(cursor) == Some(&SqlLexToken::LParen) {
                    cursor = skip_balanced_parens(tokens, cursor);
                }
                if !tokens.get(cursor).is_some_and(|t| t.is_keyword("AS")) {
                    break;
                }
                cursor += 1;
                // Optional Postgres MATERIALIZED / NOT MATERIALIZED
                if tokens.get(cursor).is_some_and(|t| t.is_keyword("NOT")) {
                    cursor += 1;
                }
                if tokens
                    .get(cursor)
                    .is_some_and(|t| t.is_keyword("MATERIALIZED"))
                {
                    cursor += 1;
                }
                if tokens.get(cursor) != Some(&SqlLexToken::LParen) {
                    break;
                }
                ctes.insert(name.to_ascii_lowercase());
                cursor = skip_balanced_parens(tokens, cursor);
                if tokens.get(cursor) == Some(&SqlLexToken::Comma) {
                    cursor += 1;
                    continue;
                }
                break;
            }
            index = cursor;
        } else {
            index += 1;
        }
    }
    ctes
}

fn skip_balanced_parens(tokens: &[SqlLexToken], start: usize) -> usize {
    if tokens.get(start) != Some(&SqlLexToken::LParen) {
        return start;
    }
    let mut depth = 0usize;
    let mut cursor = start;
    while cursor < tokens.len() {
        match tokens[cursor] {
            SqlLexToken::LParen => depth += 1,
            SqlLexToken::RParen => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return cursor + 1;
                }
            }
            _ => {}
        }
        cursor += 1;
    }
    tokens.len()
}

fn extract_sql_tables_lexical(sql: &str, lookup: &TableLookup) -> Vec<ObjectKey> {
    let tokens = lex_sql_for_tables(sql);
    let ctes = extract_cte_names_lexical(&tokens);
    let mut found = BTreeSet::new();
    let mut index = 0;

    while index < tokens.len() {
        let is_trigger = tokens[index].is_keyword("FROM")
            || tokens[index].is_keyword("JOIN")
            || tokens[index].is_keyword("INTO")
            || tokens[index].is_keyword("UPDATE");
        if !is_trigger {
            index += 1;
            continue;
        }
        let mut cursor = index + 1;
        while tokens.get(cursor).is_some_and(|tok| {
            tok.is_keyword("ONLY")
                || tok.is_keyword("LATERAL")
                || tok.is_keyword("LOW_PRIORITY")
                || tok.is_keyword("IGNORE")
                || tok.is_keyword("OR")
                || tok.is_keyword("REPLACE")
                || tok.is_keyword("ABORT")
                || tok.is_keyword("FAIL")
                || tok.is_keyword("ROLLBACK")
        }) {
            cursor += 1;
        }
        if let Some((parts, next_cursor)) = read_qualified_ident(&tokens, cursor) {
            resolve_lexical_parts(&parts, &ctes, lookup, &mut found);
            index = next_cursor;
        } else {
            index = cursor.max(index + 1);
        }
    }
    found.into_iter().collect()
}

fn read_qualified_ident(tokens: &[SqlLexToken], start: usize) -> Option<(Vec<&str>, usize)> {
    let first = tokens.get(start)?;
    if matches!(first, SqlLexToken::Word(word) if is_sql_clause_keyword(word)) {
        return None;
    }
    let mut parts = vec![first.ident()?];
    let mut cursor = start + 1;
    while parts.len() < 3 && tokens.get(cursor) == Some(&SqlLexToken::Dot) {
        let Some(next) = tokens.get(cursor + 1).and_then(SqlLexToken::ident) else {
            break;
        };
        parts.push(next);
        cursor += 2;
    }
    // Skip table-valued function calls like unnest(...) / generate_series(...)
    if tokens.get(cursor) == Some(&SqlLexToken::LParen) && parts.len() == 1 {
        return None;
    }
    Some((parts, cursor))
}

fn resolve_lexical_parts(
    parts: &[&str],
    ctes: &HashSet<String>,
    lookup: &TableLookup,
    found: &mut BTreeSet<ObjectKey>,
) {
    let resolved = match parts {
        [table] if !ctes.contains(&table.to_ascii_lowercase()) => lookup.resolve(None, table),
        [schema, table] | [_, schema, table] => lookup.resolve(Some(schema), table),
        _ => Vec::new(),
    };
    for key in resolved {
        found.insert(key.clone());
    }
}

fn is_sql_clause_keyword(word: &str) -> bool {
    matches!(
        word.to_ascii_uppercase().as_str(),
        "SELECT"
            | "WHERE"
            | "SET"
            | "VALUES"
            | "GROUP"
            | "ORDER"
            | "HAVING"
            | "LIMIT"
            | "OFFSET"
            | "UNION"
            | "EXCEPT"
            | "INTERSECT"
            | "ON"
            | "USING"
            | "CASE"
            | "WHEN"
            | "THEN"
            | "ELSE"
            | "END"
            | "AND"
            | "OR"
            | "NOT"
            | "NULL"
            | "TRUE"
            | "FALSE"
            | "DEFAULT"
            | "LATERAL"
            | "DUAL"
    )
}

// =============================================================================
// Code file extraction (ORM annotations, macros, schemas, embedded SQL)
// =============================================================================

struct StringLiteralSpan {
    line: usize,
    content: String,
}

struct CodeLexResult {
    strings: Vec<StringLiteralSpan>,
    comment_ranges: Vec<(usize, usize)>,
}

fn lex_code_literals_and_comments(content: &str, lang: CodeLang) -> CodeLexResult {
    let bytes = content.as_bytes();
    let len = bytes.len();
    let mut index = 0;
    let mut line = 0usize;
    let mut strings = Vec::new();
    let mut comment_ranges = Vec::new();
    let hash_comments = matches!(lang, CodeLang::Python | CodeLang::Ruby | CodeLang::Graphql);
    let slash_comments = !hash_comments;

    while index < len {
        let b = bytes[index];
        if b == b'\n' {
            line += 1;
            index += 1;
            continue;
        }
        if slash_comments && b == b'/' && index + 1 < len && bytes[index + 1] == b'/' {
            let end = advance_line_comment(bytes, index + 2);
            comment_ranges.push((index, end));
            index = end;
            continue;
        }
        if slash_comments && b == b'/' && index + 1 < len && bytes[index + 1] == b'*' {
            let (end, newlines) = advance_block_comment(bytes, index + 2);
            comment_ranges.push((index, end));
            line += newlines;
            index = end;
            continue;
        }
        if hash_comments && b == b'#' {
            let end = advance_line_comment(bytes, index + 1);
            comment_ranges.push((index, end));
            index = end;
            continue;
        }
        if lang == CodeLang::Rust
            && b == b'r'
            && (index == 0 || !bytes[index - 1].is_ascii_alphanumeric() && bytes[index - 1] != b'_')
            && let Some((lit, end, newlines)) = read_rust_raw_string(content, index)
        {
            strings.push(StringLiteralSpan { line, content: lit });
            line += newlines;
            index = end;
            continue;
        }
        if matches!(
            lang,
            CodeLang::Python | CodeLang::JavaKotlin | CodeLang::Graphql
        ) && (b == b'"' || b == b'\'')
            && index + 2 < len
            && bytes[index + 1] == b
            && bytes[index + 2] == b
        {
            let (lit, end, newlines) = read_triple_quoted_string(content, index, b);
            strings.push(StringLiteralSpan { line, content: lit });
            line += newlines;
            index = end;
            continue;
        }
        let is_quote = match b {
            b'"' => true,
            b'\'' => lang != CodeLang::Rust,
            b'`' => matches!(lang, CodeLang::TsJs | CodeLang::Go),
            _ => false,
        };
        if is_quote {
            let (lit, end, newlines) = read_standard_string(content, index, b);
            strings.push(StringLiteralSpan { line, content: lit });
            line += newlines;
            index = end;
            continue;
        }
        index += 1;
    }

    CodeLexResult {
        strings,
        comment_ranges,
    }
}

fn advance_line_comment(bytes: &[u8], mut index: usize) -> usize {
    while index < bytes.len() && bytes[index] != b'\n' {
        index += 1;
    }
    index
}

fn advance_block_comment(bytes: &[u8], mut index: usize) -> (usize, usize) {
    let mut newlines = 0usize;
    while index + 1 < bytes.len() && !(bytes[index] == b'*' && bytes[index + 1] == b'/') {
        if bytes[index] == b'\n' {
            newlines += 1;
        }
        index += 1;
    }
    ((index + 2).min(bytes.len()), newlines)
}

fn read_triple_quoted_string(content: &str, start: usize, quote: u8) -> (String, usize, usize) {
    let bytes = content.as_bytes();
    let len = bytes.len();
    let body_start = start + 3;
    let mut index = body_start;
    let mut body_end = len;
    let mut newlines = 0usize;
    while index < len {
        if bytes[index] == b'\\' && index + 1 < len {
            if bytes[index + 1] == b'\n' {
                newlines += 1;
            }
            index += 2;
            continue;
        }
        if bytes[index] == quote
            && index + 2 < len
            && bytes[index + 1] == quote
            && bytes[index + 2] == quote
        {
            body_end = index;
            index += 3;
            break;
        }
        if bytes[index] == b'\n' {
            newlines += 1;
        }
        index += 1;
    }
    (content[body_start..body_end].to_owned(), index, newlines)
}

fn read_standard_string(content: &str, start: usize, quote: u8) -> (String, usize, usize) {
    let bytes = content.as_bytes();
    let len = bytes.len();
    let body_start = start + 1;
    let mut index = body_start;
    let mut body_end = len;
    let mut newlines = 0usize;
    while index < len {
        if bytes[index] == b'\\' && quote != b'`' && index + 1 < len {
            if bytes[index + 1] == b'\n' {
                newlines += 1;
            }
            index += 2;
            continue;
        }
        if bytes[index] == quote {
            body_end = index;
            index += 1;
            break;
        }
        if bytes[index] == b'\n' {
            newlines += 1;
            if quote != b'`' {
                body_end = index;
                index += 1;
                break;
            }
        }
        index += 1;
    }
    (content[body_start..body_end].to_owned(), index, newlines)
}

fn read_rust_raw_string(content: &str, start: usize) -> Option<(String, usize, usize)> {
    let bytes = content.as_bytes();
    let mut cursor = start + 1;
    let mut hashes = 0usize;
    while cursor < bytes.len() && bytes[cursor] == b'#' {
        hashes += 1;
        cursor += 1;
    }
    if bytes.get(cursor) != Some(&b'"') {
        return None;
    }
    let body_start = cursor + 1;
    let mut closing = String::with_capacity(1 + hashes);
    closing.push('"');
    for _ in 0..hashes {
        closing.push('#');
    }
    let rel_end = content[body_start..].find(&closing)?;
    let body = &content[body_start..body_start + rel_end];
    let newlines = body.bytes().filter(|&b| b == b'\n').count();
    Some((
        body.to_owned(),
        body_start + rel_end + closing.len(),
        newlines,
    ))
}

fn offset_in_ranges(offset: usize, ranges: &[(usize, usize)]) -> bool {
    let pos = ranges.partition_point(|&(_, end)| end <= offset);
    ranges
        .get(pos)
        .is_some_and(|&(start, end)| offset >= start && offset < end)
}

fn build_line_starts(content: &str) -> Vec<usize> {
    std::iter::once(0)
        .chain(content.match_indices('\n').map(|(pos, _)| pos + 1))
        .collect()
}

fn line_for_offset(line_starts: &[usize], offset: usize) -> usize {
    line_starts
        .partition_point(|&start| start <= offset)
        .saturating_sub(1)
}

#[derive(Clone, Copy)]
enum SymbolDirection {
    Forward,
    Enclosing,
    GoReceiver,
}

struct OrmRegexSpec {
    regex: Regex,
    direction: SymbolDirection,
    schema_group: Option<usize>,
    table_group: usize,
}

const ORM_PATTERNS: &[(&str, SymbolDirection, Option<usize>, usize)] = &[
    (
        r#"@(?:Entity|Table|TableName)\s*\(\s*["'`]([A-Za-z_][A-Za-z0-9_.$]*)["'`]"#,
        SymbolDirection::Forward,
        None,
        1,
    ),
    (
        r#"@(?:Entity|Table|TableName)\s*\([^)\n]*?\bschema\s*[:=]\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`][^)\n]*?\b(?:name|tableName|value)\s*[:=]\s*["'`]([A-Za-z_][A-Za-z0-9_.$]*)["'`]"#,
        SymbolDirection::Forward,
        Some(1),
        2,
    ),
    (
        r#"@(?:Entity|Table|TableName)\s*\([^)\n]*?\b(?:name|tableName|value)\s*[:=]\s*["'`]([A-Za-z_][A-Za-z0-9_.$]*)["'`](?:[^)\n]*?\bschema\s*[:=]\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`])?"#,
        SymbolDirection::Forward,
        Some(2),
        1,
    ),
    (
        r#"#\[(?:(?:diesel|sea_orm)\s*\([^\]\n]*?)?\btable_name\s*=\s*(?:["']([A-Za-z_][A-Za-z0-9_.$]*)["']|(?:[A-Za-z_][A-Za-z0-9_]*::)*([A-Za-z_][A-Za-z0-9_]*))"#,
        SymbolDirection::Forward,
        None,
        1,
    ),
    (
        r#"\[Table\s*\(\s*"([A-Za-z_][A-Za-z0-9_.$]*)"(?:\s*,\s*Schema\s*=\s*"([A-Za-z_][A-Za-z0-9_]*)")?"#,
        SymbolDirection::Forward,
        Some(2),
        1,
    ),
    (
        r#"(?:#\[|@)ORM\\Table\s*\([^)\n]*?\bname\s*[:=]\s*["']([A-Za-z_][A-Za-z0-9_.$]*)["']"#,
        SymbolDirection::Forward,
        None,
        1,
    ),
    (
        r#"\b__tablename__\s*=\s*["']([A-Za-z_][A-Za-z0-9_.$]*)["']"#,
        SymbolDirection::Enclosing,
        None,
        1,
    ),
    (
        r#"\bdb_table\s*=\s*["']([A-Za-z_][A-Za-z0-9_.$]*)["']"#,
        SymbolDirection::Enclosing,
        None,
        1,
    ),
    (
        r#"(?:\btableName\s*[:=]|(?:\bself\.)?\btable_name\s*[:=]|\$table\s*=)\s*["'`]([A-Za-z_][A-Za-z0-9_.$]*)["'`]"#,
        SymbolDirection::Enclosing,
        None,
        1,
    ),
    (
        r#"(?:\b(?:pgTable|mysqlTable|sqliteTable)\s*\(|\bToTable\s*\()\s*["'`]([A-Za-z_][A-Za-z0-9_.$]*)["'`]"#,
        SymbolDirection::Enclosing,
        None,
        1,
    ),
    (
        r#"@@map\s*\(\s*"([A-Za-z_][A-Za-z0-9_.$]*)"\s*\)"#,
        SymbolDirection::Enclosing,
        None,
        1,
    ),
    (
        r#"func\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\s+)?\*?([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*TableName\s*\(\s*\)\s*string\s*\{\s*return\s*["'`]([A-Za-z_][A-Za-z0-9_.$]*)["'`]"#,
        SymbolDirection::GoReceiver,
        None,
        2,
    ),
    (
        r#"bun:"[^"\n]*\btable:([A-Za-z_][A-Za-z0-9_.$]*)"#,
        SymbolDirection::Enclosing,
        None,
        1,
    ),
];

fn orm_regexes() -> &'static [OrmRegexSpec] {
    static SPECS: OnceLock<Vec<OrmRegexSpec>> = OnceLock::new();
    SPECS.get_or_init(|| {
        ORM_PATTERNS
            .iter()
            .map(
                |&(pattern, direction, schema_group, table_group)| OrmRegexSpec {
                    regex: Regex::new(pattern).expect("valid static ORM regex"),
                    direction,
                    schema_group,
                    table_group,
                },
            )
            .collect()
    })
}

fn extract_code_file(
    file_path: &str,
    content: &str,
    lang: CodeLang,
    lookup: &TableLookup,
) -> Vec<CodeTableLink> {
    let mut acc = FileLinkAccumulator::new(file_path);
    collect_code_file(content, lang, lookup, &mut acc);
    acc.finish()
}

fn collect_code_file(
    content: &str,
    lang: CodeLang,
    lookup: &TableLookup,
    acc: &mut FileLinkAccumulator<'_>,
) {
    let lines: Vec<&str> = content.lines().collect();
    let line_starts = build_line_starts(content);
    let lexed = lex_code_literals_and_comments(content, lang);

    // 1. ORM annotations / attributes / model directives
    extract_orm_links(
        content,
        &lines,
        &line_starts,
        &lexed.comment_ranges,
        lang,
        lookup,
        acc,
    );

    // 2. Prisma model declarations whose model name directly matches a table
    if lang == CodeLang::Prisma {
        extract_prisma_direct_models(&lines, &line_starts, &lexed.comment_ranges, lookup, acc);
    }

    // 3. Embedded SQL strings inside code
    extract_embedded_sql_links(
        &lines,
        &line_starts,
        &lexed.comment_ranges,
        &lexed.strings,
        lang,
        lookup,
        acc,
    );
}

fn extract_orm_links(
    content: &str,
    lines: &[&str],
    line_starts: &[usize],
    comment_ranges: &[(usize, usize)],
    lang: CodeLang,
    lookup: &TableLookup,
    acc: &mut FileLinkAccumulator<'_>,
) {
    for spec in orm_regexes() {
        for caps in spec.regex.captures_iter(content) {
            let Some(whole) = caps.get(0) else {
                continue;
            };
            if offset_in_ranges(whole.start(), comment_ranges) {
                continue;
            }
            let table_raw = caps
                .get(spec.table_group)
                .or_else(|| caps.get(2))
                .map(|m| m.as_str());
            let Some(table_raw) = table_raw else {
                continue;
            };
            let schema_raw = spec
                .schema_group
                .and_then(|group| caps.get(group))
                .map(|m| m.as_str());

            let resolved = if schema_raw.is_some() {
                lookup.resolve(schema_raw, table_raw)
            } else {
                lookup.resolve_raw(table_raw)
            };
            if resolved.is_empty() {
                continue;
            }
            let line_idx = line_for_offset(line_starts, whole.start());
            let (symbol, comment_terms) = match spec.direction {
                SymbolDirection::Forward => {
                    let (sym, decl_line) =
                        find_forward_symbol(lines, line_starts, comment_ranges, line_idx);
                    let terms = if acc.collect_terms {
                        let anchor = find_attribute_block_top(lines, line_idx);
                        let comments = collect_doc_comments_above(lines, anchor);
                        let mut extra = if lang == CodeLang::Python {
                            collect_python_docstring_after(lines, decl_line.unwrap_or(line_idx))
                        } else {
                            String::new()
                        };
                        if !comments.is_empty() {
                            extra.insert(0, '\n');
                            extra.insert_str(0, &comments);
                        }
                        extract_comment_terms(&extra)
                    } else {
                        Vec::new()
                    };
                    (sym, terms)
                }
                SymbolDirection::Enclosing => {
                    let (sym, sym_line) =
                        find_enclosing_symbol(lines, line_starts, comment_ranges, line_idx, lang);
                    let terms = if acc.collect_terms {
                        let mut doc = String::new();
                        if let Some(decl_line) = sym_line {
                            let anchor = find_attribute_block_top(lines, decl_line);
                            doc.push_str(&collect_doc_comments_above(lines, anchor));
                            if lang == CodeLang::Python {
                                let py_doc = collect_python_docstring_after(lines, decl_line);
                                if !py_doc.is_empty() {
                                    doc.push('\n');
                                    doc.push_str(&py_doc);
                                }
                            }
                        }
                        let local_comment = collect_doc_comments_above(lines, line_idx);
                        if !local_comment.is_empty() {
                            doc.push('\n');
                            doc.push_str(&local_comment);
                        }
                        extract_comment_terms(&doc)
                    } else {
                        Vec::new()
                    };
                    (sym, terms)
                }
                SymbolDirection::GoReceiver => {
                    let sym = caps.get(1).map(|m| m.as_str().to_owned());
                    let terms = if acc.collect_terms {
                        let comments = collect_doc_comments_above(lines, line_idx);
                        extract_comment_terms(&comments)
                    } else {
                        Vec::new()
                    };
                    (sym, terms)
                }
            };
            let match_line = u32::try_from(line_idx + 1).ok();
            for key in resolved {
                acc.record(
                    key,
                    symbol.clone(),
                    MatchOrigin::OrmDeclared,
                    &comment_terms,
                    match_line,
                );
            }
        }
    }
}

fn extract_prisma_direct_models(
    lines: &[&str],
    line_starts: &[usize],
    comment_ranges: &[(usize, usize)],
    lookup: &TableLookup,
    acc: &mut FileLinkAccumulator<'_>,
) {
    static MODEL_RE: OnceLock<Regex> = OnceLock::new();
    let re = MODEL_RE
        .get_or_init(|| Regex::new(r"^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{").expect("regex"));
    for (idx, line) in lines.iter().enumerate() {
        let Some(caps) = re.captures(line) else {
            continue;
        };
        let Some(name_match) = caps.get(1) else {
            continue;
        };
        if let Some(&line_start) = line_starts.get(idx)
            && offset_in_ranges(line_start + name_match.start(), comment_ranges)
        {
            continue;
        }
        let name = name_match.as_str();
        let resolved = lookup.resolve(None, name);
        if resolved.is_empty() {
            continue;
        }
        let terms = if acc.collect_terms {
            let comments = collect_doc_comments_above(lines, idx);
            extract_comment_terms(&comments)
        } else {
            Vec::new()
        };
        let match_line = u32::try_from(idx + 1).ok();
        for key in resolved {
            acc.record(
                key,
                Some(name.to_owned()),
                MatchOrigin::OrmConvention,
                &terms,
                match_line,
            );
        }
    }
}

fn extract_embedded_sql_links(
    lines: &[&str],
    line_starts: &[usize],
    comment_ranges: &[(usize, usize)],
    strings: &[StringLiteralSpan],
    lang: CodeLang,
    lookup: &TableLookup,
    acc: &mut FileLinkAccumulator<'_>,
) {
    for span in strings {
        if !looks_like_embedded_sql(&span.content) {
            continue;
        }
        let tables = extract_sql_tables_with_fallback(&span.content, lookup);
        if tables.is_empty() {
            continue;
        }
        let (symbol, sym_line) =
            find_enclosing_symbol(lines, line_starts, comment_ranges, span.line, lang);
        let comment_terms = if acc.collect_terms {
            let mut doc = collect_doc_comments_above(lines, span.line);
            if let Some(decl_line) = sym_line {
                let anchor = find_attribute_block_top(lines, decl_line);
                let sym_doc = collect_doc_comments_above(lines, anchor);
                if !sym_doc.is_empty() {
                    doc.push('\n');
                    doc.push_str(&sym_doc);
                }
                if lang == CodeLang::Python {
                    let py_doc = collect_python_docstring_after(lines, decl_line);
                    if !py_doc.is_empty() {
                        doc.push('\n');
                        doc.push_str(&py_doc);
                    }
                }
            }
            extract_comment_terms(&doc)
        } else {
            Vec::new()
        };
        let match_line = u32::try_from(span.line + 1).ok();
        for key in tables {
            acc.record(
                &key,
                symbol.clone(),
                MatchOrigin::EmbeddedSql,
                &comment_terms,
                match_line,
            );
        }
    }
}

fn looks_like_embedded_sql(text: &str) -> bool {
    if text.len() < 12 || text.len() > 16 * 1024 {
        return false;
    }
    let words: HashSet<String> = text
        .split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_')
        .filter(|word| !word.is_empty())
        .map(str::to_ascii_uppercase)
        .collect();
    let has_from = words.contains("FROM") && (words.contains("SELECT") || words.contains("DELETE"));
    let has_join = words.contains("JOIN")
        && (words.contains("ON") || words.contains("USING") || words.contains("SELECT"));
    let has_into = words.contains("INTO")
        && (words.contains("INSERT") || words.contains("REPLACE") || words.contains("MERGE"));
    let has_update = words.contains("UPDATE") && words.contains("SET");
    has_from || has_join || has_into || has_update
}

// =============================================================================
// Symbol & doc comment helpers
// =============================================================================

fn type_or_fn_symbol_on_line(
    line: &str,
    line_start: usize,
    comment_ranges: &[(usize, usize)],
) -> Option<String> {
    static DECL_RE: OnceLock<Regex> = OnceLock::new();
    let re = DECL_RE.get_or_init(|| {
        Regex::new(
            r"\b(?:class|struct|interface|record|enum|model|type|trait|fn|func|function|def)\s+([A-Za-z_][A-Za-z0-9_]*)",
        )
        .expect("valid symbol regex")
    });
    re.captures_iter(line).find_map(|caps| {
        let whole = caps.get(0)?;
        let name = caps.get(1)?;
        if offset_in_ranges(line_start + whole.start(), comment_ranges)
            || offset_in_ranges(line_start + name.start(), comment_ranges)
        {
            return None;
        }
        Some(name.as_str().to_owned())
    })
}

fn binding_symbol_on_line(
    line: &str,
    line_start: usize,
    comment_ranges: &[(usize, usize)],
) -> Option<String> {
    static CONST_RE: OnceLock<Regex> = OnceLock::new();
    let const_re = CONST_RE.get_or_init(|| {
        Regex::new(r"\b(?:export\s+)?(?:const|let|var|val)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=")
            .expect("valid const regex")
    });
    const_re.captures_iter(line).find_map(|caps| {
        let whole = caps.get(0)?;
        let name = caps.get(1)?;
        if offset_in_ranges(line_start + whole.start(), comment_ranges)
            || offset_in_ranges(line_start + name.start(), comment_ranges)
        {
            return None;
        }
        Some(name.as_str().to_owned())
    })
}

fn declaration_symbol_on_line(
    line: &str,
    line_start: usize,
    comment_ranges: &[(usize, usize)],
) -> Option<String> {
    type_or_fn_symbol_on_line(line, line_start, comment_ranges)
        .or_else(|| binding_symbol_on_line(line, line_start, comment_ranges))
}

fn find_forward_symbol(
    lines: &[&str],
    line_starts: &[usize],
    comment_ranges: &[(usize, usize)],
    start_line: usize,
) -> (Option<String>, Option<usize>) {
    let end = (start_line + 8).min(lines.len());
    for (idx, line) in lines.iter().enumerate().take(end).skip(start_line) {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('@')
            || trimmed.starts_with("#[")
            || trimmed.starts_with('[')
            || trimmed.starts_with("//")
        {
            continue;
        }
        let Some(&line_start) = line_starts.get(idx) else {
            continue;
        };
        if let Some(sym) = declaration_symbol_on_line(line, line_start, comment_ranges) {
            return (Some(sym), Some(idx));
        }
    }
    (None, None)
}

fn find_enclosing_symbol(
    lines: &[&str],
    line_starts: &[usize],
    comment_ranges: &[(usize, usize)],
    line_idx: usize,
    lang: CodeLang,
) -> (Option<String>, Option<usize>) {
    if let (Some(&line), Some(&line_start)) = (lines.get(line_idx), line_starts.get(line_idx))
        && let Some(sym) = declaration_symbol_on_line(line, line_start, comment_ranges)
    {
        return (Some(sym), Some(line_idx));
    }
    let start = line_idx.saturating_sub(40);
    for idx in (start..line_idx).rev() {
        let line = lines[idx];
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with('#') {
            continue;
        }
        let Some(&line_start) = line_starts.get(idx) else {
            continue;
        };
        if let Some(sym) = type_or_fn_symbol_on_line(line, line_start, comment_ranges) {
            // In Django/Tortoise Python models, skip nested `class Meta:` and keep searching upward.
            if lang == CodeLang::Python && sym == "Meta" {
                continue;
            }
            return (Some(sym), Some(idx));
        }
    }
    (None, None)
}

fn find_attribute_block_top(lines: &[&str], line_idx: usize) -> usize {
    let mut top = line_idx;
    while top > 0 {
        let prev = lines[top - 1].trim();
        if prev.starts_with('@')
            || prev.starts_with("#[")
            || (prev.starts_with('[') && prev.ends_with(']'))
        {
            top -= 1;
        } else {
            break;
        }
    }
    top
}

fn collect_doc_comments_above(lines: &[&str], anchor_line: usize) -> String {
    if anchor_line == 0 {
        return String::new();
    }
    let mut collected = Vec::new();
    let mut idx = anchor_line;
    let mut in_block_comment = false;

    while idx > 0 {
        idx -= 1;
        let trimmed = lines[idx].trim();
        if trimmed.is_empty() {
            if !in_block_comment && collected.is_empty() && anchor_line - idx <= 1 {
                continue;
            }
            break;
        }
        if in_block_comment {
            collected.push(trimmed);
            if trimmed.starts_with("/*") {
                in_block_comment = false;
            }
            continue;
        }
        if trimmed.ends_with("*/") {
            collected.push(trimmed);
            if !trimmed.starts_with("/*") {
                in_block_comment = true;
            }
            continue;
        }
        if trimmed.starts_with("///")
            || trimmed.starts_with("//!")
            || trimmed.starts_with("//")
            || (trimmed.starts_with('#') && !trimmed.starts_with("#["))
            || trimmed.starts_with("--")
        {
            collected.push(trimmed);
            continue;
        }
        break;
    }

    collected.reverse();
    collected.join("\n")
}

fn collect_python_docstring_after(lines: &[&str], class_line: usize) -> String {
    let Some(first_idx) = ((class_line + 1)..(class_line + 4).min(lines.len()))
        .find(|&idx| !lines[idx].trim().is_empty())
    else {
        return String::new();
    };
    let first = lines[first_idx].trim();
    let delim = if first.starts_with("\"\"\"") {
        "\"\"\""
    } else if first.starts_with("'''") {
        "'''"
    } else {
        return String::new();
    };
    let after_open = &first[3..];
    if let Some(close_pos) = after_open.find(delim) {
        return after_open[..close_pos].to_owned();
    }
    let mut out = String::from(after_open);
    for line in lines.iter().skip(first_idx + 1).take(6) {
        let trimmed = line.trim();
        if let Some(close_pos) = trimmed.find(delim) {
            out.push('\n');
            out.push_str(&trimmed[..close_pos]);
            break;
        }
        out.push('\n');
        out.push_str(trimmed);
    }
    out
}

// =============================================================================
// Business term extraction & normalization
// =============================================================================

fn extract_comment_terms(raw_comment: &str) -> Vec<String> {
    let mut terms = Vec::new();
    let mut seen = HashSet::new();
    for raw_line in raw_comment.lines() {
        let cleaned = strip_comment_decorations(raw_line);
        if cleaned.is_empty() || is_metadata_comment_line(&cleaned) {
            continue;
        }
        for segment in cleaned.split(|ch: char| {
            matches!(
                ch,
                ',' | ';'
                    | ':'
                    | '，'
                    | '。'
                    | '；'
                    | '：'
                    | '、'
                    | '（'
                    | '）'
                    | '('
                    | ')'
                    | '['
                    | ']'
                    | '|'
                    | '/'
                    | '—'
                    | '–'
                    | '!'
                    | '?'
                    | '！'
                    | '？'
                    | '='
                    | '\t'
            )
        }) {
            let trimmed = segment
                .trim()
                .trim_matches(|ch: char| matches!(ch, '.' | '-' | '*' | '"' | '\'' | '`'));
            if trimmed.is_empty() {
                continue;
            }
            if contains_cjk(trimmed) {
                for piece in trimmed.split_whitespace() {
                    let piece =
                        piece.trim_matches(|ch: char| matches!(ch, '.' | '-' | '*' | '"' | '\''));
                    if piece.chars().count() <= MAX_TERM_CHARS {
                        push_normalized_term(&mut terms, &mut seen, piece);
                    }
                }
            } else {
                let word_count = trimmed.split_whitespace().count();
                if word_count <= 3 && trimmed.chars().count() <= MAX_TERM_CHARS {
                    push_normalized_term(&mut terms, &mut seen, trimmed);
                } else {
                    for token in extract_identifier_terms(trimmed) {
                        push_normalized_term(&mut terms, &mut seen, &token);
                    }
                }
            }
        }
    }
    terms
}

fn strip_comment_decorations(line: &str) -> String {
    let mut text = line.trim();
    for prefix in ["/**", "/*", "///", "//!", "//", "--", "#"] {
        if let Some(rest) = text.strip_prefix(prefix) {
            text = rest.trim();
            break;
        }
    }
    if let Some(rest) = text.strip_suffix("*/") {
        text = rest.trim();
    }
    if let Some(rest) = text.strip_prefix('*') {
        text = rest.trim();
    }
    // Strip simple C# XML doc tags like <summary> / </summary>
    let mut out = String::with_capacity(text.len());
    let mut in_tag = false;
    for ch in text.chars() {
        match ch {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.trim().to_owned()
}

fn is_metadata_comment_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.starts_with('@')
        || lower.starts_with("todo")
        || lower.starts_with("fixme")
        || lower.starts_with("hack")
        || lower.starts_with("copyright")
        || lower.starts_with("spdx-")
        || lower.starts_with("eslint-")
        || lower.starts_with("noinspection")
        || lower.starts_with("http://")
        || lower.starts_with("https://")
}

fn extract_file_stem_terms(file_path: &str) -> Vec<String> {
    let Some(file_name) = Path::new(file_path).file_name().and_then(|n| n.to_str()) else {
        return Vec::new();
    };
    let stem = file_name
        .split_once('.')
        .map_or(file_name, |(prefix, _)| prefix);
    extract_identifier_terms(stem)
}

fn extract_identifier_terms(input: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = input.chars().collect();
    for (idx, &ch) in chars.iter().enumerate() {
        if ch.is_ascii_alphanumeric() || is_cjk(ch) {
            if idx > 0 {
                let prev = chars[idx - 1];
                let camel_boundary = (prev.is_ascii_lowercase() && ch.is_ascii_uppercase())
                    || (prev.is_ascii_uppercase()
                        && ch.is_ascii_uppercase()
                        && chars.get(idx + 1).is_some_and(char::is_ascii_lowercase))
                    || (is_cjk(prev) != is_cjk(ch));
                if camel_boundary && !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            current.push(ch);
        } else if !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
        .into_iter()
        .map(|tok| {
            if tok.is_ascii() {
                tok.to_ascii_lowercase()
            } else {
                tok
            }
        })
        .collect()
}

fn push_normalized_term(out: &mut Vec<String>, seen: &mut HashSet<String>, raw: &str) {
    let collapsed: String = raw
        .split_whitespace()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let char_count = collapsed.chars().count();
    if !(2..=MAX_TERM_CHARS).contains(&char_count) {
        return;
    }
    if collapsed.chars().any(char::is_control)
        || collapsed
            .chars()
            .all(|ch| ch.is_ascii_digit() || ch == '_' || ch == '-')
    {
        return;
    }
    if is_noise_term(&collapsed) {
        return;
    }
    let key = collapsed.to_lowercase();
    if seen.insert(key) {
        out.push(collapsed);
    }
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF
    )
}

fn contains_cjk(text: &str) -> bool {
    text.chars().any(is_cjk)
}

const CJK_NOISE_TERMS: &[&str] = &[
    "数据表",
    "实体类",
    "模型类",
    "表结构",
    "查询语句",
    "测试",
    "示例",
    "临时",
    "通用",
    "基础",
    "默认",
    "配置",
    "工具",
    "接口",
];

const ASCII_NOISE_TERMS: &[&str] = &[
    "add",
    "all",
    "and",
    "any",
    "api",
    "app",
    "are",
    "async",
    "await",
    "base",
    "bo",
    "bool",
    "boolean",
    "class",
    "code",
    "common",
    "const",
    "controller",
    "controllers",
    "core",
    "create",
    "dao",
    "data",
    "database",
    "db",
    "default",
    "delete",
    "dto",
    "entities",
    "entity",
    "enum",
    "export",
    "false",
    "file",
    "find",
    "fixme",
    "fixture",
    "float",
    "fn",
    "for",
    "from",
    "func",
    "function",
    "get",
    "handler",
    "handlers",
    "has",
    "have",
    "helper",
    "helpers",
    "impl",
    "import",
    "index",
    "info",
    "init",
    "insert",
    "int",
    "interface",
    "internal",
    "into",
    "item",
    "items",
    "join",
    "let",
    "lib",
    "list",
    "main",
    "manager",
    "mapper",
    "mappers",
    "migration",
    "migrations",
    "mock",
    "mod",
    "model",
    "models",
    "new",
    "nil",
    "none",
    "not",
    "note",
    "null",
    "number",
    "po",
    "private",
    "protected",
    "pub",
    "public",
    "queries",
    "query",
    "read",
    "record",
    "records",
    "repo",
    "repositories",
    "repository",
    "return",
    "schema",
    "schemas",
    "select",
    "service",
    "services",
    "set",
    "shared",
    "spec",
    "sql",
    "src",
    "store",
    "string",
    "struct",
    "table",
    "tables",
    "test",
    "tests",
    "that",
    "the",
    "this",
    "todo",
    "trait",
    "true",
    "type",
    "types",
    "update",
    "util",
    "utils",
    "var",
    "vo",
    "void",
    "was",
    "were",
    "where",
    "with",
    "write",
];

fn is_noise_term(term: &str) -> bool {
    if CJK_NOISE_TERMS.contains(&term) {
        return true;
    }
    let lower = term.to_ascii_lowercase();
    ASCII_NOISE_TERMS.binary_search(&lower.as_str()).is_ok()
}

#[cfg(all(test, not(feature = "mac-app-store")))]
mod tests {
    use std::fs;

    use schema_model::{DatabaseInfo, SchemaDefinition, TableDefinition};

    use super::*;

    fn test_snapshot(source_id: Uuid) -> DatabaseSnapshot {
        let mut snapshot = DatabaseSnapshot::new(
            source_id,
            DatabaseInfo {
                name: "commerce".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![SchemaDefinition {
                name: "public".into(),
                tables: vec![
                    TableDefinition::empty("public", "influencer_sale_goods"),
                    TableDefinition::empty("public", "orders"),
                    TableDefinition::empty("public", "payout_record"),
                    TableDefinition::empty("public", "fulfillment_orders"),
                    TableDefinition::empty("public", "audit_log"),
                ],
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

    async fn run_index_on_dir(
        dir: &Path,
        snapshot: &DatabaseSnapshot,
        requested_snapshot_id: Option<Uuid>,
    ) -> Vec<CodeTableLink> {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        store.save_captured_snapshot(snapshot).await.unwrap();
        let review = ReviewState::default();
        let project_id = review.activate_for_test(dir.to_path_buf()).unwrap();
        index_code_table_links_with_store(
            &store,
            &review,
            None,
            IndexCodeTableLinksInput {
                project_id,
                source_id: snapshot.source_id,
                snapshot_id: requested_snapshot_id,
            },
        )
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn indexes_sql_comments_joins_updates_and_excludes_ctes_literals_and_fake_tables() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("reports")).unwrap();
        fs::write(
            temp.path().join("reports/kol_return_daily.sql"),
            r"
-- 达人商品退货日报
WITH orders AS (SELECT 1 AS id)
SELECT g.id, 'FROM audit_log' AS literal_ref
FROM influencer_sale_goods g
-- FROM payout_record
JOIN orders o ON o.id = g.id;

/* 结算回写状态 */
UPDATE payout_record
SET status = 'done'
WHERE id = {{order_id}};

SELECT * FROM nonexistent_ghost_table;
",
        )
        .unwrap();

        let snapshot = test_snapshot(Uuid::new_v4());
        let links = run_index_on_dir(temp.path(), &snapshot, Some(snapshot.id)).await;

        let goods = links
            .iter()
            .find(|link| link.table_key == r#"["public","influencer_sale_goods"]"#)
            .expect("influencer_sale_goods link");
        assert_eq!(goods.file_path, "reports/kol_return_daily.sql");
        assert_eq!(goods.symbol, None);
        assert!(goods.terms.contains(&"达人商品退货日报".to_owned()));
        assert!(goods.terms.contains(&"kol".to_owned()));
        assert!(goods.terms.len() <= MAX_TERMS_PER_LINK);

        // Template UPDATE falls back to lexical scanner and resolves payout_record
        let payout = links
            .iter()
            .find(|link| link.table_key == r#"["public","payout_record"]"#)
            .expect("payout_record link via lexical fallback");
        assert!(payout.terms.contains(&"结算回写状态".to_owned()));

        // CTE `orders`, literal `'FROM audit_log'`, and fake table must NOT be indexed
        assert!(
            !links
                .iter()
                .any(|link| link.table_key == r#"["public","orders"]"#)
        );
        assert!(
            !links
                .iter()
                .any(|link| link.table_key == r#"["public","audit_log"]"#)
        );
        assert!(
            !links
                .iter()
                .any(|link| link.table_key.contains("nonexistent_ghost_table"))
        );
    }

    #[tokio::test]
    async fn indexes_typescript_entity_with_chinese_doc_comment() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("src/entities")).unwrap();
        fs::write(
            temp.path().join("src/entities/KolGoodsEntity.ts"),
            r#"
/**
 * 达人带货商品主表
 * @author alice
 */
@Entity("influencer_sale_goods")
export class KolGoodsEntity {
  id: string;
}

// @Entity("orders") should be ignored inside comments
@Entity("fake_missing_table")
export class FakeEntity {}
"#,
        )
        .unwrap();

        let snapshot = test_snapshot(Uuid::new_v4());
        let links = run_index_on_dir(temp.path(), &snapshot, None).await;
        assert_eq!(links.len(), 1);
        let link = &links[0];
        assert_eq!(link.table_key, r#"["public","influencer_sale_goods"]"#);
        assert_eq!(link.file_path, "src/entities/KolGoodsEntity.ts");
        assert_eq!(link.symbol.as_deref(), Some("KolGoodsEntity"));
        assert!(link.terms.contains(&"达人带货商品主表".to_owned()));
        assert!(link.terms.contains(&"kol".to_owned()));
        assert!(link.terms.contains(&"goods".to_owned()));
        assert!(!link.terms.iter().any(|t| t.contains("author")));
        assert!(!link.terms.iter().any(|t| t.eq_ignore_ascii_case("entity")));
    }

    #[tokio::test]
    async fn indexes_python_tablename_with_docstring_and_django_meta() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("models")).unwrap();
        fs::write(
            temp.path().join("models/settlement.py"),
            r#"
class PayoutSettlement(Base):
    """结算打款记录"""
    __tablename__ = "payout_record"
    id = Column(Integer, primary_key=True)

class OrderArchive(models.Model):
    """历史订单归档"""
    class Meta:
        db_table = "orders"
"#,
        )
        .unwrap();

        let snapshot = test_snapshot(Uuid::new_v4());
        let links = run_index_on_dir(temp.path(), &snapshot, None).await;

        let payout = links
            .iter()
            .find(|link| link.table_key == r#"["public","payout_record"]"#)
            .expect("payout_record link");
        assert_eq!(payout.symbol.as_deref(), Some("PayoutSettlement"));
        assert!(payout.terms.contains(&"结算打款记录".to_owned()));

        let order = links
            .iter()
            .find(|link| link.table_key == r#"["public","orders"]"#)
            .expect("orders link");
        assert_eq!(order.symbol.as_deref(), Some("OrderArchive"));
        assert!(order.terms.contains(&"历史订单归档".to_owned()));
    }

    #[tokio::test]
    async fn indexes_rust_table_name_attribute_and_doc_comment() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("src/models")).unwrap();
        fs::write(
            temp.path().join("src/models/fulfillment.rs"),
            r#"
/// 订单履约主表
#[derive(Debug)]
#[table_name = "fulfillment_orders"]
pub struct FulfillmentOrder {
    pub id: i64,
}
"#,
        )
        .unwrap();

        let snapshot = test_snapshot(Uuid::new_v4());
        let links = run_index_on_dir(temp.path(), &snapshot, None).await;
        assert_eq!(links.len(), 1);
        let link = &links[0];
        assert_eq!(link.table_key, r#"["public","fulfillment_orders"]"#);
        assert_eq!(link.symbol.as_deref(), Some("FulfillmentOrder"));
        assert!(link.terms.contains(&"订单履约主表".to_owned()));
        assert!(link.terms.contains(&"fulfillment".to_owned()));
    }

    #[tokio::test]
    async fn indexes_prisma_map_java_table_and_embedded_sql_while_ignoring_ui_strings() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("prisma")).unwrap();
        fs::write(
            temp.path().join("prisma/schema.prisma"),
            r#"
/// 审计日志
model AuditEntry {
  id Int @id
  @@map("audit_log")
}
"#,
        )
        .unwrap();
        fs::create_dir_all(temp.path().join("src")).unwrap();
        fs::write(
            temp.path().join("src/order_repo.ts"),
            r#"
// 查询已支付订单
export function loadPaidOrders() {
  const uiNotice = "Click here to update payout_record in settings";
  return db.query("SELECT id FROM orders WHERE status = 'paid'");
}
"#,
        )
        .unwrap();

        let snapshot = test_snapshot(Uuid::new_v4());
        let links = run_index_on_dir(temp.path(), &snapshot, None).await;

        let audit = links
            .iter()
            .find(|link| link.table_key == r#"["public","audit_log"]"#)
            .expect("audit_log prisma link");
        assert_eq!(audit.symbol.as_deref(), Some("AuditEntry"));
        assert!(audit.terms.contains(&"审计日志".to_owned()));

        let orders = links
            .iter()
            .find(|link| link.table_key == r#"["public","orders"]"#)
            .expect("orders embedded sql link");
        assert_eq!(orders.symbol.as_deref(), Some("loadPaidOrders"));
        assert!(orders.terms.contains(&"查询已支付订单".to_owned()));

        // UI string mentioning "update payout_record" without SQL SET must NOT be matched
        assert!(
            !links
                .iter()
                .any(|link| link.table_key == r#"["public","payout_record"]"#)
        );
    }

    #[tokio::test]
    async fn ignores_files_larger_than_64kib() {
        let temp = tempfile::tempdir().unwrap();
        let mut oversized = String::from("@Entity(\"orders\")\nexport class HugeOrder {}\n// ");
        oversized.push_str(&"a".repeat(65 * 1024));
        fs::write(temp.path().join("huge.ts"), oversized).unwrap();
        fs::write(
            temp.path().join("small.ts"),
            "@Entity(\"audit_log\")\nexport class SmallAudit {}\n",
        )
        .unwrap();

        let snapshot = test_snapshot(Uuid::new_v4());
        let links = run_index_on_dir(temp.path(), &snapshot, None).await;
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].table_key, r#"["public","audit_log"]"#);
        assert_eq!(links[0].file_path, "small.ts");
    }

    #[tokio::test]
    async fn returns_empty_for_historical_snapshot_without_scanning() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path().join("orders.sql"),
            "-- 订单查询\nSELECT * FROM orders;\n",
        )
        .unwrap();

        let source_id = Uuid::new_v4();
        let mut old_snapshot = DatabaseSnapshot::new(
            source_id,
            DatabaseInfo {
                name: "commerce".into(),
                database_type: DatabaseType::PostgreSql,
                version: "17".into(),
            },
            vec![SchemaDefinition {
                name: "public".into(),
                tables: vec![TableDefinition::empty("public", "orders")],
                views: Vec::new(),
                enums: Vec::new(),
                programs: Vec::new(),
                dependencies: Vec::new(),
                sequences: Vec::new(),
                custom_types: Vec::new(),
                extensions: Vec::new(),
            }],
        );
        old_snapshot.canonicalize().unwrap();
        let new_snapshot = test_snapshot(source_id);

        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        store.save_captured_snapshot(&old_snapshot).await.unwrap();
        store.save_captured_snapshot(&new_snapshot).await.unwrap();

        let review = ReviewState::default();
        let project_id = review.activate_for_test(temp.path().to_path_buf()).unwrap();

        // Requesting historical snapshot returns empty (even with a non-existent project_id, no scan occurs)
        let historical = index_code_table_links_with_store(
            &store,
            &review,
            None,
            IndexCodeTableLinksInput {
                project_id: Uuid::new_v4(),
                source_id,
                snapshot_id: Some(old_snapshot.id),
            },
        )
        .await
        .unwrap();
        assert!(historical.is_empty());

        // Requesting latest snapshot succeeds
        let latest = index_code_table_links_with_store(
            &store,
            &review,
            None,
            IndexCodeTableLinksInput {
                project_id,
                source_id,
                snapshot_id: Some(new_snapshot.id),
            },
        )
        .await
        .unwrap();
        assert_eq!(latest.len(), 1);
        assert_eq!(latest[0].table_key, r#"["public","orders"]"#);
    }

    #[tokio::test]
    async fn indexes_java_table_and_sequelize_table_name() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("src/main/java")).unwrap();
        fs::write(
            temp.path().join("src/main/java/OrderRecord.java"),
            r#"
/**
 * 订单主表
 */
@Table(name = "orders", schema = "public")
public class OrderRecord {
}
"#,
        )
        .unwrap();
        fs::write(
            temp.path().join("src/payout.js"),
            r#"
// 打款单配置
export class PayoutModel {
  static tableName = "payout_record";
}
"#,
        )
        .unwrap();

        let snapshot = test_snapshot(Uuid::new_v4());
        let links = run_index_on_dir(temp.path(), &snapshot, None).await;

        let java_order = links
            .iter()
            .find(|link| link.table_key == r#"["public","orders"]"#)
            .expect("Java @Table link");
        assert_eq!(java_order.symbol.as_deref(), Some("OrderRecord"));
        assert!(java_order.terms.contains(&"订单主表".to_owned()));

        let js_payout = links
            .iter()
            .find(|link| link.table_key == r#"["public","payout_record"]"#)
            .expect("JS tableName link");
        assert_eq!(js_payout.symbol.as_deref(), Some("PayoutModel"));
        assert!(js_payout.terms.contains(&"打款单配置".to_owned()));
    }

    #[test]
    fn enforces_term_length_and_count_caps() {
        assert!(ASCII_NOISE_TERMS.windows(2).all(|pair| pair[0] < pair[1]));
        let mut acc = FileLinkAccumulator::new("long_business_domain_report.sql");
        let key = ObjectKey::table("public", "orders");
        let comment = "\
-- 这是一个非常非常非常非常非常非常长的超过二十四个字符的业务注释短语
-- 短词一，短词二，短词三，短词四，短词五，短词六，短词七，短词八";
        let comment_terms = extract_comment_terms(comment);
        acc.record(&key, None, MatchOrigin::SqlAst, &comment_terms, Some(1));
        let links = acc.finish();
        assert_eq!(links.len(), 1);
        assert!(links[0].terms.len() <= MAX_TERMS_PER_LINK);
        assert!(
            links[0]
                .terms
                .iter()
                .all(|term| term.chars().count() <= MAX_TERM_CHARS)
        );
    }

    #[test]
    fn handles_unterminated_utf8_comments_and_quoted_identifiers_without_panicking() {
        let segments = split_sql_segments("SELECT * FROM orders;\n/* 订单表");
        assert_eq!(segments.len(), 1);

        let _ = lex_sql_for_tables(r#"SELECT * FROM "订单"#);
        let _ = lex_sql_for_tables(r#"SELECT * FROM ""#);
        let _ = lex_sql_for_tables("SELECT * FROM `订单");
        let _ = lex_sql_for_tables("SELECT * FROM `");
    }

    #[tokio::test]
    async fn detailed_links_strip_terms_comments_and_snippets_and_serialize_source_kind_camel_case()
    {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("src/entities")).unwrap();
        fs::create_dir_all(temp.path().join("sql")).unwrap();
        fs::write(
            temp.path().join("src/entities/orders.ts"),
            r#"
/**
 * TOP_SECRET_INTERNAL_ALIAS_DO_NOT_LEAK
 * 私密个人备注词条
 */
@Entity("orders")
export class OrderEntity {
  id: string;
}
"#,
        )
        .unwrap();
        fs::write(
            temp.path().join("sql/payout_report.sql"),
            "-- SECRET_SQL_COMMENT_TOKEN\nSELECT id FROM payout_record;\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("src/audit_loader.ts"),
            r#"
// EMBEDDED_SECRET_COMMENT
export function fetchAudit() {
  return db.query("SELECT id FROM audit_log WHERE secret_flag = 1");
}
"#,
        )
        .unwrap();

        let snapshot = test_snapshot(Uuid::new_v4());
        let bound = BoundCodeProject::bind_for_test(Uuid::new_v4(), temp.path()).unwrap();
        let links = query_cached_code_table_links(&bound, &snapshot)
            .await
            .unwrap();

        assert_eq!(links.len(), 3);
        let serialized = serde_json::to_string(&links).unwrap();
        assert!(!serialized.contains("terms"));
        assert!(!serialized.contains("TOP_SECRET_INTERNAL_ALIAS_DO_NOT_LEAK"));
        assert!(!serialized.contains("私密个人备注词条"));
        assert!(!serialized.contains("SECRET_SQL_COMMENT_TOKEN"));
        assert!(!serialized.contains("EMBEDDED_SECRET_COMMENT"));
        assert!(!serialized.contains("secret_flag"));
        assert!(!serialized.contains(&bound.canonical_root.to_string_lossy().to_string()));

        let orm_link = links
            .iter()
            .find(|link| link.table_key == r#"["public","orders"]"#)
            .expect("orm link");
        assert_eq!(orm_link.file_path, "src/entities/orders.ts");
        assert_eq!(orm_link.symbol.as_deref(), Some("OrderEntity"));
        assert_eq!(orm_link.line, Some(6));
        assert_eq!(orm_link.source_kind, CodeRefSourceKind::Orm);
        assert_eq!(orm_link.confidence, LineageConfidence::Declared);
        assert_eq!(
            serde_json::to_value(orm_link).unwrap(),
            serde_json::json!({
                "tableKey": r#"["public","orders"]"#,
                "filePath": "src/entities/orders.ts",
                "symbol": "OrderEntity",
                "line": 6,
                "sourceKind": "orm",
                "confidence": "declared",
            })
        );

        let sql_link = links
            .iter()
            .find(|link| link.table_key == r#"["public","payout_record"]"#)
            .expect("sql link");
        assert_eq!(sql_link.line, Some(2));
        assert_eq!(sql_link.source_kind, CodeRefSourceKind::Sql);
        assert_eq!(sql_link.confidence, LineageConfidence::Declared);
        assert_eq!(serde_json::to_value(sql_link.source_kind).unwrap(), "sql");

        let embedded_link = links
            .iter()
            .find(|link| link.table_key == r#"["public","audit_log"]"#)
            .expect("embedded sql link");
        assert_eq!(embedded_link.line, Some(4));
        assert_eq!(embedded_link.source_kind, CodeRefSourceKind::EmbeddedSql);
        assert_eq!(embedded_link.confidence, LineageConfidence::Inferred);
        assert_eq!(
            serde_json::to_value(embedded_link.source_kind).unwrap(),
            "embeddedSql"
        );
    }

    #[tokio::test]
    async fn detailed_links_exclude_sensitive_paths() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join(".aws")).unwrap();
        fs::create_dir_all(temp.path().join(".ssh")).unwrap();
        fs::create_dir_all(temp.path().join("src/secret")).unwrap();
        fs::create_dir_all(temp.path().join("src/.secret")).unwrap();
        fs::create_dir_all(temp.path().join("src/config")).unwrap();
        fs::create_dir_all(temp.path().join("src/auth")).unwrap();
        fs::create_dir_all(temp.path().join("src/models")).unwrap();
        fs::write(
            temp.path().join("secrets.ts"),
            "@Entity(\"orders\")\nexport class SecretOrders {}\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("credentials.py"),
            "class CredPayout:\n    __tablename__ = \"payout_record\"\n",
        )
        .unwrap();
        fs::write(
            temp.path().join(".aws/config.py"),
            "class AwsAudit:\n    __tablename__ = \"audit_log\"\n",
        )
        .unwrap();
        fs::write(
            temp.path().join(".ssh/tunnel.py"),
            "class SshOrders:\n    __tablename__ = \"orders\"\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("service-account.ts"),
            "@Entity(\"fulfillment_orders\")\nexport class SaEntity {}\n",
        )
        .unwrap();
        fs::write(
            temp.path().join(".env.ts"),
            "@Entity(\"orders\")\nexport class EnvEntity {}\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("src/secret/orders.sql"),
            "SELECT * FROM orders;\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("src/.secret/payout.sql"),
            "SELECT * FROM payout_record;\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("src/config/db_secrets.ts"),
            "@Entity(\"orders\")\nexport class DbSecretsEntity {}\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("src/auth/prod_credentials.ts"),
            "@Entity(\"orders\")\nexport class ProdCredsEntity {}\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("gcp_service_account.py"),
            "class GcpSa:\n    __tablename__ = \"audit_log\"\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("private_key.ts"),
            "@Entity(\"orders\")\nexport class PrivateKeyEntity {}\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("src/models/orders.ts"),
            "@Entity(\"orders\")\nexport class SafeOrderEntity {}\n",
        )
        .unwrap();

        let snapshot = test_snapshot(Uuid::new_v4());
        let bound = BoundCodeProject::bind_for_test(Uuid::new_v4(), temp.path()).unwrap();
        let links = query_cached_code_table_links(&bound, &snapshot)
            .await
            .unwrap();

        assert_eq!(links.len(), 1);
        assert_eq!(links[0].file_path, "src/models/orders.ts");
        assert_eq!(links[0].symbol.as_deref(), Some("SafeOrderEntity"));
        assert!(is_sensitive_code_path("src/secret/orders.sql"));
        assert!(is_sensitive_code_path("src/.secret/orders.sql"));
        assert!(is_sensitive_code_path("src/config/db_secrets.ts"));
        assert!(is_sensitive_code_path("src/config/db-secret.ts"));
        assert!(is_sensitive_code_path("src/auth/prod_credentials.ts"));
        assert!(is_sensitive_code_path("src/auth/prod-credentials.ts"));
        assert!(is_sensitive_code_path("gcp_service_account.py"));
        assert!(is_sensitive_code_path("private_key.ts"));
        assert!(is_sensitive_code_path("rsa-private-key.ts"));
        assert!(!is_sensitive_code_path("src/models/orders.ts"));
        assert!(!is_safe_mcp_relative_path("../escape.ts"));
        assert!(!is_safe_mcp_relative_path("/etc/passwd"));
        assert!(!is_safe_mcp_relative_path("src\\orders.ts"));
    }

    #[tokio::test]
    async fn symbol_extraction_ignores_multiline_and_inline_comments() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("src")).unwrap();
        fs::write(
            temp.path().join("src/block_comment.ts"),
            r#"
@Entity("orders")
/*
class FakeBlockCommentEntity
*/
export class RealOrderEntity {}

/*
function FakeEnclosingBlock() {
*/
export function realPayoutLoader() {
  const x = 1; // class FakeTrailingComment
  return db.query("SELECT id FROM payout_record"); // function FakeSameLineComment
}

/*
class FakeAuditEnclosing
*/
const auditQuery = "SELECT id FROM audit_log"; // class FakeAuditTrailing
"#,
        )
        .unwrap();

        let snapshot = test_snapshot(Uuid::new_v4());
        let bound = BoundCodeProject::bind_for_test(Uuid::new_v4(), temp.path()).unwrap();
        let links = query_cached_code_table_links(&bound, &snapshot)
            .await
            .unwrap();

        let orders = links
            .iter()
            .find(|link| link.table_key == r#"["public","orders"]"#)
            .expect("orders link");
        assert_eq!(orders.symbol.as_deref(), Some("RealOrderEntity"));

        let payout = links
            .iter()
            .find(|link| link.table_key == r#"["public","payout_record"]"#)
            .expect("payout link");
        assert_eq!(payout.symbol.as_deref(), Some("realPayoutLoader"));

        let audit = links
            .iter()
            .find(|link| link.table_key == r#"["public","audit_log"]"#)
            .expect("audit link");
        assert_eq!(audit.symbol.as_deref(), Some("auditQuery"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn detailed_links_exclude_symlinks_escaping_project_root() {
        let outside = tempfile::tempdir().unwrap();
        fs::write(
            outside.path().join("external_orders.sql"),
            "SELECT * FROM orders;\n",
        )
        .unwrap();
        fs::create_dir_all(outside.path().join("ext_dir")).unwrap();
        fs::write(
            outside.path().join("ext_dir/external_payout.sql"),
            "SELECT * FROM payout_record;\n",
        )
        .unwrap();

        let workspace = tempfile::tempdir().unwrap();
        fs::write(
            workspace.path().join("local_audit.sql"),
            "SELECT * FROM audit_log;\n",
        )
        .unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("external_orders.sql"),
            workspace.path().join("linked_orders.sql"),
        )
        .unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("ext_dir"),
            workspace.path().join("linked_dir"),
        )
        .unwrap();

        let snapshot = test_snapshot(Uuid::new_v4());
        let bound = BoundCodeProject::bind_for_test(Uuid::new_v4(), workspace.path()).unwrap();
        let links = query_cached_code_table_links(&bound, &snapshot)
            .await
            .unwrap();

        assert_eq!(links.len(), 1);
        assert_eq!(links[0].file_path, "local_audit.sql");
        assert_eq!(links[0].table_key, r#"["public","audit_log"]"#);
    }

    #[tokio::test]
    async fn cached_code_links_hit_and_invalidate_on_workspace_digest_or_snapshot_change() {
        let temp = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(temp.path()).unwrap();
        fs::write(temp.path().join("orders.sql"), "SELECT * FROM orders;\n").unwrap();
        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        {
            let mut index = repo.index().unwrap();
            index.add_path(Path::new("orders.sql")).unwrap();
            index.write().unwrap();
            let tree_id = index.write_tree().unwrap();
            let tree = repo.find_tree(tree_id).unwrap();
            repo.commit(Some("HEAD"), &sig, &sig, "initial", &tree, &[])
                .unwrap();
        }

        let snapshot_v1 = test_snapshot(Uuid::new_v4());
        let bound = BoundCodeProject::bind_for_test(Uuid::new_v4(), temp.path()).unwrap();

        // Untouched workspace produces identical digest and hits cache on repeat call.
        let digest_before = {
            let scannable = open_bound_project(&bound).unwrap();
            let (candidates, _) = detailed_candidate_files(&scannable);
            compute_workspace_digest(&scannable.directory, &candidates)
        };
        let first = query_cached_code_table_links(&bound, &snapshot_v1)
            .await
            .unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].table_key, r#"["public","orders"]"#);

        let digest_untouched = {
            let scannable = open_bound_project(&bound).unwrap();
            let (candidates, _) = detailed_candidate_files(&scannable);
            compute_workspace_digest(&scannable.directory, &candidates)
        };
        assert_eq!(digest_before, digest_untouched);
        let cached_hit = query_cached_code_table_links(&bound, &snapshot_v1)
            .await
            .unwrap();
        assert_eq!(cached_hit, first);

        // Unstaged edit to an existing tracked file invalidates cache immediately.
        fs::write(
            temp.path().join("orders.sql"),
            "SELECT * FROM orders JOIN payout_record ON orders.id = payout_record.id;\n",
        )
        .unwrap();
        let after_unstaged_edit = query_cached_code_table_links(&bound, &snapshot_v1)
            .await
            .unwrap();
        assert_eq!(after_unstaged_edit.len(), 2);
        assert!(
            after_unstaged_edit
                .iter()
                .any(|link| link.table_key == r#"["public","payout_record"]"#)
        );

        // Creating a new untracked file invalidates cache immediately without staging/committing.
        fs::write(temp.path().join("audit.sql"), "SELECT * FROM audit_log;\n").unwrap();
        let after_untracked = query_cached_code_table_links(&bound, &snapshot_v1)
            .await
            .unwrap();
        assert_eq!(after_untracked.len(), 3);
        assert!(
            after_untracked
                .iter()
                .any(|link| link.table_key == r#"["public","audit_log"]"#)
        );

        // Deleting a file invalidates cache immediately.
        fs::remove_file(temp.path().join("audit.sql")).unwrap();
        let after_delete = query_cached_code_table_links(&bound, &snapshot_v1)
            .await
            .unwrap();
        assert_eq!(after_delete.len(), 2);
        assert!(
            !after_delete
                .iter()
                .any(|link| link.table_key == r#"["public","audit_log"]"#)
        );

        // Changing snapshot ID invalidates cache lookup even when workspace files are unchanged.
        let snapshot_v2 = test_snapshot(snapshot_v1.source_id);
        assert_ne!(snapshot_v1.id, snapshot_v2.id);
        let after_snapshot_change = query_cached_code_table_links(&bound, &snapshot_v2)
            .await
            .unwrap();
        assert_eq!(after_snapshot_change, after_delete);

        // clear_code_table_links_cache() bumps monotonic cache generation.
        let gen_before = CODE_LINKS_CACHE.lock().unwrap().generation;
        clear_code_table_links_cache();
        let gen_after = CODE_LINKS_CACHE.lock().unwrap().generation;
        assert!(gen_after > gen_before);
    }

    #[tokio::test]
    async fn cached_code_links_invalidate_on_nested_non_git_file_edit() {
        let non_git = tempfile::tempdir().unwrap();
        fs::create_dir_all(non_git.path().join("src/nested/deep")).unwrap();
        fs::write(
            non_git.path().join("src/nested/deep/orders.sql"),
            "SELECT * FROM orders;\n",
        )
        .unwrap();
        let snapshot = test_snapshot(Uuid::new_v4());
        let non_git_bound =
            BoundCodeProject::bind_for_test(Uuid::new_v4(), non_git.path()).unwrap();
        let non_git_first = query_cached_code_table_links(&non_git_bound, &snapshot)
            .await
            .unwrap();
        assert_eq!(non_git_first.len(), 1);
        assert_eq!(non_git_first[0].table_key, r#"["public","orders"]"#);

        fs::write(
            non_git.path().join("src/nested/deep/orders.sql"),
            "SELECT * FROM orders JOIN audit_log ON orders.id = audit_log.id;\n",
        )
        .unwrap();
        let non_git_refreshed = query_cached_code_table_links(&non_git_bound, &snapshot)
            .await
            .unwrap();
        assert_eq!(non_git_refreshed.len(), 2);
        assert!(
            non_git_refreshed
                .iter()
                .any(|link| link.table_key == r#"["public","audit_log"]"#)
        );
    }

    #[test]
    fn lru_cache_evicts_least_recently_used_and_expires_after_ttl() {
        let mut cache = CodeLinksLruCache::new();
        let base_time = Instant::now();
        let (_, root_id) = Repository::open_directory(
            &tempfile::tempdir().unwrap().path().canonicalize().unwrap(),
            None,
        )
        .unwrap();
        let make_key = |idx: u8| CodeLinksCacheKey {
            root_identity: root_id.clone(),
            canonical_root_sha256: [idx; 32],
            workspace_digest: format!("digest-{idx}"),
            snapshot_id: Uuid::new_v4(),
        };

        let mut keys = Vec::new();
        for idx in 0..u8::try_from(MAX_CACHED_CODE_LINK_ENTRIES).unwrap() {
            let key = make_key(idx);
            cache.insert(key.clone(), CodeTableLinkScan::default(), base_time);
            keys.push(key);
        }
        // Touch key 0 so key 1 becomes the least recently used.
        assert!(cache.get(&keys[0], base_time).is_some());

        let overflow = make_key(99);
        cache.insert(overflow.clone(), CodeTableLinkScan::default(), base_time);
        assert_eq!(cache.entries.len(), MAX_CACHED_CODE_LINK_ENTRIES);
        assert!(cache.get(&keys[0], base_time).is_some());
        assert!(cache.get(&keys[1], base_time).is_none());
        assert!(cache.get(&overflow, base_time).is_some());

        // Entries expire once CODE_LINK_CACHE_TTL (60s) has elapsed.
        let expired_time = base_time + CODE_LINK_CACHE_TTL;
        assert!(cache.get(&overflow, expired_time).is_none());
        assert!(cache.entries.is_empty());

        let gen_before = cache.generation;
        cache.insert(overflow.clone(), CodeTableLinkScan::default(), base_time);
        cache.clear();
        assert!(cache.entries.is_empty());
        assert_eq!(cache.generation, gen_before + 1);
        // Stale in-flight insert captured before clear() is rejected.
        assert!(!cache.insert_if_generation(
            gen_before,
            overflow.clone(),
            CodeTableLinkScan::default(),
            base_time
        ));
        assert!(cache.entries.is_empty());
        // Fresh generation insert succeeds.
        assert!(cache.insert_if_generation(
            cache.generation,
            overflow,
            CodeTableLinkScan::default(),
            base_time
        ));
        assert_eq!(cache.entries.len(), 1);
    }

    #[tokio::test]
    async fn bound_project_query_stays_pinned_when_review_state_switches_and_fails_if_root_changes()
    {
        let workspace = tempfile::tempdir().unwrap();
        let proj_a = workspace.path().join("proj-a");
        let proj_b = workspace.path().join("proj-b");
        fs::create_dir_all(&proj_a).unwrap();
        fs::create_dir_all(&proj_b).unwrap();
        fs::write(proj_a.join("orders.sql"), "SELECT * FROM orders;\n").unwrap();
        fs::write(proj_b.join("payout.sql"), "SELECT * FROM payout_record;\n").unwrap();

        let review = ReviewState::default();
        let id_a = review.activate_for_test(proj_a.clone()).unwrap();
        let bound_a = BoundCodeProject::bind_for_test(id_a, &proj_a).unwrap();

        // Switch UI active project to Project B.
        let _id_b = review.activate_for_test(proj_b.clone()).unwrap();

        let snapshot = test_snapshot(Uuid::new_v4());
        let links = query_cached_code_table_links(&bound_a, &snapshot)
            .await
            .unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].file_path, "orders.sql");
        assert_eq!(links[0].table_key, r#"["public","orders"]"#);

        // Replace Project A on disk with a new directory (different inode/RootIdentity).
        let moved_a = workspace.path().join("proj-a-moved");
        fs::rename(&proj_a, &moved_a).unwrap();
        fs::create_dir_all(&proj_a).unwrap();
        fs::write(proj_a.join("audit.sql"), "SELECT * FROM audit_log;\n").unwrap();

        // Even though cache has an entry for proj_a, re-opening checks RootIdentity and fails closed.
        assert!(
            query_cached_code_table_links(&bound_a, &snapshot)
                .await
                .is_err()
        );
    }
}
