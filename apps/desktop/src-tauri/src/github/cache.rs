//! L1 device-local `SQLite` cache and shared runtime state for GitHub accounts, repo bindings, `ETag` HTTP cache, and managed worktree records.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use chrono::{TimeDelta, Utc};
use sqlx::{Row, SqlitePool};
use tokio::sync::{Mutex, RwLock};
use zeroize::Zeroizing;

use crate::local_sqlite_cache;

mod reset;

use super::{
    credentials,
    types::{
        ERR_NETWORK, ERR_VALIDATION, GitHubAccountSource, GitHubAccountSummary,
        GitHubManagedWorktreeRecord, GitHubRepoBinding, github_err, normalize_host,
        split_host_and_port, validate_repo_segment,
    },
};

const TOKEN_TTL_GH_CLI: Duration = Duration::from_mins(5);
const TOKEN_TTL_KEYCHAIN: Duration = Duration::from_mins(10);
const AUTH_FAILURE_COOLDOWN: Duration = Duration::from_mins(5);
const HTTP_CACHE_MAX_AGE: TimeDelta = TimeDelta::days(30);
const HTTP_CACHE_TARGET_BYTES: i64 = 64 * 1024 * 1024;

pub const GITHUB_CACHE_FILENAME: &str = "github-cache.sqlite3";

const GITHUB_CACHE_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS github_workspace (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    generation TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS github_accounts (
    id TEXT PRIMARY KEY NOT NULL,
    host TEXT NOT NULL,
    login TEXT NOT NULL,
    source TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    avatar_url TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS github_repo_bindings (
    repo_key TEXT PRIMARY KEY NOT NULL,
    host TEXT NOT NULL,
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    remote_name TEXT NOT NULL,
    account_id TEXT,
    branch_pattern TEXT,
    last_filter TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS github_http_cache (
    cache_key TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL,
    etag TEXT,
    body_json TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    next_page INTEGER
);

CREATE INDEX IF NOT EXISTS idx_github_http_cache_account
    ON github_http_cache(account_id);

CREATE TABLE IF NOT EXISTS github_managed_worktrees (
    repo_key TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    external_key TEXT NOT NULL,
    branch TEXT,
    purpose TEXT NOT NULL,
    head_sha TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (repo_key, worktree_path)
);

CREATE INDEX IF NOT EXISTS idx_github_managed_worktrees_repo
    ON github_managed_worktrees(repo_key);
";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpCacheEntry {
    pub etag: Option<String>,
    pub body_json: String,
    pub fetched_at: String,
    pub next_page: Option<u32>,
}

struct CachedTokenEntry {
    token: Zeroizing<String>,
    cached_at: Instant,
    source: GitHubAccountSource,
}

impl CachedTokenEntry {
    const fn ttl(&self) -> Duration {
        match self.source {
            GitHubAccountSource::GhCli => TOKEN_TTL_GH_CLI,
            GitHubAccountSource::Pat | GitHubAccountSource::Oauth => TOKEN_TTL_KEYCHAIN,
        }
    }
}

/// Shared Tauri-managed state for the GitHub subsystem (L1 `SQLite` cache + single HTTPS client + in-memory token cache).
pub struct GitHubState {
    cache_path: PathBuf,
    // Commands hold a read guard from account lookup through the last cache
    // write. A reset drains these readers before retiring their credentials.
    ready: RwLock<bool>,
    pub(super) oauth: super::oauth::Attempts,
    pub(super) account_mutations: Mutex<()>,
    workspace_generation: Mutex<Option<String>>,
    pool: Mutex<Option<SqlitePool>>,
    client: Result<reqwest::Client, String>,
    token_cache: Mutex<HashMap<String, CachedTokenEntry>>,
    auth_failure_cooldown: Mutex<HashMap<String, Instant>>,
}

fn is_allowed_redirect_target(previous: &reqwest::Url, next: &reqwest::Url) -> bool {
    if next.scheme() != "https" || !next.username().is_empty() || next.password().is_some() {
        return false;
    }
    let (Some(prev_host), Some(next_host)) = (previous.host_str(), next.host_str()) else {
        return false;
    };
    if prev_host.eq_ignore_ascii_case(next_host)
        && previous.port_or_known_default() == next.port_or_known_default()
    {
        return true;
    }
    let github_pair = (prev_host.eq_ignore_ascii_case("api.github.com")
        && next_host.eq_ignore_ascii_case("github.com"))
        || (prev_host.eq_ignore_ascii_case("github.com")
            && next_host.eq_ignore_ascii_case("api.github.com"));
    github_pair
        && previous.port_or_known_default() == Some(443)
        && next.port_or_known_default() == Some(443)
}

fn github_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            return attempt.stop();
        }
        let Some(previous) = attempt.previous().last() else {
            return attempt.stop();
        };
        if is_allowed_redirect_target(previous, attempt.url()) {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}

fn build_production_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(30))
        .redirect(github_redirect_policy())
        .user_agent(concat!("NodalStudio/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| {
            github_err(
                ERR_NETWORK,
                "Could not initialize the secure GitHub HTTPS client.",
            )
        })
}

async fn ensure_http_cache_schema(pool: &SqlitePool) -> Result<(), String> {
    let columns = sqlx::query("PRAGMA table_info(github_http_cache)")
        .fetch_all(pool)
        .await
        .map_err(|_| "Unable to inspect the local GitHub cache schema.".to_owned())?;
    let has_next_page = columns.iter().any(|row| {
        row.try_get::<String, _>("name")
            .is_ok_and(|name| name.eq_ignore_ascii_case("next_page"))
    });
    if !has_next_page {
        sqlx::query("ALTER TABLE github_http_cache ADD COLUMN next_page INTEGER")
            .execute(pool)
            .await
            .map_err(|_| "Unable to migrate the local GitHub cache schema.".to_owned())?;
    }
    Ok(())
}

impl GitHubState {
    /// Creates a new `GitHubState` backed by `{cache_dir}/github-cache.sqlite3`.
    pub fn new(cache_dir: &Path) -> Self {
        Self {
            cache_path: cache_dir.join(GITHUB_CACHE_FILENAME),
            ready: RwLock::new(true),
            oauth: super::oauth::Attempts::default(),
            account_mutations: Mutex::new(()),
            workspace_generation: Mutex::new(None),
            pool: Mutex::new(None),
            client: build_production_http_client(),
            token_cache: Mutex::new(HashMap::new()),
            auth_failure_cooldown: Mutex::new(HashMap::new()),
        }
    }

    #[cfg(test)]
    pub(crate) fn new_with_client(cache_dir: &Path, client: reqwest::Client) -> Self {
        Self {
            client: Ok(client),
            ..Self::new(cache_dir)
        }
    }

    /// Returns a cached in-memory zeroizing token for `account_id` if present and within TTL.
    /// Evicts the entry immediately if expired.
    pub async fn get_cached_token(&self, account_id: &str) -> Option<Zeroizing<String>> {
        let mut cache = self.token_cache.lock().await;
        if let Some(entry) = cache.get(account_id) {
            if entry.cached_at.elapsed() < entry.ttl() {
                return Some(entry.token.clone());
            }
            cache.remove(account_id);
        }
        None
    }

    /// Stores a zeroizing token in memory for `account_id` and clears any active auth failure cooldown.
    pub async fn put_cached_token(
        &self,
        account_id: &str,
        source: GitHubAccountSource,
        token: &Zeroizing<String>,
    ) {
        {
            let mut cache = self.token_cache.lock().await;
            cache.insert(
                account_id.to_owned(),
                CachedTokenEntry {
                    token: token.clone(),
                    cached_at: Instant::now(),
                    source,
                },
            );
        }
        self.clear_auth_cooldown(account_id).await;
    }

    /// Removes any cached in-memory token for `account_id`.
    pub async fn invalidate_cached_token(&self, account_id: &str) {
        self.token_cache.lock().await.remove(account_id);
    }

    /// Evicts any cached token and starts the background auth failure cooldown for `account_id`.
    pub async fn record_auth_failure(&self, account_id: &str) {
        self.token_cache.lock().await.remove(account_id);
        self.auth_failure_cooldown
            .lock()
            .await
            .insert(account_id.to_owned(), Instant::now());
    }

    /// Returns `true` if background polls for `account_id` are currently paused due to a recent auth failure.
    pub async fn is_in_auth_cooldown(&self, account_id: &str) -> bool {
        let mut cooldowns = self.auth_failure_cooldown.lock().await;
        if let Some(&failed_at) = cooldowns.get(account_id) {
            if failed_at.elapsed() < AUTH_FAILURE_COOLDOWN {
                return true;
            }
            cooldowns.remove(account_id);
        }
        false
    }

    /// Clears any active background auth failure cooldown for `account_id`.
    pub async fn clear_auth_cooldown(&self, account_id: &str) {
        self.auth_failure_cooldown.lock().await.remove(account_id);
    }

    /// Returns the path to the L1 GitHub `SQLite` cache file.
    #[allow(dead_code)]
    pub fn cache_path(&self) -> &Path {
        &self.cache_path
    }

    /// Returns the shared HTTPS `reqwest::Client`.
    ///
    /// # Errors
    /// Returns a `network::...` error if the secure HTTPS client failed to initialize.
    pub fn http_client(&self) -> Result<&reqwest::Client, String> {
        self.client.as_ref().map_err(Clone::clone)
    }

    /// Lazily opens (or rebuilds on corruption) the L1 `SQLite` connection pool.
    ///
    /// # Errors
    /// Returns an error message if the cache database cannot be opened or initialized.
    pub async fn pool(&self) -> Result<SqlitePool, String> {
        if let Some(pool) = self.try_open_existing().await? {
            return Ok(pool);
        }
        let mut guard = self.pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(pool.clone());
        }
        let pool = local_sqlite_cache::open_or_rebuild_pool(&self.cache_path, GITHUB_CACHE_SCHEMA)
            .await
            .map_err(|_| "Unable to open the local GitHub cache database.".to_owned())?;
        ensure_http_cache_schema(&pool).await?;
        if let Some(generation) = self.workspace_generation.lock().await.as_ref() {
            sqlx::query("INSERT INTO github_workspace (id, generation) VALUES (1, ?)")
                .bind(generation)
                .execute(&pool)
                .await
                .map_err(|_| "Unable to bind the GitHub cache to this workspace.".to_owned())?;
        }
        *guard = Some(pool.clone());
        Ok(pool)
    }

    async fn try_open_existing(&self) -> Result<Option<SqlitePool>, String> {
        self.open_existing(true).await
    }

    async fn open_existing(&self, recover_corruption: bool) -> Result<Option<SqlitePool>, String> {
        let mut guard = self.pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(Some(pool.clone()));
        }
        let Some(pool) =
            (match local_sqlite_cache::open_existing_pool(&self.cache_path, GITHUB_CACHE_SCHEMA)
                .await
            {
                Ok(pool) => pool,
                Err(sqlx::Error::Database(ref error))
                    if recover_corruption
                        && error
                            .code()
                            .and_then(|code| code.parse::<u32>().ok())
                            .is_some_and(|code| matches!(code & 0xff, 11 | 26)) =>
                {
                    let _ = local_sqlite_cache::remove_files(&self.cache_path).await;
                    return Ok(None);
                }
                Err(_) => {
                    return Err("Unable to open the local GitHub cache database.".to_owned());
                }
            })
        else {
            return Ok(None);
        };
        if let Some(expected) = self.workspace_generation.lock().await.as_ref() {
            let actual: Option<String> =
                sqlx::query_scalar("SELECT generation FROM github_workspace WHERE id = 1")
                    .fetch_optional(&pool)
                    .await
                    .map_err(|_| "Unable to check the GitHub workspace.".to_owned())?;
            if actual.as_ref() != Some(expected) {
                // A pre-reset backup is not a fresh sign-in. Retire bindings
                // and response bodies as well as the obsolete account list.
                pool.close().await;
                local_sqlite_cache::remove_files(&self.cache_path)
                    .await
                    .map_err(|_| "Unable to retire the previous GitHub workspace.".to_owned())?;
                return Ok(None);
            }
        }
        ensure_http_cache_schema(&pool).await?;
        *guard = Some(pool.clone());
        Ok(Some(pool))
    }

    /// Lists all persisted GitHub accounts ordered by most recently updated first.
    ///
    /// # Errors
    /// Returns an error if the local `SQLite` cache cannot be queried.
    pub async fn list_accounts(&self) -> Result<Vec<GitHubAccountSummary>, String> {
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(Vec::new());
        };
        let rows = sqlx::query(
            "SELECT id, host, login, source, scopes_json, avatar_url, updated_at
             FROM github_accounts
             ORDER BY updated_at DESC, host ASC, login ASC",
        )
        .fetch_all(&pool)
        .await
        .map_err(|_| "Unable to read local GitHub accounts.".to_owned())?;

        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            if let Some(summary) = row_to_account_summary(&row) {
                out.push(summary);
            }
        }
        Ok(out)
    }

    /// Looks up a single GitHub account by ID.
    ///
    /// # Errors
    /// Returns an error if the local `SQLite` cache cannot be queried.
    pub async fn get_account(
        &self,
        account_id: &str,
    ) -> Result<Option<GitHubAccountSummary>, String> {
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(None);
        };
        let row = sqlx::query(
            "SELECT id, host, login, source, scopes_json, avatar_url, updated_at
             FROM github_accounts
             WHERE id = ?",
        )
        .bind(account_id)
        .fetch_optional(&pool)
        .await
        .map_err(|_| "Unable to read the selected GitHub account.".to_owned())?;
        Ok(row.as_ref().and_then(row_to_account_summary))
    }

    /// Inserts or updates a GitHub account summary in the local cache.
    ///
    /// # Errors
    /// Returns an error if the database write fails.
    pub async fn upsert_account(&self, account: &GitHubAccountSummary) -> Result<(), String> {
        let pool = self.pool().await?;
        let scopes_json = serde_json::to_string(&account.scopes)
            .map_err(|_| "Unable to serialize GitHub account scopes.".to_owned())?;
        sqlx::query(
            "INSERT INTO github_accounts (id, host, login, source, scopes_json, avatar_url, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               host = excluded.host,
               login = excluded.login,
               source = excluded.source,
               scopes_json = excluded.scopes_json,
               avatar_url = excluded.avatar_url,
               updated_at = excluded.updated_at",
        )
        .bind(&account.id)
        .bind(&account.host)
        .bind(&account.login)
        .bind(account.source.as_str())
        .bind(&scopes_json)
        .bind(&account.avatar_url)
        .bind(&account.updated_at)
        .execute(&pool)
        .await
        .map_err(|_| "Unable to save the GitHub account locally.".to_owned())?;
        Ok(())
    }

    /// Removes a GitHub account, unbinds any repo bindings referencing it, and clears its HTTP cache.
    ///
    /// # Errors
    /// Returns an error if the database mutation fails.
    pub async fn remove_account(
        &self,
        account_id: &str,
    ) -> Result<Option<GitHubAccountSummary>, String> {
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(None);
        };
        let existing = self.get_account(account_id).await?;
        let mut tx = pool
            .begin()
            .await
            .map_err(|_| "Unable to begin GitHub account removal.".to_owned())?;
        sqlx::query("DELETE FROM github_http_cache WHERE account_id = ?")
            .bind(account_id)
            .execute(&mut *tx)
            .await
            .map_err(|_| "Unable to clear cached GitHub responses for the account.".to_owned())?;
        sqlx::query("UPDATE github_repo_bindings SET account_id = NULL WHERE account_id = ?")
            .bind(account_id)
            .execute(&mut *tx)
            .await
            .map_err(|_| "Unable to clear repository account bindings.".to_owned())?;
        sqlx::query("DELETE FROM github_accounts WHERE id = ?")
            .bind(account_id)
            .execute(&mut *tx)
            .await
            .map_err(|_| "Unable to remove the GitHub account.".to_owned())?;
        tx.commit()
            .await
            .map_err(|_| "Unable to commit GitHub account removal.".to_owned())?;
        self.invalidate_cached_token(account_id).await;
        self.clear_auth_cooldown(account_id).await;
        Ok(existing)
    }

    /// Fetches a persisted repository binding by `repo_key`.
    ///
    /// # Errors
    /// Returns an error if the local `SQLite` cache cannot be queried.
    pub async fn get_repo_binding(
        &self,
        repo_key: &str,
    ) -> Result<Option<GitHubRepoBinding>, String> {
        let trimmed = repo_key.trim();
        if trimmed.is_empty() {
            return Err(github_err(ERR_VALIDATION, "Repository key is required."));
        }
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(None);
        };
        let row = sqlx::query(
            "SELECT repo_key, host, owner, repo, remote_name, account_id, branch_pattern, last_filter, updated_at
             FROM github_repo_bindings
             WHERE repo_key = ?",
        )
        .bind(trimmed)
        .fetch_optional(&pool)
        .await
        .map_err(|_| "Unable to read the GitHub repository binding.".to_owned())?;

        Ok(row.as_ref().and_then(row_to_repo_binding))
    }

    /// Saves a repository binding. If the bound account changes, clears cached HTTP responses for the previous account.
    ///
    /// # Errors
    /// Returns a validation error if fields are invalid, or a database error on write failure.
    pub async fn set_repo_binding(
        &self,
        mut binding: GitHubRepoBinding,
    ) -> Result<GitHubRepoBinding, String> {
        let repo_key = binding.repo_key.trim().to_owned();
        if repo_key.is_empty() || repo_key.len() > 512 {
            return Err(github_err(ERR_VALIDATION, "Invalid repository key."));
        }
        binding.repo_key = repo_key;
        binding.host = normalize_host(&binding.host)?;
        binding.owner = validate_repo_segment(&binding.owner, "owner")?;
        binding.repo = validate_repo_segment(&binding.repo, "repository")?;
        let remote_name = binding.remote_name.trim().to_owned();
        binding.remote_name = if remote_name.is_empty() {
            "origin".to_owned()
        } else {
            remote_name
        };
        binding.account_id = binding
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        if binding.updated_at.trim().is_empty() {
            binding.updated_at = Utc::now().to_rfc3339();
        }

        let previous_account_id = self
            .get_repo_binding(&binding.repo_key)
            .await?
            .and_then(|prev| prev.account_id);

        let pool = self.pool().await?;
        sqlx::query(
            "INSERT INTO github_repo_bindings (
                 repo_key, host, owner, repo, remote_name, account_id, branch_pattern, last_filter, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(repo_key) DO UPDATE SET
                 host = excluded.host,
                 owner = excluded.owner,
                 repo = excluded.repo,
                 remote_name = excluded.remote_name,
                 account_id = excluded.account_id,
                 branch_pattern = excluded.branch_pattern,
                 last_filter = excluded.last_filter,
                 updated_at = excluded.updated_at",
        )
        .bind(&binding.repo_key)
        .bind(&binding.host)
        .bind(&binding.owner)
        .bind(&binding.repo)
        .bind(&binding.remote_name)
        .bind(&binding.account_id)
        .bind(&binding.branch_pattern)
        .bind(&binding.last_filter)
        .bind(&binding.updated_at)
        .execute(&pool)
        .await
        .map_err(|_| "Unable to save the GitHub repository binding.".to_owned())?;

        if let Some(prev_acct) = previous_account_id
            && Some(prev_acct.as_str()) != binding.account_id.as_deref()
        {
            let _ = self.clear_http_cache_for_account(&prev_acct).await;
        }
        Ok(binding)
    }

    /// Reads an `ETag`-cached HTTP response payload for `cache_key`.
    ///
    /// # Errors
    /// Returns an error if the database query fails.
    pub async fn get_http_cache(&self, cache_key: &str) -> Result<Option<HttpCacheEntry>, String> {
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(None);
        };
        let row = sqlx::query(
            "SELECT etag, body_json, fetched_at, next_page
             FROM github_http_cache
             WHERE cache_key = ?",
        )
        .bind(cache_key)
        .fetch_optional(&pool)
        .await
        .map_err(|_| "Unable to read the GitHub HTTP cache.".to_owned())?;

        Ok(row.and_then(|r| {
            let next_page_raw: Option<i64> = r.try_get("next_page").ok()?;
            Some(HttpCacheEntry {
                etag: r.try_get("etag").ok()?,
                body_json: r.try_get("body_json").ok()?,
                fetched_at: r.try_get("fetched_at").ok()?,
                next_page: next_page_raw.and_then(|v| u32::try_from(v).ok()),
            })
        }))
    }

    /// Inserts or updates a cached HTTP response with optional `ETag` and `next_page`.
    ///
    /// # Errors
    /// Returns an error if the database write fails.
    pub async fn put_http_cache(
        &self,
        cache_key: &str,
        account_id: &str,
        etag: Option<&str>,
        body_json: &str,
        fetched_at: &str,
        next_page: Option<u32>,
    ) -> Result<(), String> {
        let pool = self.pool().await?;
        sqlx::query(
            "INSERT INTO github_http_cache (cache_key, account_id, etag, body_json, fetched_at, next_page)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(cache_key) DO UPDATE SET
                 account_id = excluded.account_id,
                 etag = excluded.etag,
                 body_json = excluded.body_json,
                 fetched_at = excluded.fetched_at,
                 next_page = excluded.next_page",
        )
        .bind(cache_key)
        .bind(account_id)
        .bind(etag)
        .bind(body_json)
        .bind(fetched_at)
        .bind(next_page.map(i64::from))
        .execute(&pool)
        .await
        .map_err(|_| "Unable to save the GitHub HTTP cache entry.".to_owned())?;
        Ok(())
    }

    /// Refreshes the timestamp (and optionally `ETag` / `next_page`) of an existing cached entry after HTTP 304.
    ///
    /// # Errors
    /// Returns an error if the database update fails.
    pub async fn touch_http_cache(
        &self,
        cache_key: &str,
        etag: Option<&str>,
        fetched_at: &str,
        next_page: Option<u32>,
    ) -> Result<(), String> {
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(());
        };
        sqlx::query(
            "UPDATE github_http_cache
             SET etag = COALESCE(?, etag),
                 fetched_at = ?,
                 next_page = COALESCE(?, next_page)
             WHERE cache_key = ?",
        )
        .bind(etag)
        .bind(fetched_at)
        .bind(next_page.map(i64::from))
        .bind(cache_key)
        .execute(&pool)
        .await
        .map_err(|_| "Unable to refresh the GitHub HTTP cache entry.".to_owned())?;
        Ok(())
    }

    /// Clears all cached HTTP payloads associated with a specific GitHub account.
    ///
    /// # Errors
    /// Returns an error if the database delete fails.
    pub async fn clear_http_cache_for_account(&self, account_id: &str) -> Result<u64, String> {
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(0);
        };
        let affected = sqlx::query("DELETE FROM github_http_cache WHERE account_id = ?")
            .bind(account_id)
            .execute(&pool)
            .await
            .map_err(|_| "Unable to clear the GitHub HTTP cache for this account.".to_owned())?
            .rows_affected();
        Ok(affected)
    }

    /// Clears cached HTTP payloads for a single repository `(host, owner, repo)` under `account_id`,
    /// preserving cached entries for other repositories and accounts.
    ///
    /// # Errors
    /// Returns a validation error for invalid host/owner/repo inputs, or an error if database operations fail.
    pub async fn clear_http_cache_for_repo(
        &self,
        account_id: &str,
        host: &str,
        owner: &str,
        repo: &str,
    ) -> Result<u64, String> {
        let clean_host = normalize_host(host)?;
        let clean_owner = validate_repo_segment(owner, "owner")?;
        let clean_repo = validate_repo_segment(repo, "repository")?;
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(0);
        };
        let rows = sqlx::query("SELECT cache_key FROM github_http_cache WHERE account_id = ?")
            .bind(account_id)
            .fetch_all(&pool)
            .await
            .map_err(|_| {
                "Unable to inspect the GitHub HTTP cache for this repository.".to_owned()
            })?;

        let matching_keys: Vec<String> = rows
            .into_iter()
            .filter_map(|row| row.try_get::<String, _>("cache_key").ok())
            .filter(|cache_key| {
                cache_key_matches_repo(
                    cache_key,
                    account_id,
                    &clean_host,
                    &clean_owner,
                    &clean_repo,
                )
            })
            .collect();

        if matching_keys.is_empty() {
            return Ok(0);
        }

        let mut tx = pool
            .begin()
            .await
            .map_err(|_| "Unable to begin repository cache invalidation.".to_owned())?;
        let mut deleted = 0_u64;
        for key in &matching_keys {
            let affected =
                sqlx::query("DELETE FROM github_http_cache WHERE account_id = ? AND cache_key = ?")
                    .bind(account_id)
                    .bind(key)
                    .execute(&mut *tx)
                    .await
                    .map_err(|_| {
                        "Unable to clear cached GitHub responses for this repository.".to_owned()
                    })?
                    .rows_affected();
            deleted = deleted.saturating_add(affected);
        }
        tx.commit()
            .await
            .map_err(|_| "Unable to commit repository cache invalidation.".to_owned())?;
        Ok(deleted)
    }

    /// Clears all regenerable GitHub HTTP cache rows (preserving accounts, bindings, and worktree metadata).
    ///
    /// # Errors
    /// Returns an error if the database delete fails.
    pub async fn clear_all_http_cache(&self) -> Result<u64, String> {
        let _access = self.begin_operation().await?;
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(0);
        };
        let affected = sqlx::query("DELETE FROM github_http_cache")
            .execute(&pool)
            .await
            .map_err(|_| "Unable to clear the local GitHub HTTP cache.".to_owned())?
            .rows_affected();
        Ok(affected)
    }

    pub(crate) async fn prune_http_cache(&self) -> Result<(), String> {
        let _access = self.begin_operation().await?;
        if !local_sqlite_cache::is_regular_cache_file(&self.cache_path)
            .await
            .map_err(|_| "Unable to inspect the GitHub cache file.")?
        {
            return Ok(());
        }
        let Some(pool) = self.open_existing(false).await? else {
            return Ok(());
        };
        let cutoff = (Utc::now() - HTTP_CACHE_MAX_AGE).to_rfc3339();
        prune_http_payloads(&pool, &cutoff, HTTP_CACHE_TARGET_BYTES)
            .await
            .map_err(|_| "Unable to prune the GitHub HTTP cache.")?;
        local_sqlite_cache::reclaim_free_pages(&pool)
            .await
            .map_err(|_| "Unable to reclaim unused GitHub cache space.".to_owned())
    }

    /// Lists managed worktree records for a given `repo_key`.
    ///
    /// # Errors
    /// Returns a validation error if `repo_key` is empty, or a database error on query failure.
    pub async fn list_managed_worktrees(
        &self,
        repo_key: &str,
    ) -> Result<Vec<GitHubManagedWorktreeRecord>, String> {
        let trimmed = repo_key.trim();
        if trimmed.is_empty() {
            return Err(github_err(ERR_VALIDATION, "Repository key is required."));
        }
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(Vec::new());
        };
        let rows = sqlx::query(
            "SELECT repo_key, external_key, worktree_path, branch, purpose, head_sha, updated_at
             FROM github_managed_worktrees
             WHERE repo_key = ?
             ORDER BY updated_at DESC, worktree_path ASC",
        )
        .bind(trimmed)
        .fetch_all(&pool)
        .await
        .map_err(|_| "Unable to list GitHub managed worktrees.".to_owned())?;

        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            if let Some(rec) = row_to_managed_worktree(&row) {
                out.push(rec);
            }
        }
        Ok(out)
    }

    /// Inserts or updates a managed worktree record.
    ///
    /// # Errors
    /// Returns a validation error for invalid inputs or a database error on write failure.
    pub async fn record_managed_worktree(
        &self,
        mut record: GitHubManagedWorktreeRecord,
    ) -> Result<GitHubManagedWorktreeRecord, String> {
        record.repo_key = record.repo_key.trim().to_owned();
        record.external_key = record.external_key.trim().to_owned();
        record.worktree_path = record.worktree_path.trim().to_owned();
        record.purpose = record.purpose.trim().to_ascii_lowercase();
        if record.repo_key.is_empty()
            || record.external_key.is_empty()
            || record.worktree_path.is_empty()
        {
            return Err(github_err(
                ERR_VALIDATION,
                "Managed worktree requires repoKey, externalKey, and worktreePath.",
            ));
        }
        if !matches!(record.purpose.as_str(), "develop" | "review") {
            return Err(github_err(
                ERR_VALIDATION,
                "Managed worktree purpose must be 'develop' or 'review'.",
            ));
        }
        if record.updated_at.trim().is_empty() {
            record.updated_at = Utc::now().to_rfc3339();
        }
        let pool = self.pool().await?;
        sqlx::query(
            "INSERT INTO github_managed_worktrees (
                 repo_key, worktree_path, external_key, branch, purpose, head_sha, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(repo_key, worktree_path) DO UPDATE SET
                 external_key = excluded.external_key,
                 branch = excluded.branch,
                 purpose = excluded.purpose,
                 head_sha = excluded.head_sha,
                 updated_at = excluded.updated_at",
        )
        .bind(&record.repo_key)
        .bind(&record.worktree_path)
        .bind(&record.external_key)
        .bind(&record.branch)
        .bind(&record.purpose)
        .bind(&record.head_sha)
        .bind(&record.updated_at)
        .execute(&pool)
        .await
        .map_err(|_| "Unable to save the GitHub managed worktree record.".to_owned())?;
        Ok(record)
    }

    // A later rebind of the same path must survive a delayed closeout.
    #[cfg(not(feature = "mac-app-store"))]
    pub(crate) async fn delete_matching_managed_worktree(
        &self,
        binding: &GitHubManagedWorktreeRecord,
    ) -> Result<bool, String> {
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(false);
        };
        let affected = sqlx::query(
            "DELETE FROM github_managed_worktrees
             WHERE repo_key = ? AND worktree_path = ? AND external_key = ?
               AND purpose = ? AND branch IS ? AND head_sha IS ? AND updated_at = ?",
        )
        .bind(&binding.repo_key)
        .bind(&binding.worktree_path)
        .bind(&binding.external_key)
        .bind(&binding.purpose)
        .bind(&binding.branch)
        .bind(&binding.head_sha)
        .bind(&binding.updated_at)
        .execute(&pool)
        .await
        .map_err(|_| "Unable to delete the GitHub managed worktree record.".to_owned())?
        .rows_affected();
        Ok(affected == 1)
    }

    /// Deletes a managed worktree record by `(repo_key, worktree_path)`.
    ///
    /// # Errors
    /// Returns a validation error if keys are empty, or a database error on delete failure.
    pub async fn delete_managed_worktree_record(
        &self,
        repo_key: &str,
        worktree_path: &str,
    ) -> Result<u64, String> {
        let trimmed_repo = repo_key.trim();
        let trimmed_path = worktree_path.trim();
        if trimmed_repo.is_empty() || trimmed_path.is_empty() {
            return Err(github_err(
                ERR_VALIDATION,
                "Repository key and worktree path are required.",
            ));
        }
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(0);
        };
        let affected = sqlx::query(
            "DELETE FROM github_managed_worktrees WHERE repo_key = ? AND worktree_path = ?",
        )
        .bind(trimmed_repo)
        .bind(trimmed_path)
        .execute(&pool)
        .await
        .map_err(|_| "Unable to delete the GitHub managed worktree record.".to_owned())?
        .rows_affected();
        Ok(affected)
    }

    /// Purges all GitHub keyring tokens for known accounts and removes all L1 GitHub `SQLite` cache files.
    /// Standalone purge keeps the original cache intact on keychain failure.
    ///
    /// # Errors
    /// Returns an error if listing accounts, deleting any GitHub keychain token, or removing `SQLite` cache files fails.
    pub async fn purge_all_for_reset(&self) -> Result<u64, String> {
        self.purge_all_for_reset_with(|account_id| async move {
            credentials::delete_token(&account_id).await
        })
        .await
    }

    async fn purge_all_for_reset_with<F, Fut>(&self, mut delete_token_fn: F) -> Result<u64, String>
    where
        F: FnMut(String) -> Fut,
        Fut: std::future::Future<Output = Result<(), String>>,
    {
        let _exclusive = self.ready.write().await;
        let accounts = self.list_accounts().await?;
        let account_count = u64::try_from(accounts.len()).unwrap_or(0);
        let mut failed_accounts = Vec::new();
        for account in &accounts {
            if account.source != GitHubAccountSource::GhCli
                && delete_token_fn(account.id.clone()).await.is_err()
            {
                failed_accounts.push(account.id.clone());
            }
        }
        if !failed_accounts.is_empty() {
            return Err(format!(
                "Unable to remove {} GitHub credential(s) from the system keychain. Local GitHub account records were preserved so you can unlock the keychain and retry factory reset.",
                failed_accounts.len()
            ));
        }
        self.remove_cache().await?;
        Ok(account_count)
    }

    async fn remove_cache(&self) -> Result<(), String> {
        let mut guard = self.pool.lock().await;
        if let Some(pool) = guard.take() {
            pool.close().await;
        }
        self.token_cache.lock().await.clear();
        self.auth_failure_cooldown.lock().await.clear();
        local_sqlite_cache::remove_files(&self.cache_path)
            .await
            .map_err(|_| "Unable to remove the local GitHub cache files.".to_owned())
    }
}

async fn prune_http_payloads(
    pool: &SqlitePool,
    cutoff: &str,
    target_bytes: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "WITH recent AS (
             SELECT cache_key, SUM(length(CAST(body_json AS BLOB))) OVER (
                 ORDER BY julianday(fetched_at) DESC, cache_key ROWS UNBOUNDED PRECEDING
             ) AS running_bytes
             FROM github_http_cache
             WHERE julianday(fetched_at) >= julianday(?1)
         )
         DELETE FROM github_http_cache
         WHERE cache_key NOT IN (SELECT cache_key FROM recent WHERE running_bytes <= ?2)",
    )
    .bind(cutoff)
    .bind(target_bytes)
    .execute(pool)
    .await?;
    Ok(())
}

/// Clears regenerable GitHub HTTP cache rows directly at `cache_dir` without requiring managed state.
///
/// # Errors
/// Returns an error if the cache database cannot be cleared.
#[allow(dead_code)]
pub async fn clear_http_cache_at_dir(cache_dir: &Path) -> Result<u64, String> {
    let state = GitHubState::new(cache_dir);
    let cleared = state.clear_all_http_cache().await?;
    let mut guard = state.pool.lock().await;
    if let Some(pool) = guard.take() {
        pool.close().await;
    }
    Ok(cleared)
}

/// Purges all GitHub credentials and L1 cache files directly at `cache_dir` for factory reset.
///
/// # Errors
/// Returns an error if removing cache files fails.
#[allow(dead_code)]
pub async fn purge_all_at_dir(cache_dir: &Path) -> Result<u64, String> {
    let state = GitHubState::new(cache_dir);
    state.purge_all_for_reset().await
}

fn url_matches_github_host(url: &reqwest::Url, clean_host: &str) -> bool {
    let Some(url_host) = url.host_str() else {
        return false;
    };
    let url_port = url.port_or_known_default();
    if clean_host.eq_ignore_ascii_case("github.com") {
        (url_host.eq_ignore_ascii_case("api.github.com")
            || url_host.eq_ignore_ascii_case("github.com"))
            && url_port == Some(443)
    } else {
        let (expected_host, expected_port) = split_host_and_port(clean_host);
        url_host.eq_ignore_ascii_case(expected_host)
            && url_port == Some(expected_port.unwrap_or(443))
    }
}

fn cache_key_matches_repo(
    cache_key: &str,
    account_id: &str,
    clean_host: &str,
    clean_owner: &str,
    clean_repo: &str,
) -> bool {
    let Some(raw_url) = cache_key
        .strip_prefix(account_id)
        .and_then(|rest| rest.strip_prefix('|'))
    else {
        return false;
    };
    let Ok(url) = reqwest::Url::parse(raw_url) else {
        return false;
    };
    if !url_matches_github_host(&url, clean_host) {
        return false;
    }
    let segments: Vec<&str> = url
        .path_segments()
        .map(|segs| segs.filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    let api_segments = if segments.len() >= 2
        && segments[0].eq_ignore_ascii_case("api")
        && segments[1].eq_ignore_ascii_case("v3")
    {
        &segments[2..]
    } else {
        segments.as_slice()
    };

    if api_segments.len() >= 3
        && api_segments[0].eq_ignore_ascii_case("repos")
        && api_segments[1].eq_ignore_ascii_case(clean_owner)
        && api_segments[2].eq_ignore_ascii_case(clean_repo)
    {
        return true;
    }

    if api_segments.len() == 2
        && api_segments[0].eq_ignore_ascii_case("search")
        && api_segments[1].eq_ignore_ascii_case("issues")
    {
        let repo_qualifier = format!("repo:{clean_owner}/{clean_repo}");
        return url.query_pairs().any(|(key, val)| {
            key == "q"
                && val
                    .split_whitespace()
                    .any(|token| token.eq_ignore_ascii_case(&repo_qualifier))
        });
    }

    false
}

fn row_to_account_summary(row: &sqlx::sqlite::SqliteRow) -> Option<GitHubAccountSummary> {
    let source_raw: String = row.try_get("source").ok()?;
    let source = GitHubAccountSource::parse(&source_raw)?;
    let scopes_json: String = row.try_get("scopes_json").ok()?;
    let scopes: Vec<String> = serde_json::from_str(&scopes_json).unwrap_or_default();
    Some(GitHubAccountSummary {
        id: row.try_get("id").ok()?,
        host: row.try_get("host").ok()?,
        login: row.try_get("login").ok()?,
        source,
        scopes,
        avatar_url: row.try_get("avatar_url").ok()?,
        updated_at: row.try_get("updated_at").ok()?,
    })
}

fn row_to_repo_binding(row: &sqlx::sqlite::SqliteRow) -> Option<GitHubRepoBinding> {
    Some(GitHubRepoBinding {
        repo_key: row.try_get("repo_key").ok()?,
        host: row.try_get("host").ok()?,
        owner: row.try_get("owner").ok()?,
        repo: row.try_get("repo").ok()?,
        remote_name: row.try_get("remote_name").ok()?,
        account_id: row.try_get("account_id").ok()?,
        branch_pattern: row.try_get("branch_pattern").ok()?,
        last_filter: row.try_get("last_filter").ok()?,
        updated_at: row.try_get("updated_at").ok()?,
    })
}

fn row_to_managed_worktree(row: &sqlx::sqlite::SqliteRow) -> Option<GitHubManagedWorktreeRecord> {
    Some(GitHubManagedWorktreeRecord {
        repo_key: row.try_get("repo_key").ok()?,
        external_key: row.try_get("external_key").ok()?,
        worktree_path: row.try_get("worktree_path").ok()?,
        branch: row.try_get("branch").ok()?,
        purpose: row.try_get("purpose").ok()?,
        head_sha: row.try_get("head_sha").ok()?,
        updated_at: row.try_get("updated_at").ok()?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn http_cache_retention_applies_age_and_byte_limits_to_responses_only() {
        let dir = tempfile::tempdir().unwrap();
        let state = GitHubState::new(dir.path());
        let acct = GitHubAccountSummary {
            id: "pat:github.com:alice".into(),
            host: "github.com".into(),
            login: "alice".into(),
            source: GitHubAccountSource::Pat,
            scopes: vec![],
            avatar_url: None,
            updated_at: "2026-12-06T00:00:00Z".into(),
        };
        state.upsert_account(&acct).await.unwrap();
        let now = Utc::now();
        for (key, days_ago) in [("expired", 31), ("older", 2), ("newer", 1)] {
            state
                .put_http_cache(
                    key,
                    &acct.id,
                    None,
                    "\"猫\"",
                    &(now - TimeDelta::days(days_ago)).to_rfc3339(),
                    None,
                )
                .await
                .unwrap();
        }

        state.prune_http_cache().await.unwrap();
        assert!(state.get_http_cache("expired").await.unwrap().is_none());
        assert!(state.get_http_cache("older").await.unwrap().is_some());

        let pool = state.pool().await.unwrap();
        prune_http_payloads(&pool, &(now - HTTP_CACHE_MAX_AGE).to_rfc3339(), 6)
            .await
            .unwrap();
        assert!(state.get_http_cache("older").await.unwrap().is_none());
        assert!(state.get_http_cache("newer").await.unwrap().is_some());
        assert_eq!(state.list_accounts().await.unwrap().as_slice(), &[acct]);
    }

    #[tokio::test]
    async fn accounts_bindings_http_cache_and_worktrees_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let state = GitHubState::new(dir.path());

        let acct1 = GitHubAccountSummary {
            id: "pat:github.com:alice".into(),
            host: "github.com".into(),
            login: "alice".into(),
            source: GitHubAccountSource::Pat,
            scopes: vec!["repo".into()],
            avatar_url: Some("https://avatars.example/alice".into()),
            updated_at: "2026-12-06T00:00:00Z".into(),
        };
        state.upsert_account(&acct1).await.unwrap();
        assert_eq!(state.list_accounts().await.unwrap().len(), 1);

        state
            .put_http_cache(
                "k1",
                &acct1.id,
                Some("W/\"abc\""),
                r#"[{"number":1}]"#,
                "2026-12-06T00:01:00Z",
                Some(2),
            )
            .await
            .unwrap();
        let cached = state.get_http_cache("k1").await.unwrap().unwrap();
        assert_eq!(cached.etag.as_deref(), Some("W/\"abc\""));
        assert_eq!(cached.next_page, Some(2));

        let binding = GitHubRepoBinding {
            repo_key: "repo-1".into(),
            host: "GitHub.com".into(),
            owner: "claycosmos".into(),
            repo: "NodalStudio".into(),
            remote_name: "origin".into(),
            account_id: Some(acct1.id.clone()),
            branch_pattern: Some("gh/{number}-{slug}".into()),
            last_filter: Some("needs_action".into()),
            updated_at: String::new(),
        };
        let saved_binding = state.set_repo_binding(binding).await.unwrap();
        assert_eq!(saved_binding.host, "github.com");
        assert_eq!(
            state
                .get_repo_binding("repo-1")
                .await
                .unwrap()
                .unwrap()
                .account_id
                .as_deref(),
            Some("pat:github.com:alice")
        );

        // Switching bound account clears previous account's HTTP cache.
        let mut switched = saved_binding.clone();
        switched.account_id = Some("pat:github.com:bob".into());
        state.set_repo_binding(switched).await.unwrap();
        assert!(state.get_http_cache("k1").await.unwrap().is_none());

        // Managed worktrees CRUD.
        let wt = GitHubManagedWorktreeRecord {
            repo_key: "repo-1".into(),
            external_key: "issue#42".into(),
            worktree_path: "/tmp/wt-42".into(),
            branch: Some("gh/42-fix".into()),
            purpose: "develop".into(),
            head_sha: Some("abcdef123456".into()),
            updated_at: String::new(),
        };
        state.record_managed_worktree(wt).await.unwrap();
        assert_eq!(
            state.list_managed_worktrees("repo-1").await.unwrap().len(),
            1
        );
        assert_eq!(
            state
                .delete_managed_worktree_record("repo-1", "/tmp/wt-42")
                .await
                .unwrap(),
            1
        );
        assert!(
            state
                .list_managed_worktrees("repo-1")
                .await
                .unwrap()
                .is_empty()
        );

        // Account removal clears cache and unbinds bindings.
        state
            .put_http_cache("k2", &acct1.id, None, "[]", "2026-12-06T00:02:00Z", None)
            .await
            .unwrap();
        state.remove_account(&acct1.id).await.unwrap();
        assert!(state.get_account(&acct1.id).await.unwrap().is_none());
        assert!(state.get_http_cache("k2").await.unwrap().is_none());

        // Factory reset removes sqlite file cleanly.
        state.purge_all_for_reset().await.unwrap();
        assert!(!state.cache_path().exists());
    }

    #[test]
    fn redirect_policy_allows_same_host_and_github_pair_only() {
        let api = reqwest::Url::parse("https://api.github.com/repos/org/app").unwrap();
        let same = reqwest::Url::parse("https://api.github.com/repositories/123").unwrap();
        let web = reqwest::Url::parse("https://github.com/login/device").unwrap();
        let evil = reqwest::Url::parse("https://evil.example/steal").unwrap();
        let downgrade = reqwest::Url::parse("http://api.github.com/repositories/123").unwrap();
        let userinfo = reqwest::Url::parse("https://user@api.github.com/repositories/123").unwrap();
        let ghe = reqwest::Url::parse("https://git.corp.internal:8443/api/v3/user").unwrap();
        let ghe_same = reqwest::Url::parse("https://git.corp.internal:8443/api/v3/orgs").unwrap();
        let ghe_port = reqwest::Url::parse("https://git.corp.internal:9443/api/v3/orgs").unwrap();

        assert!(is_allowed_redirect_target(&api, &same));
        assert!(is_allowed_redirect_target(&api, &web));
        assert!(is_allowed_redirect_target(&web, &api));
        assert!(is_allowed_redirect_target(&ghe, &ghe_same));
        assert!(!is_allowed_redirect_target(&api, &evil));
        assert!(!is_allowed_redirect_target(&api, &downgrade));
        assert!(!is_allowed_redirect_target(&api, &userinfo));
        assert!(!is_allowed_redirect_target(&ghe, &ghe_port));
        assert!(!is_allowed_redirect_target(&ghe, &api));
    }

    #[tokio::test]
    async fn migrates_legacy_http_cache_table_without_next_page_column() {
        let dir = tempfile::tempdir().unwrap();
        let cache_path = dir.path().join(GITHUB_CACHE_FILENAME);
        let legacy_schema = r"
            CREATE TABLE github_http_cache (
                cache_key TEXT PRIMARY KEY NOT NULL,
                account_id TEXT NOT NULL,
                etag TEXT,
                body_json TEXT NOT NULL,
                fetched_at TEXT NOT NULL
            );
        ";
        let pool = local_sqlite_cache::open_pool(&cache_path, legacy_schema)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO github_http_cache (cache_key, account_id, etag, body_json, fetched_at)
             VALUES ('legacy-key', 'acct-1', 'W/\"1\"', '[]', '2026-12-06T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;

        let state = GitHubState::new(dir.path());
        let existing = state.get_http_cache("legacy-key").await.unwrap().unwrap();
        assert_eq!(existing.next_page, None);
        state
            .put_http_cache(
                "legacy-key",
                "acct-1",
                Some("W/\"2\""),
                "[1]",
                "2026-12-06T00:05:00Z",
                Some(3),
            )
            .await
            .unwrap();
        let updated = state.get_http_cache("legacy-key").await.unwrap().unwrap();
        assert_eq!(updated.next_page, Some(3));
        state
            .touch_http_cache("legacy-key", None, "2026-12-06T00:06:00Z", None)
            .await
            .unwrap();
        let touched = state.get_http_cache("legacy-key").await.unwrap().unwrap();
        assert_eq!(touched.next_page, Some(3));
    }

    #[tokio::test]
    async fn purge_all_for_reset_preserves_cache_when_keychain_delete_fails() {
        let dir = tempfile::tempdir().unwrap();
        let state = GitHubState::new(dir.path());
        let acct = GitHubAccountSummary {
            id: "pat:github.com:alice".into(),
            host: "github.com".into(),
            login: "alice".into(),
            source: GitHubAccountSource::Pat,
            scopes: vec!["repo".into()],
            avatar_url: None,
            updated_at: "2026-12-06T00:00:00Z".into(),
        };
        state.upsert_account(&acct).await.unwrap();

        let err = state
            .purge_all_for_reset_with(|_id| async { Err("keychain locked".to_owned()) })
            .await
            .unwrap_err();
        assert!(err.contains("1 GitHub credential"));
        assert!(state.cache_path().exists());
        assert_eq!(state.list_accounts().await.unwrap().len(), 1);

        let deleted_count = state
            .purge_all_for_reset_with(|_id| async { Ok(()) })
            .await
            .unwrap();
        assert_eq!(deleted_count, 1);
        assert!(!state.cache_path().exists());
    }

    #[tokio::test]
    async fn try_open_existing_recovers_from_corrupt_sqlite_cache() {
        let dir = tempfile::tempdir().unwrap();
        let state = GitHubState::new(dir.path());
        std::fs::write(state.cache_path(), b"this is not a valid sqlite database").unwrap();
        assert!(state.cache_path().exists());

        // Read commands, clear cache, and factory reset must self-heal instead of wedging
        assert!(state.list_accounts().await.unwrap().is_empty());
        assert!(!state.cache_path().exists());

        std::fs::write(state.cache_path(), b"corrupt again").unwrap();
        let purged = state
            .purge_all_for_reset_with(|_id| async { Ok(()) })
            .await
            .unwrap();
        assert_eq!(purged, 0);
        assert!(!state.cache_path().exists());
    }

    #[tokio::test]
    async fn token_cache_ttl_invalidation_and_auth_cooldown_lifecycle() {
        let dir = tempfile::tempdir().unwrap();
        let state = GitHubState::new(dir.path());
        let pat = Zeroizing::new("ghp_secret_pat".to_owned());
        let gh_token = Zeroizing::new("gho_secret_cli".to_owned());

        // Put & hit.
        state
            .put_cached_token("pat:github.com:alice", GitHubAccountSource::Pat, &pat)
            .await;
        assert_eq!(
            state
                .get_cached_token("pat:github.com:alice")
                .await
                .as_deref()
                .map(String::as_str),
            Some("ghp_secret_pat")
        );

        // Auth failure evicts token and activates cooldown.
        state.record_auth_failure("pat:github.com:alice").await;
        assert!(
            state
                .get_cached_token("pat:github.com:alice")
                .await
                .is_none()
        );
        assert!(state.is_in_auth_cooldown("pat:github.com:alice").await);

        // Putting a fresh token clears auth failure cooldown.
        state
            .put_cached_token("pat:github.com:alice", GitHubAccountSource::Pat, &pat)
            .await;
        assert!(!state.is_in_auth_cooldown("pat:github.com:alice").await);

        // Explicit invalidation and cooldown clearing.
        state.invalidate_cached_token("pat:github.com:alice").await;
        assert!(
            state
                .get_cached_token("pat:github.com:alice")
                .await
                .is_none()
        );
        state.record_auth_failure("pat:github.com:alice").await;
        state.clear_auth_cooldown("pat:github.com:alice").await;
        assert!(!state.is_in_auth_cooldown("pat:github.com:alice").await);

        // Expired token is evicted on read (GhCli = 300s, Pat = 600s).
        state
            .put_cached_token(
                "ghCli:github.com:bob",
                GitHubAccountSource::GhCli,
                &gh_token,
            )
            .await;
        {
            let mut cache = state.token_cache.lock().await;
            let entry = cache.get_mut("ghCli:github.com:bob").unwrap();
            entry.cached_at = Instant::now()
                .checked_sub(TOKEN_TTL_GH_CLI + Duration::from_secs(1))
                .unwrap();
        }
        assert!(
            state
                .get_cached_token("ghCli:github.com:bob")
                .await
                .is_none()
        );
        assert!(
            !state
                .token_cache
                .lock()
                .await
                .contains_key("ghCli:github.com:bob")
        );

        // Expired cooldown self-clears on check.
        {
            let mut cooldowns = state.auth_failure_cooldown.lock().await;
            cooldowns.insert(
                "ghCli:github.com:bob".to_owned(),
                Instant::now()
                    .checked_sub(AUTH_FAILURE_COOLDOWN + Duration::from_secs(1))
                    .unwrap(),
            );
        }
        assert!(!state.is_in_auth_cooldown("ghCli:github.com:bob").await);
        assert!(
            !state
                .auth_failure_cooldown
                .lock()
                .await
                .contains_key("ghCli:github.com:bob")
        );
    }

    #[tokio::test]
    async fn clear_http_cache_for_repo_deletes_only_matching_repo_and_search_entries() {
        let dir = tempfile::tempdir().unwrap();
        let state = GitHubState::new(dir.path());
        let acct_a = "pat:github.com:alice";
        let acct_b = "pat:github.com:bob";
        let acct_ghe = "pat:git.corp.internal:8443:alice";

        let target_a = [
            format!(
                "{acct_a}|https://api.github.com/repos/ClayCosmos/NodalStudio/issues?state=open&page=1"
            ),
            format!("{acct_a}|https://api.github.com/repos/claycosmos/nodalstudio/pulls/42"),
            format!(
                "{acct_a}|https://api.github.com/repos/ClayCosmos/NodalStudio/commits/deadbeef/check-runs?per_page=100"
            ),
            format!(
                "{acct_a}|https://api.github.com/search/issues?q=repo%3AClayCosmos%2FNodalStudio+is%3Aopen+bug&sort=updated"
            ),
        ];
        let keep_a_and_b = [
            (
                format!(
                    "{acct_a}|https://api.github.com/repos/ClayCosmos/NodalStudio-Extra/issues?state=open"
                ),
                acct_a,
            ),
            (
                format!(
                    "{acct_a}|https://api.github.com/search/issues?q=repo%3AClayCosmos%2FNodalStudio-Extra+is%3Aopen"
                ),
                acct_a,
            ),
            (
                format!(
                    "{acct_b}|https://api.github.com/repos/ClayCosmos/NodalStudio/issues?state=open"
                ),
                acct_b,
            ),
        ];
        let ghe_target = [
            format!(
                "{acct_ghe}|https://git.corp.internal:8443/api/v3/repos/Org/App/pulls?state=open"
            ),
            format!(
                "{acct_ghe}|https://git.corp.internal:8443/api/v3/search/issues?q=repo%3Aorg%2Fapp+is%3Aopen"
            ),
        ];
        let ghe_keep = format!(
            "{acct_ghe}|https://git.corp.internal:8443/api/v3/repos/Org/Other/pulls?state=open"
        );

        for key in &target_a {
            state
                .put_http_cache(key, acct_a, None, "[]", "2026-12-06T00:00:00Z", None)
                .await
                .unwrap();
        }
        for (key, acct) in &keep_a_and_b {
            state
                .put_http_cache(key, acct, None, "[]", "2026-12-06T00:00:00Z", None)
                .await
                .unwrap();
        }
        for key in ghe_target.iter().chain(std::iter::once(&ghe_keep)) {
            state
                .put_http_cache(key, acct_ghe, None, "[]", "2026-12-06T00:00:00Z", None)
                .await
                .unwrap();
        }

        let removed = state
            .clear_http_cache_for_repo(acct_a, "GitHub.com", "claycosmos", "nodalstudio")
            .await
            .unwrap();
        assert_eq!(removed, 4);
        for key in &target_a {
            assert!(state.get_http_cache(key).await.unwrap().is_none());
        }
        for (key, _) in &keep_a_and_b {
            assert!(state.get_http_cache(key).await.unwrap().is_some());
        }

        let removed_ghe = state
            .clear_http_cache_for_repo(acct_ghe, "git.corp.internal:8443", "org", "app")
            .await
            .unwrap();
        assert_eq!(removed_ghe, 2);
        for key in &ghe_target {
            assert!(state.get_http_cache(key).await.unwrap().is_none());
        }
        assert!(state.get_http_cache(&ghe_keep).await.unwrap().is_some());
    }
}
