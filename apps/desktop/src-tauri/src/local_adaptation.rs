//! Device-only search statistics. The cache has no credentials or query/filter text.
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use schema_model::{DataSourceProfile, DatabaseType};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use snapshot_store::LocalSnapshotStore;
use sqlx::{AssertSqlSafe, Sqlite, SqlitePool, Transaction};
use tauri::State;
use tokio::sync::{Mutex, MutexGuard, Semaphore};
use uuid::Uuid;

pub(crate) mod sql_usage;

use crate::{AppState, local_sqlite_cache};

#[cfg(test)]
use crate::local_sqlite_cache::sidecar_path;

const CACHE_SCHEMA: &str = include_str!("local_adaptation.sql");
const DAY_MS: i64 = 86_400_000;
const MAX_AGE: i64 = 180 * DAY_MS;
const HALF_LIFE: f64 = 30.0 * 86_400_000.0;
const ENABLED_BIT: u64 = 1;
const GENERATION_STEP: u64 = 1 << 1;
const TABLES: [&str; 4] = [
    "adapt_frecency",
    "adapt_table_cooccurrence",
    "adapt_column_affinity",
    "adapt_alias_disambig",
];

async fn expire_signals(tx: &mut Transaction<'_, Sqlite>, now: i64) -> Result<(), sqlx::Error> {
    for table in TABLES {
        sqlx::query(AssertSqlSafe(format!(
            "DELETE FROM {table} WHERE last_used_ms < ?"
        )))
        .bind(now - MAX_AGE)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

fn pack_state(enabled: bool, generation: u64) -> u64 {
    (generation << 1) | u64::from(enabled)
}

fn unpack_generation(raw: u64) -> Option<u64> {
    ((raw & ENABLED_BIT) != 0).then_some(raw >> 1)
}

pub(crate) fn sha256(value: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(value.as_ref()))
}

fn network_scope(profile: &DataSourceProfile, server: bool) -> Option<String> {
    let engine = match profile.database_type {
        DatabaseType::MySql => "mysql",
        DatabaseType::PostgreSql => "postgres",
        DatabaseType::Sqlite => return None,
    };
    if !server && profile.database.is_empty() {
        return None;
    }
    let ssh = profile
        .security
        .ssh
        .as_ref()
        .map(|ssh| (ssh.host.to_ascii_lowercase(), ssh.port));
    let host = profile.host.to_ascii_lowercase();
    // PostgreSQL and some MySQL servers distinguish database names by case.
    let identity = (
        engine,
        host,
        profile.port,
        (!server).then_some(&profile.database),
        ssh,
    );
    let key = sha256(serde_json::to_vec(&identity).ok()?);
    Some(format!("{}:v1:{key}", if server { "server" } else { "db" }))
}

pub(crate) fn server_scope(profile: &DataSourceProfile) -> Option<String> {
    network_scope(profile, true)
}

#[allow(clippy::unused_async)]
pub(crate) async fn database_scope(profile: &DataSourceProfile) -> Option<String> {
    if profile.database_type == DatabaseType::Sqlite {
        let sqlite = profile.sqlite.as_ref()?;
        if sqlite.path.trim().is_empty() {
            return None;
        }
        let _access = crate::sqlite_source::access(sqlite).ok();
        let local = PathBuf::from(&sqlite.path);
        let path = crate::file_access::normalize_path(&local);
        return Some(format!(
            "db:sqlite-local:{}",
            sha256(path.as_os_str().as_encoded_bytes())
        ));
    }
    network_scope(profile, false)
}

pub(crate) fn alias_scope(profile: &DataSourceProfile) -> Option<String> {
    if profile.database_type == DatabaseType::Sqlite {
        return Some(format!(
            "db:sqlite:{}",
            profile
                .connection_sync
                .map_or(profile.id, |sync| sync.origin_id)
        ));
    }
    network_scope(profile, false)
}

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Scope {
    Database { source_id: Uuid },
    Server { source_id: Uuid },
    Repository { repo_key: String },
    Commands,
}

impl Scope {
    async fn resolve(&self, store: &LocalSnapshotStore) -> Option<String> {
        match self {
            Self::Commands => Some("global:v1:commands".into()),
            Self::Repository { repo_key } if valid_key(repo_key) => {
                Some(format!("repo:v1:{}", sha256(repo_key)))
            }
            Self::Repository { .. } => None,
            Self::Database { source_id } => {
                database_scope(&store.get_data_source(*source_id).await.ok()??).await
            }
            Self::Server { source_id } => {
                let profile = store.get_data_source(*source_id).await.ok()??;
                profile
                    .is_server_connection()
                    .then(|| network_scope(&profile, true))
                    .flatten()
            }
        }
    }

    fn allows(&self, kind: Kind) -> bool {
        matches!(
            (self, kind),
            (
                Self::Database { .. },
                Kind::Table
                    | Kind::FilterColumn
                    | Kind::SqlColumn
                    | Kind::Cooccurrence
                    | Kind::AliasChoice
            ) | (Self::Server { .. }, Kind::Database)
                | (Self::Repository { .. }, Kind::File)
                | (Self::Commands, Kind::Command)
        )
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Kind {
    Table,
    Database,
    File,
    Command,
    FilterColumn,
    SqlColumn,
    Cooccurrence,
    AliasChoice,
}

struct SignalTable {
    table: &'static str,
    group: &'static str,
    entity: &'static str,
    usage: Option<&'static str>,
    limit: u16,
}

impl Kind {
    fn table(self) -> SignalTable {
        match self {
            Self::FilterColumn | Self::SqlColumn => SignalTable {
                table: "adapt_column_affinity",
                group: "table_key",
                entity: "column_name",
                usage: Some(if self == Self::FilterColumn {
                    "filter"
                } else {
                    "sql"
                }),
                limit: 64,
            },
            Self::Cooccurrence => SignalTable {
                table: "adapt_table_cooccurrence",
                group: "table_a",
                entity: "table_b",
                usage: None,
                limit: 1500,
            },
            Self::AliasChoice => SignalTable {
                table: "adapt_alias_disambig",
                group: "normalized_alias",
                entity: "table_key",
                usage: None,
                limit: 1000,
            },
            _ => SignalTable {
                table: "adapt_frecency",
                group: "entity_kind",
                entity: "entity_key",
                usage: None,
                limit: 2000,
            },
        }
    }

    fn group(self, group: Option<&str>) -> Option<&str> {
        match self {
            Self::Table => Some("table"),
            Self::Database => Some("database"),
            Self::File => Some("file"),
            Self::Command => Some("command"),
            _ => group.filter(|value| valid_key(value)),
        }
    }
}

fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 4096 && !key.chars().any(char::is_control)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Observation {
    pub(crate) scope: Scope,
    pub(crate) kind: Kind,
    pub(crate) group: Option<String>,
    pub(crate) key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SignalRequest {
    pub(crate) scope: Scope,
    pub(crate) kind: Kind,
    pub(crate) group: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Signal {
    pub(crate) key: String,
    pub(crate) score: f64,
    pub(crate) last_used_ms: i64,
}

#[cfg(any(test, not(feature = "mac-app-store")))]
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CooccurrencePairSignal {
    pub table_a: String,
    pub table_b: String,
    pub score: f64,
}

struct LocalAdaptationInner {
    path: PathBuf,
    pool: Mutex<Option<SqlitePool>>,
    mutation: Mutex<()>,
    // Bit 0 stores enabled; upper 63 bits store generation.
    state: AtomicU64,
}

#[derive(Clone)]
pub(crate) struct LocalAdaptation {
    inner: Arc<LocalAdaptationInner>,
    parsers: Arc<Semaphore>,
}

impl LocalAdaptation {
    pub(crate) fn new(cache_dir: &Path, enabled: bool) -> Self {
        Self {
            inner: Arc::new(LocalAdaptationInner {
                path: cache_dir.join("local-adaptation.sqlite3"),
                pool: Mutex::new(None),
                mutation: Mutex::new(()),
                state: AtomicU64::new(pack_state(enabled, 0)),
            }),
            parsers: Arc::new(Semaphore::new(2)),
        }
    }

    async fn has_pool(&self) -> bool {
        self.inner.pool.lock().await.is_some()
    }

    async fn pool(&self) -> Result<SqlitePool, sqlx::Error> {
        let mut guard = self.inner.pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(pool.clone());
        }
        let pool = local_sqlite_cache::open_or_rebuild_pool(&self.inner.path, CACHE_SCHEMA).await?;
        *guard = Some(pool.clone());
        Ok(pool)
    }

    async fn try_open_existing(&self) -> Result<Option<SqlitePool>, sqlx::Error> {
        let mut guard = self.inner.pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(Some(pool.clone()));
        }
        let Some(pool) =
            local_sqlite_cache::open_existing_pool(&self.inner.path, CACHE_SCHEMA).await?
        else {
            return Ok(None);
        };
        *guard = Some(pool.clone());
        Ok(Some(pool))
    }

    async fn try_open_without_rebuild(&self) -> Result<SqlitePool, sqlx::Error> {
        let mut guard = self.inner.pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(pool.clone());
        }
        let pool = local_sqlite_cache::open_pool(&self.inner.path, CACHE_SCHEMA).await?;
        *guard = Some(pool.clone());
        Ok(pool)
    }

    async fn delete_all_rows(&self) -> Result<u64, sqlx::Error> {
        let pool = self.try_open_without_rebuild().await?;
        let mut tx = pool.begin().await?;
        let mut deleted = 0;
        for table in TABLES {
            deleted += sqlx::query(AssertSqlSafe(format!("DELETE FROM {table}")))
                .execute(&mut *tx)
                .await?
                .rows_affected();
        }
        tx.commit().await?;
        Ok(deleted)
    }

    async fn close_and_remove_files(&self) -> Result<(), sqlx::Error> {
        let mut guard = self.inner.pool.lock().await;
        if let Some(pool) = guard.take() {
            pool.close().await;
        }
        local_sqlite_cache::remove_files(&self.inner.path)
            .await
            .map_err(sqlx::Error::Io)
    }

    fn bump_generation(&self) {
        self.inner
            .state
            .fetch_add(GENERATION_STEP, Ordering::AcqRel);
    }

    pub(crate) async fn lock(&self) -> MutexGuard<'_, ()> {
        self.inner.mutation.lock().await
    }

    pub(crate) async fn set_enabled(&self, enabled: bool) {
        let _guard = self.lock().await;
        let _ = self
            .inner
            .state
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                let was_enabled = (current & ENABLED_BIT) != 0;
                (was_enabled != enabled)
                    .then(|| pack_state(enabled, (current >> 1).wrapping_add(1)))
            });
    }

    pub(crate) fn generation(&self) -> Option<u64> {
        unpack_generation(self.inner.state.load(Ordering::Acquire))
    }

    #[cfg(any(test, not(feature = "mac-app-store")))]
    pub(crate) fn is_enabled(&self) -> bool {
        self.generation().is_some()
    }

    #[cfg(any(test, not(feature = "mac-app-store")))]
    pub(crate) async fn all_cooccurrences_for_database(
        &self,
        store: &LocalSnapshotStore,
        source_id: Uuid,
        seed_table_keys: Option<&[String]>,
    ) -> Result<Vec<CooccurrencePairSignal>, sqlx::Error> {
        if !self.is_enabled() {
            return Ok(Vec::new());
        }
        if !self.has_pool().await && !self.inner.path.exists() {
            return Ok(Vec::new());
        }
        let Some(scope) = (Scope::Database { source_id }).resolve(store).await else {
            return Ok(Vec::new());
        };
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(Vec::new());
        };
        let now = chrono::Utc::now().timestamp_millis();
        let rows = sqlx::query_as::<_, (String, String, f64, i64)>(
            "SELECT table_a, table_b, score, last_used_ms
             FROM adapt_table_cooccurrence
             WHERE scope_key = ?1 AND last_used_ms >= ?2",
        )
        .bind(scope)
        .bind(now - MAX_AGE)
        .fetch_all(&pool)
        .await?;
        let seed_filter: Option<HashSet<&str>> = seed_table_keys
            .filter(|seeds| !seeds.is_empty())
            .map(|seeds| seeds.iter().map(String::as_str).collect());
        let mut pairs: Vec<CooccurrencePairSignal> = rows
            .into_iter()
            .filter(|(table_a, table_b, _, _)| {
                seed_filter.as_ref().is_none_or(|seeds| {
                    seeds.contains(table_a.as_str()) || seeds.contains(table_b.as_str())
                })
            })
            .map(
                |(table_a, table_b, score, last_used_ms)| CooccurrencePairSignal {
                    table_a,
                    table_b,
                    score: decay(score, last_used_ms, now),
                },
            )
            .collect();
        pairs.sort_unstable_by(|left, right| {
            right
                .score
                .total_cmp(&left.score)
                .then_with(|| left.table_a.cmp(&right.table_a))
                .then_with(|| left.table_b.cmp(&right.table_b))
        });
        Ok(pairs)
    }

    #[cfg(test)]
    pub(crate) async fn top_cooccurrences_for_database(
        &self,
        store: &LocalSnapshotStore,
        source_id: Uuid,
        seed_table_keys: Option<&[String]>,
        limit: usize,
    ) -> Result<Vec<CooccurrencePairSignal>, sqlx::Error> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut pairs = self
            .all_cooccurrences_for_database(store, source_id, seed_table_keys)
            .await?;
        pairs.truncate(limit);
        Ok(pairs)
    }

    pub(crate) async fn clear(&self) -> Result<u64, sqlx::Error> {
        let _guard = self.lock().await;
        self.bump_generation();
        if !self.has_pool().await && !self.inner.path.exists() {
            return Ok(0);
        }
        let deleted = self.delete_all_rows().await.unwrap_or(0);
        self.close_and_remove_files().await?;
        Ok(deleted)
    }

    pub(crate) async fn prune_expired(&self) -> Result<(), sqlx::Error> {
        let _guard = self.lock().await;
        if !local_sqlite_cache::is_regular_cache_file(&self.inner.path).await? {
            return Ok(());
        }
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(());
        };
        let mut tx = pool.begin().await?;
        expire_signals(&mut tx, chrono::Utc::now().timestamp_millis()).await?;
        tx.commit().await?;
        local_sqlite_cache::reclaim_free_pages(&pool).await
    }

    // The caller holds the mutation lock until the source has also been removed from the main store.
    pub(crate) async fn clear_source_scopes(
        &self,
        scope: Option<&str>,
        server_database: Option<(&str, &str)>,
    ) -> Result<u64, sqlx::Error> {
        self.bump_generation();
        if (scope.is_none() && server_database.is_none())
            || (!self.has_pool().await && !self.inner.path.exists())
        {
            return Ok(0);
        }
        let pool = self.pool().await?;
        let mut tx = pool.begin().await?;
        let mut deleted = 0;
        if let Some(scope) = scope {
            for table in TABLES {
                deleted += sqlx::query(AssertSqlSafe(format!(
                    "DELETE FROM {table} WHERE scope_key = ?"
                )))
                .bind(scope)
                .execute(&mut *tx)
                .await?
                .rows_affected();
            }
        }
        if let Some((server, database)) = server_database {
            deleted += sqlx::query(
                "DELETE FROM adapt_frecency WHERE scope_key = ? AND entity_kind = 'database' AND entity_key = ?",
            )
            .bind(server)
            .bind(database)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        }
        tx.commit().await?;
        Ok(deleted)
    }

    pub(crate) async fn record(
        &self,
        store: &LocalSnapshotStore,
        observations: Vec<Observation>,
        generation: u64,
    ) -> Result<bool, sqlx::Error> {
        let _guard = self.lock().await;
        if self.generation() != Some(generation) || observations.is_empty() {
            return Ok(false);
        }
        let mut scopes = HashMap::new();
        let mut events = HashSet::new();
        for Observation {
            scope,
            kind,
            group,
            key,
        } in observations
        {
            if !scope.allows(kind) || !valid_key(&key) {
                continue;
            }
            let Some(group) = kind.group(group.as_deref()) else {
                continue;
            };
            if !scopes.contains_key(&scope) {
                scopes.insert(scope.clone(), scope.resolve(store).await);
            }
            if let Some(Some(resolved)) = scopes.get(&scope) {
                let (group, key) = if kind == Kind::Cooccurrence && key.as_str() < group {
                    (key, group.to_owned())
                } else {
                    (group.to_owned(), key)
                };
                if kind != Kind::Cooccurrence || group != key {
                    events.insert((resolved.clone(), kind, group, key));
                }
            }
        }
        if events.is_empty() {
            return Ok(false);
        }
        let now = chrono::Utc::now().timestamp_millis();
        let pool = self.pool().await?;
        let mut tx = pool.begin().await?;
        let mut touched = HashSet::new();
        for (scope, kind, group, key) in events {
            SignalTable::write(&kind.table(), &mut tx, &scope, &group, &key, now).await?;
            let group = if matches!(kind, Kind::Cooccurrence | Kind::AliasChoice) {
                String::new()
            } else {
                group
            };
            touched.insert((scope, kind, group));
        }
        expire_signals(&mut tx, now).await?;
        for (scope, kind, group) in touched {
            kind.table().trim(&mut tx, &scope, &group, now).await?;
        }
        tx.commit().await?;
        Ok(true)
    }

    pub(crate) async fn signals(
        &self,
        store: &LocalSnapshotStore,
        input: SignalRequest,
    ) -> Result<Vec<Signal>, sqlx::Error> {
        if self.generation().is_none() || !input.scope.allows(input.kind) {
            return Ok(Vec::new());
        }
        if !self.has_pool().await && !self.inner.path.exists() {
            return Ok(Vec::new());
        }
        let Some(scope) = input.scope.resolve(store).await else {
            return Ok(Vec::new());
        };
        let now = chrono::Utc::now().timestamp_millis();
        let table = input.kind.table();
        // Pair keys are sorted for unique storage, so read both endpoints.
        let Some(group) = input.kind.group(input.group.as_deref()) else {
            return Ok(Vec::new());
        };
        let (query, param) = if input.kind == Kind::Cooccurrence {
            ("SELECT CASE WHEN table_a = ?2 THEN table_b ELSE table_a END, score, last_used_ms FROM adapt_table_cooccurrence
              WHERE scope_key = ?1 AND (table_a = ?2 OR table_b = ?2) AND last_used_ms >= ?3".into(), group)
        } else {
            (
                format!(
                    "SELECT {}, score, last_used_ms FROM {} WHERE scope_key = ?1 AND {} = ?2 AND last_used_ms >= ?3 {}",
                    table.entity,
                    table.table,
                    table.group,
                    table.usage_filter()
                ),
                group,
            )
        };
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(Vec::new());
        };
        let rows = sqlx::query_as::<_, (String, f64, i64)>(AssertSqlSafe(query))
            .bind(scope)
            .bind(param)
            .bind(now - MAX_AGE)
            .fetch_all(&pool)
            .await?;
        Ok(rows
            .into_iter()
            .map(|(key, score, last_used_ms)| Signal {
                key,
                score: decay(score, last_used_ms, now),
                last_used_ms,
            })
            .collect())
    }

    async fn forget(
        &self,
        store: &LocalSnapshotStore,
        input: SignalRequest,
        key: &str,
    ) -> Result<(), sqlx::Error> {
        let _guard = self.lock().await;
        if input.kind != Kind::Table || !input.scope.allows(input.kind) {
            return Ok(());
        }
        self.bump_generation();
        if !self.has_pool().await && !self.inner.path.exists() {
            return Ok(());
        }
        let Some(scope) = input.scope.resolve(store).await else {
            return Ok(());
        };
        let pool = self.pool().await?;
        sqlx::query("DELETE FROM adapt_frecency WHERE scope_key = ? AND entity_kind = 'table' AND entity_key = ?")
            .bind(scope)
            .bind(key)
            .execute(&pool)
            .await?;
        Ok(())
    }
}

fn decay(score: f64, at: i64, now: i64) -> f64 {
    #[allow(clippy::cast_precision_loss)]
    let age = (now - at).max(0) as f64;
    score * (-age / HALF_LIFE).exp2()
}

impl SignalTable {
    fn usage_filter(&self) -> String {
        self.usage
            .map_or_else(String::new, |usage| format!("AND usage_kind = '{usage}'"))
    }

    async fn write(
        &self,
        tx: &mut Transaction<'_, Sqlite>,
        scope: &str,
        group: &str,
        key: &str,
        now: i64,
    ) -> Result<(), sqlx::Error> {
        let Self {
            table,
            group: group_col,
            entity,
            usage,
            ..
        } = self;
        let lookup = format!(
            "SELECT score, last_used_ms FROM {table} WHERE scope_key = ? AND {group_col} = ? AND {entity} = ? {}",
            self.usage_filter()
        );
        let previous = sqlx::query_as::<_, (f64, i64)>(AssertSqlSafe(lookup))
            .bind(scope)
            .bind(group)
            .bind(key)
            .fetch_optional(&mut **tx)
            .await?;
        let weight = previous.map_or(1.0, |(weight, at)| (decay(weight, at, now) + 1.0).min(64.0));
        let (usage_col, usage_value) = usage.map_or_else(
            || ("", String::new()),
            |usage| (", usage_kind", format!(", '{usage}'")),
        );
        let hit_update = if *table == "adapt_frecency" {
            ", hit_count = min(hit_count + 1, 2147483647)"
        } else {
            ""
        };
        let statement = format!(
            "INSERT INTO {table} (scope_key, {group_col}, {entity}, score, last_used_ms{usage_col})
            VALUES (?, ?, ?, ?, ?{usage_value}) ON CONFLICT DO UPDATE SET score = excluded.score,
            last_used_ms = excluded.last_used_ms{hit_update}"
        );
        sqlx::query(AssertSqlSafe(statement))
            .bind(scope)
            .bind(group)
            .bind(key)
            .bind(weight)
            .bind(now)
            .execute(&mut **tx)
            .await?;
        Ok(())
    }

    async fn trim(
        &self,
        tx: &mut Transaction<'_, Sqlite>,
        scope: &str,
        group: &str,
        now: i64,
    ) -> Result<(), sqlx::Error> {
        let is_scope_limit = matches!(
            self.table,
            "adapt_table_cooccurrence" | "adapt_alias_disambig"
        );
        let filter = if is_scope_limit {
            "scope_key = ?1".into()
        } else {
            format!(
                "scope_key = ?1 AND {} = ?2 {}",
                self.group,
                self.usage_filter()
            )
        };
        let cap = usize::from(self.limit);
        let count = format!("SELECT count(*) FROM {} WHERE {filter}", self.table);
        let mut query = sqlx::query_scalar::<_, i64>(AssertSqlSafe(count)).bind(scope);
        if !is_scope_limit {
            query = query.bind(group);
        }
        if query.fetch_one(&mut **tx).await? <= i64::from(self.limit) {
            return Ok(());
        }
        let read = format!(
            "SELECT rowid, score, last_used_ms FROM {} WHERE {filter}",
            self.table
        );
        let mut query = sqlx::query_as::<_, (i64, f64, i64)>(AssertSqlSafe(read)).bind(scope);
        if !is_scope_limit {
            query = query.bind(group);
        }
        let mut rows = query.fetch_all(&mut **tx).await?;
        rows.sort_unstable_by(|a, b| {
            decay(b.1, b.2, now)
                .total_cmp(&decay(a.1, a.2, now))
                .then_with(|| b.2.cmp(&a.2))
                .then_with(|| a.0.cmp(&b.0))
        });
        let delete = format!("DELETE FROM {} WHERE rowid = ?", self.table);
        for (id, _, _) in rows.into_iter().skip(cap) {
            sqlx::query(AssertSqlSafe(delete.as_str()))
                .bind(id)
                .execute(&mut **tx)
                .await?;
        }
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn adaptation_record(
    observations: Vec<Observation>,
    state: State<'_, AppState>,
    adaptation: State<'_, LocalAdaptation>,
) -> Result<(), &'static str> {
    if observations.len() > 20 {
        return Err("Usage batch is too large.");
    }
    if let Some(generation) = adaptation.generation() {
        let _ = adaptation
            .record(&state.store, observations, generation)
            .await;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn adaptation_signals(
    input: SignalRequest,
    state: State<'_, AppState>,
    adaptation: State<'_, LocalAdaptation>,
) -> Result<Vec<Signal>, &'static str> {
    Ok(adaptation
        .signals(&state.store, input)
        .await
        .unwrap_or_default())
}

#[tauri::command]
pub(crate) async fn adaptation_forget(
    input: SignalRequest,
    key: String,
    state: State<'_, AppState>,
    adaptation: State<'_, LocalAdaptation>,
) -> Result<(), &'static str> {
    adaptation
        .forget(&state.store, input, &key)
        .await
        .map_err(|_| "Unable to remove local usage.")
}

#[cfg(test)]
mod tests {
    use super::*;
    use schema_model::{
        ConnectionSecurity, ConnectionSyncIdentity, SqliteFile, SshAuthentication, SshConfig,
        SslMode,
    };

    #[tokio::test]
    async fn adaptation_retention_expires_idle_cache_entries_without_new_observations() {
        let directory = tempfile::tempdir().unwrap();
        let cache = LocalAdaptation::new(directory.path(), true);
        cache.prune_expired().await.unwrap();
        assert!(!cache.inner.path.exists());

        let pool = cache.pool().await.unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        sqlx::query(
            "INSERT INTO adapt_frecency (scope_key, entity_kind, entity_key, score, last_used_ms)
             VALUES ('commands', 'command', 'expired', 1, ?),
                    ('commands', 'command', 'recent', 1, ?)",
        )
        .bind(now - MAX_AGE - DAY_MS)
        .bind(now - DAY_MS)
        .execute(&pool)
        .await
        .unwrap();

        cache.prune_expired().await.unwrap();
        let keys: Vec<String> = sqlx::query_scalar("SELECT entity_key FROM adapt_frecency")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(keys, ["recent"]);
    }

    fn profile(name: &str) -> DataSourceProfile {
        let now = chrono::Utc::now();
        DataSourceProfile {
            id: Uuid::new_v4(),
            display_name: "fixture".into(),
            host: "127.0.0.1".into(),
            port: 5432,
            database: name.into(),
            username: "reader".into(),
            database_type: DatabaseType::PostgreSql,
            ssl_mode: SslMode::Require,
            security: ConnectionSecurity {
                ssh: Some(SshConfig {
                    host: "jump-dev.example".into(),
                    port: 22,
                    username: "ssh".into(),
                    authentication: SshAuthentication::Agent,
                    private_key: None,
                    known_hosts: None,
                }),
                ..ConnectionSecurity::default()
            },
            sqlite: None,
            connection_sync: None,
            server_source_id: None,
            environment: None,
            read_only_lock: false,
            created_at: now,
            updated_at: now,
        }
    }

    #[tokio::test]
    async fn scopes_isolate_jump_servers_and_case_sensitive_databases_and_keep_sqlite_portable() {
        let first = profile("Store");
        let mut second = first.clone();
        second.username = "writer".into();
        assert_eq!(database_scope(&first).await, database_scope(&second).await);
        second.security.ssh.as_mut().unwrap().host = "jump-prod.example".into();
        assert_ne!(alias_scope(&first), alias_scope(&second));
        assert_ne!(network_scope(&first, true), network_scope(&second, true));
        second = first.clone();
        second.database = "store".into();
        assert_ne!(database_scope(&first).await, database_scope(&second).await);
        assert_eq!(network_scope(&first, true), network_scope(&second, true));
        second.database.clear();
        assert_eq!(database_scope(&second).await, None);

        let origin = Uuid::new_v4();
        let mut local = profile("main");
        local.database_type = DatabaseType::Sqlite;
        local.connection_sync = Some(ConnectionSyncIdentity {
            origin_id: origin,
            pending: false,
        });
        let files = [
            tempfile::NamedTempFile::new().unwrap(),
            tempfile::NamedTempFile::new().unwrap(),
        ];
        let mut homes = Vec::new();
        for file in &files {
            local.sqlite = Some(SqliteFile {
                path: file.path().display().to_string(),
                access_directory: None,
            });
            assert_eq!(alias_scope(&local), Some(format!("db:sqlite:{origin}")));
            homes.push(database_scope(&local).await.unwrap());
        }
        assert_ne!(homes[0], homes[1]);
    }

    fn command_observation(key: &str) -> Observation {
        Observation {
            scope: Scope::Commands,
            kind: Kind::Command,
            group: None,
            key: key.into(),
        }
    }

    fn command_signals() -> SignalRequest {
        SignalRequest {
            scope: Scope::Commands,
            kind: Kind::Command,
            group: None,
        }
    }

    #[tokio::test]
    async fn usage_cache_deduplicates_batches_persists_and_invalidates_already_queued_writes() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let cache = LocalAdaptation::new(directory.path(), true);
        let generation = cache.generation().unwrap();
        assert!(
            cache
                .record(
                    &store,
                    vec![
                        command_observation("settings"),
                        command_observation("settings"),
                    ],
                    generation,
                )
                .await
                .unwrap()
        );
        let signals = cache.signals(&store, command_signals()).await.unwrap();
        assert_eq!(signals.len(), 1);
        assert!((signals[0].score - 1.0).abs() < 0.001);
        let mode: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(&cache.pool().await.unwrap())
            .await
            .unwrap();
        assert_eq!(mode, "wal");
        cache.pool().await.unwrap().close().await;
        drop(cache);

        let reopened = LocalAdaptation::new(directory.path(), true);
        assert_eq!(
            reopened
                .signals(&store, command_signals())
                .await
                .unwrap()
                .len(),
            1
        );
        assert_eq!(reopened.clear().await.unwrap(), 1);
        assert!(!directory.path().join("local-adaptation.sqlite3").exists());
        assert!(
            !reopened
                .record(&store, vec![command_observation("old-write")], generation)
                .await
                .unwrap()
        );
        assert!(
            reopened
                .signals(&store, command_signals())
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            store
                .list_workspace_records(None, None, true)
                .await
                .unwrap()
                .is_empty()
        );

        let generation = reopened.generation().unwrap();
        reopened.set_enabled(false).await;
        assert!(reopened.generation().is_none());
        assert!(
            !reopened
                .record(&store, vec![command_observation("disabled")], generation)
                .await
                .unwrap()
        );
        reopened.set_enabled(true).await;
        assert!(
            !reopened
                .record(&store, vec![command_observation("stale")], generation)
                .await
                .unwrap()
        );
        assert!(
            reopened
                .signals(&store, command_signals())
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn enforces_hard_caps_with_time_adjusted_scores() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let cache = LocalAdaptation::new(directory.path(), true);
        let pool = cache.pool().await.unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        sqlx::query(
            "WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<2000)
             INSERT INTO adapt_frecency (scope_key, entity_kind, entity_key, score, last_used_ms)
             SELECT 'global:v1:commands', 'command', CAST(i AS TEXT), 10.0, ? FROM seq",
        )
        .bind(now)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "UPDATE adapt_frecency SET score = 1.0, last_used_ms = ? WHERE entity_key = '1'",
        )
        .bind(now - 90 * DAY_MS)
        .execute(&pool)
        .await
        .unwrap();
        assert!(
            cache
                .record(
                    &store,
                    vec![command_observation("new")],
                    cache.generation().unwrap(),
                )
                .await
                .unwrap()
        );
        let signals = cache.signals(&store, command_signals()).await.unwrap();
        assert_eq!(signals.len(), 2000);
        assert!(signals.iter().any(|signal| signal.key == "new"));
        assert!(signals.iter().all(|signal| signal.key != "1"));
    }

    #[tokio::test]
    async fn self_heals_corrupted_sqlite_cache_on_open_and_clear() {
        let directory = tempfile::tempdir().unwrap();
        let db_path = directory.path().join("local-adaptation.sqlite3");
        let wal_path = sidecar_path(&db_path, "-wal");
        let shm_path = sidecar_path(&db_path, "-shm");
        std::fs::write(&db_path, b"not a valid sqlite database").unwrap();
        std::fs::write(&wal_path, b"corrupt wal").unwrap();
        std::fs::write(&shm_path, b"corrupt shm").unwrap();

        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let cache = LocalAdaptation::new(directory.path(), true);
        let generation = cache.generation().unwrap();
        assert!(
            cache
                .record(&store, vec![command_observation("healed")], generation)
                .await
                .unwrap()
        );
        let signals = cache.signals(&store, command_signals()).await.unwrap();
        assert_eq!(signals.len(), 1);
        assert_eq!(signals[0].key, "healed");

        // Close pool, re-corrupt all files on disk, and verify clear() removes them and heals.
        cache.close_and_remove_files().await.unwrap();
        std::fs::write(&db_path, b"corrupt again").unwrap();
        std::fs::write(&wal_path, b"corrupt wal").unwrap();
        std::fs::write(&shm_path, b"corrupt shm").unwrap();

        assert_eq!(cache.clear().await.unwrap(), 0);
        assert!(!db_path.exists());
        assert!(!wal_path.exists());
        assert!(!shm_path.exists());

        let next_gen = cache.generation().unwrap();
        assert_ne!(next_gen, generation);
        assert!(
            cache
                .record(&store, vec![command_observation("fresh")], next_gen)
                .await
                .unwrap()
        );
        let signals = cache.signals(&store, command_signals()).await.unwrap();
        assert_eq!(signals.len(), 1);
        assert_eq!(signals[0].key, "fresh");
    }

    #[tokio::test]
    async fn signals_and_forget_skip_creating_empty_file_and_forget_bumps_generation() {
        let directory = tempfile::tempdir().unwrap();
        let db_path = directory.path().join("local-adaptation.sqlite3");
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source = profile("orders_db");
        store.save_data_source(&source).await.unwrap();

        let cache = LocalAdaptation::new(directory.path(), true);
        assert!(
            cache
                .signals(&store, command_signals())
                .await
                .unwrap()
                .is_empty()
        );
        assert!(!db_path.exists());

        let table_req = SignalRequest {
            scope: Scope::Database {
                source_id: source.id,
            },
            kind: Kind::Table,
            group: None,
        };
        let before_gen = cache.generation().unwrap();
        cache
            .forget(&store, table_req, r#"["public","orders"]"#)
            .await
            .unwrap();
        assert!(!db_path.exists());
        assert_ne!(cache.generation().unwrap(), before_gen);

        // An in-flight write captured before forget() must not write back the forgotten table.
        assert!(
            !cache
                .record(
                    &store,
                    vec![Observation {
                        scope: Scope::Database {
                            source_id: source.id,
                        },
                        kind: Kind::Table,
                        group: None,
                        key: r#"["public","orders"]"#.into(),
                    }],
                    before_gen,
                )
                .await
                .unwrap()
        );
        assert!(!db_path.exists());
    }

    #[tokio::test]
    async fn sqlite_database_scope_remains_stable_after_parent_directory_deletion() {
        let root = tempfile::tempdir().unwrap();
        let nested = root.path().join("removed-folder").join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        let db_file = nested.join("app.sqlite");
        std::fs::write(&db_file, b"").unwrap();

        let mut local = profile("main");
        local.database_type = DatabaseType::Sqlite;
        local.sqlite = Some(SqliteFile {
            path: db_file.display().to_string(),
            access_directory: None,
        });
        let scope_before = database_scope(&local).await.unwrap();

        std::fs::remove_dir_all(root.path().join("removed-folder")).unwrap();
        let scope_after = database_scope(&local).await.unwrap();
        assert_eq!(scope_before, scope_after);
    }

    #[tokio::test]
    async fn clones_share_enabled_state_and_generation() {
        let directory = tempfile::tempdir().unwrap();
        let primary = LocalAdaptation::new(directory.path(), true);
        let cloned = primary.clone();

        assert!(primary.is_enabled());
        assert!(cloned.is_enabled());
        assert_eq!(primary.generation(), cloned.generation());

        primary.set_enabled(false).await;
        assert!(!primary.is_enabled());
        assert!(!cloned.is_enabled());
        assert_eq!(cloned.generation(), None);

        cloned.set_enabled(true).await;
        assert!(primary.is_enabled());
        assert!(cloned.is_enabled());
        assert_eq!(primary.generation(), cloned.generation());
    }

    #[tokio::test]
    async fn top_cooccurrences_returns_empty_without_opening_db_when_disabled() {
        let directory = tempfile::tempdir().unwrap();
        let db_path = directory.path().join("local-adaptation.sqlite3");
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source = profile("orders_db");
        store.save_data_source(&source).await.unwrap();

        let disabled = LocalAdaptation::new(directory.path(), false);
        assert!(
            disabled
                .all_cooccurrences_for_database(&store, source.id, None)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            disabled
                .top_cooccurrences_for_database(&store, source.id, None, 10)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(!db_path.exists());
    }

    fn cooccurrence_pairs(items: &[CooccurrencePairSignal]) -> Vec<(&str, &str)> {
        items
            .iter()
            .map(|item| (item.table_a.as_str(), item.table_b.as_str()))
            .collect()
    }

    #[tokio::test]
    async fn top_cooccurrences_for_database_decays_filters_and_ignores_aliases() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let source = profile("orders_db");
        store.save_data_source(&source).await.unwrap();
        let other_source = profile("other_db");
        store.save_data_source(&other_source).await.unwrap();

        let cache = LocalAdaptation::new(directory.path(), true);
        let scope = database_scope(&source).await.unwrap();
        let other_scope = database_scope(&other_source).await.unwrap();
        let pool = cache.pool().await.unwrap();
        let now = chrono::Utc::now().timestamp_millis();

        sqlx::query(
            "INSERT INTO adapt_table_cooccurrence (scope_key, table_a, table_b, score, last_used_ms)
             VALUES (?1, 'public.customers', 'public.orders', 4.0, ?2),
                    (?1, 'public.items', 'public.orders', 6.0, ?3),
                    (?1, 'public.billing', 'public.invoices', 2.0, ?2),
                    (?1, 'public.accounts', 'public.payments', 2.0, ?2),
                    (?1, 'public.archive', 'public.orders', 100.0, ?4),
                    (?5, 'public.secret_a', 'public.secret_b', 50.0, ?2)",
        )
        .bind(&scope)
        .bind(now)
        .bind(now - 60 * DAY_MS)
        .bind(now - MAX_AGE - DAY_MS)
        .bind(&other_scope)
        .execute(&pool)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO adapt_alias_disambig (scope_key, normalized_alias, table_key, score, last_used_ms)
             VALUES (?1, 'my_secret_alias', 'public.orders', 99.0, ?2)",
        )
        .bind(&scope)
        .bind(now)
        .execute(&pool)
        .await
        .unwrap();

        let all = cache
            .all_cooccurrences_for_database(&store, source.id, None)
            .await
            .unwrap();
        let top_all = cache
            .top_cooccurrences_for_database(&store, source.id, None, 10)
            .await
            .unwrap();
        assert_eq!(cooccurrence_pairs(&all), cooccurrence_pairs(&top_all));
        assert_eq!(
            cooccurrence_pairs(&all),
            vec![
                ("public.customers", "public.orders"),
                ("public.accounts", "public.payments"),
                ("public.billing", "public.invoices"),
                ("public.items", "public.orders"),
            ]
        );
        assert!(all[0].score > 3.9 && all[0].score <= 4.0);
        assert!(all[3].score > 1.4 && all[3].score < 1.6);
        assert!(
            cache
                .top_cooccurrences_for_database(&store, source.id, None, 0)
                .await
                .unwrap()
                .is_empty()
        );

        let limited = cache
            .top_cooccurrences_for_database(&store, source.id, Some(&[]), 2)
            .await
            .unwrap();
        assert_eq!(
            cooccurrence_pairs(&limited),
            vec![
                ("public.customers", "public.orders"),
                ("public.accounts", "public.payments"),
            ]
        );

        let seeds = vec!["public.orders".to_owned(), "public.accounts".to_owned()];
        let seeded = cache
            .all_cooccurrences_for_database(&store, source.id, Some(&seeds))
            .await
            .unwrap();
        assert_eq!(
            cooccurrence_pairs(&seeded),
            vec![
                ("public.customers", "public.orders"),
                ("public.accounts", "public.payments"),
                ("public.items", "public.orders"),
            ]
        );

        let clone = cache.clone();
        clone.set_enabled(false).await;
        assert!(
            cache
                .top_cooccurrences_for_database(&store, source.id, None, 10)
                .await
                .unwrap()
                .is_empty()
        );
    }
}
