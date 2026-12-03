//! Device-only search statistics. The cache has no credentials or query/filter text.
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
    time::Duration,
};

use schema_model::{DataSourceProfile, DatabaseType};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use snapshot_store::LocalSnapshotStore;
use sqlx::{
    AssertSqlSafe, Sqlite, SqlitePool, Transaction,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};
use tauri::State;
use tokio::sync::{Mutex, MutexGuard, OnceCell, Semaphore};
use uuid::Uuid;

pub(crate) mod sql_usage;

use crate::AppState;

const DAY_MS: i64 = 86_400_000;
const MAX_AGE: i64 = 180 * DAY_MS;
const HALF_LIFE: f64 = 30.0 * 86_400_000.0;
const TABLES: [&str; 4] = [
    "adapt_frecency",
    "adapt_table_cooccurrence",
    "adapt_column_affinity",
    "adapt_alias_disambig",
];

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

pub(crate) async fn database_scope(profile: &DataSourceProfile) -> Option<String> {
    if profile.database_type == DatabaseType::Sqlite {
        let sqlite = profile.sqlite.as_ref()?;
        let local = PathBuf::from(&sqlite.path);
        let path = match tokio::fs::canonicalize(&local).await {
            Ok(path) => path,
            Err(_) => tokio::fs::canonicalize(local.parent()?)
                .await
                .ok()?
                .join(local.file_name()?),
        };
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
    scope: Scope,
    kind: Kind,
    group: Option<String>,
    key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SignalRequest {
    scope: Scope,
    kind: Kind,
    group: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Signal {
    key: String,
    score: f64,
    last_used_ms: i64,
}

pub(crate) struct LocalAdaptation {
    path: PathBuf,
    pool: OnceCell<SqlitePool>,
    mutation: Mutex<()>,
    enabled: AtomicBool,
    generation: AtomicU64,
    parsers: Semaphore,
}

impl LocalAdaptation {
    pub(crate) fn new(cache_dir: &Path, enabled: bool) -> Self {
        Self {
            path: cache_dir.join("local-adaptation.sqlite3"),
            pool: OnceCell::new(),
            mutation: Mutex::new(()),
            enabled: AtomicBool::new(enabled),
            generation: AtomicU64::new(0),
            parsers: Semaphore::new(2),
        }
    }

    async fn pool(&self) -> Result<&SqlitePool, sqlx::Error> {
        self.pool
            .get_or_try_init(|| async {
                if let Some(parent) = self.path.parent() {
                    tokio::fs::create_dir_all(parent)
                        .await
                        .map_err(sqlx::Error::Io)?;
                }
                let pool = SqlitePoolOptions::new()
                    .max_connections(2)
                    .acquire_timeout(Duration::from_secs(3))
                    .connect_with(
                        SqliteConnectOptions::new()
                            .filename(&self.path)
                            .create_if_missing(true)
                            .journal_mode(SqliteJournalMode::Wal)
                            .synchronous(SqliteSynchronous::Normal)
                            .busy_timeout(Duration::from_secs(3)),
                    )
                    .await?;
                sqlx::raw_sql(include_str!("local_adaptation.sql"))
                    .execute(&pool)
                    .await?;
                Ok(pool)
            })
            .await
    }

    pub(crate) async fn lock(&self) -> MutexGuard<'_, ()> {
        self.mutation.lock().await
    }

    pub(crate) async fn set_enabled(&self, enabled: bool) {
        let _guard = self.lock().await;
        if self.enabled.swap(enabled, Ordering::Relaxed) != enabled {
            self.generation.fetch_add(1, Ordering::Relaxed);
        }
    }

    pub(crate) fn generation(&self) -> Option<u64> {
        self.enabled
            .load(Ordering::Relaxed)
            .then(|| self.generation.load(Ordering::Relaxed))
    }

    pub(crate) async fn clear(&self) -> Result<u64, sqlx::Error> {
        let _guard = self.lock().await;
        self.generation.fetch_add(1, Ordering::Relaxed);
        if self.pool.get().is_none() && !self.path.exists() {
            return Ok(0);
        }
        let mut tx = self.pool().await?.begin().await?;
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

    // The caller holds the mutation lock until the source has also been removed from the main store.
    pub(crate) async fn clear_source(
        &self,
        profile: &DataSourceProfile,
        parent: Option<&DataSourceProfile>,
    ) -> Result<u64, sqlx::Error> {
        if self.pool.get().is_none() && !self.path.exists() {
            return Ok(0);
        }
        let mut tx = self.pool().await?.begin().await?;
        let scope = if profile.is_server_connection() {
            network_scope(profile, true)
        } else {
            database_scope(profile).await
        };
        let mut deleted = 0;
        if let Some(scope) = scope {
            for table in TABLES {
                deleted += sqlx::query(AssertSqlSafe(format!(
                    "DELETE FROM {table} WHERE scope_key = ?"
                )))
                .bind(&scope)
                .execute(&mut *tx)
                .await?
                .rows_affected();
            }
        }
        if let Some(server) = parent.and_then(|profile| network_scope(profile, true)) {
            deleted += sqlx::query("DELETE FROM adapt_frecency WHERE scope_key = ? AND entity_kind = 'database' AND entity_key = ?")
                .bind(server).bind(&profile.database).execute(&mut *tx).await?.rows_affected();
        }
        tx.commit().await?;
        Ok(deleted)
    }

    pub(crate) async fn record(
        &self,
        store: &LocalSnapshotStore,
        observations: Vec<Observation>,
        generation: u64,
    ) -> Result<(), sqlx::Error> {
        let _guard = self.lock().await;
        if self.generation() != Some(generation) || observations.is_empty() {
            return Ok(());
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
            return Ok(());
        }
        let now = chrono::Utc::now().timestamp_millis();
        let mut tx = self.pool().await?.begin().await?;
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
        for table in TABLES {
            sqlx::query(AssertSqlSafe(format!(
                "DELETE FROM {table} WHERE last_used_ms < ?"
            )))
            .bind(now - MAX_AGE)
            .execute(&mut *tx)
            .await?;
        }
        for (scope, kind, group) in touched {
            kind.table().trim(&mut tx, &scope, &group, now).await?;
        }
        tx.commit().await
    }

    async fn signals(
        &self,
        store: &LocalSnapshotStore,
        input: SignalRequest,
    ) -> Result<Vec<Signal>, sqlx::Error> {
        if self.generation().is_none() || !input.scope.allows(input.kind) {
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
        let rows = sqlx::query_as::<_, (String, f64, i64)>(AssertSqlSafe(query))
            .bind(scope)
            .bind(param)
            .bind(now - MAX_AGE)
            .fetch_all(self.pool().await?)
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
        let Some(scope) = input.scope.resolve(store).await else {
            return Ok(());
        };
        sqlx::query("DELETE FROM adapt_frecency WHERE scope_key = ? AND entity_kind = 'table' AND entity_key = ?")
            .bind(scope).bind(key).execute(self.pool().await?).await?;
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
            .unwrap();
        let signals = cache.signals(&store, command_signals()).await.unwrap();
        assert_eq!(signals.len(), 1);
        assert!((signals[0].score - 1.0).abs() < 0.001);
        let mode: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(cache.pool().await.unwrap())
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
        reopened
            .record(&store, vec![command_observation("old-write")], generation)
            .await
            .unwrap();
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
        reopened
            .record(&store, vec![command_observation("disabled")], generation)
            .await
            .unwrap();
        reopened.set_enabled(true).await;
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
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "UPDATE adapt_frecency SET score = 1.0, last_used_ms = ? WHERE entity_key = '1'",
        )
        .bind(now - 90 * DAY_MS)
        .execute(pool)
        .await
        .unwrap();
        cache
            .record(
                &store,
                vec![command_observation("new")],
                cache.generation().unwrap(),
            )
            .await
            .unwrap();
        let signals = cache.signals(&store, command_signals()).await.unwrap();
        assert_eq!(signals.len(), 2000);
        assert!(signals.iter().any(|signal| signal.key == "new"));
        assert!(signals.iter().all(|signal| signal.key != "1"));
    }
}
