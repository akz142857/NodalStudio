//! L1 device-local `SQLite` cache and shared runtime state for GitHub accounts, repo bindings, `ETag` HTTP cache, and managed worktree records.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use chrono::Utc;
use sqlx::{Row, SqlitePool};
use tokio::sync::Mutex;

use crate::local_sqlite_cache;

use super::{
    credentials,
    types::{
        ERR_VALIDATION, GitHubAccountSource, GitHubAccountSummary, GitHubManagedWorktreeRecord,
        GitHubRepoBinding, github_err, normalize_host, validate_repo_segment,
    },
};

pub const GITHUB_CACHE_FILENAME: &str = "github-cache.sqlite3";

const GITHUB_CACHE_SCHEMA: &str = r"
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
    fetched_at TEXT NOT NULL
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
}

/// Shared Tauri-managed state for the GitHub subsystem (L1 `SQLite` cache + single HTTPS client).
pub struct GitHubState {
    cache_path: PathBuf,
    pool: Mutex<Option<SqlitePool>>,
    client: reqwest::Client,
}

fn build_production_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(30))
        .user_agent(concat!("NodalStudio/", env!("CARGO_PKG_VERSION")))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

impl GitHubState {
    /// Creates a new `GitHubState` backed by `{cache_dir}/github-cache.sqlite3`.
    pub fn new(cache_dir: &Path) -> Self {
        Self {
            cache_path: cache_dir.join(GITHUB_CACHE_FILENAME),
            pool: Mutex::new(None),
            client: build_production_http_client(),
        }
    }

    #[cfg(test)]
    pub(crate) fn new_with_client(cache_dir: &Path, client: reqwest::Client) -> Self {
        Self {
            cache_path: cache_dir.join(GITHUB_CACHE_FILENAME),
            pool: Mutex::new(None),
            client,
        }
    }

    /// Returns the path to the L1 GitHub `SQLite` cache file.
    #[allow(dead_code)]
    pub fn cache_path(&self) -> &Path {
        &self.cache_path
    }

    /// Returns the shared HTTPS `reqwest::Client`.
    pub fn http_client(&self) -> &reqwest::Client {
        &self.client
    }

    /// Lazily opens (or rebuilds on corruption) the L1 `SQLite` connection pool.
    ///
    /// # Errors
    /// Returns an error message if the cache database cannot be opened or initialized.
    pub async fn pool(&self) -> Result<SqlitePool, String> {
        let mut guard = self.pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(pool.clone());
        }
        let pool = local_sqlite_cache::open_or_rebuild_pool(&self.cache_path, GITHUB_CACHE_SCHEMA)
            .await
            .map_err(|_| "Unable to open the local GitHub cache database.".to_owned())?;
        *guard = Some(pool.clone());
        Ok(pool)
    }

    async fn try_open_existing(&self) -> Result<Option<SqlitePool>, String> {
        let mut guard = self.pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(Some(pool.clone()));
        }
        let Some(pool) =
            local_sqlite_cache::open_existing_pool(&self.cache_path, GITHUB_CACHE_SCHEMA)
                .await
                .map_err(|_| "Unable to open the local GitHub cache database.".to_owned())?
        else {
            return Ok(None);
        };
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
            "SELECT etag, body_json, fetched_at
             FROM github_http_cache
             WHERE cache_key = ?",
        )
        .bind(cache_key)
        .fetch_optional(&pool)
        .await
        .map_err(|_| "Unable to read the GitHub HTTP cache.".to_owned())?;

        Ok(row.and_then(|r| {
            Some(HttpCacheEntry {
                etag: r.try_get("etag").ok()?,
                body_json: r.try_get("body_json").ok()?,
                fetched_at: r.try_get("fetched_at").ok()?,
            })
        }))
    }

    /// Inserts or updates a cached HTTP response with optional `ETag`.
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
    ) -> Result<(), String> {
        let pool = self.pool().await?;
        sqlx::query(
            "INSERT INTO github_http_cache (cache_key, account_id, etag, body_json, fetched_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(cache_key) DO UPDATE SET
                 account_id = excluded.account_id,
                 etag = excluded.etag,
                 body_json = excluded.body_json,
                 fetched_at = excluded.fetched_at",
        )
        .bind(cache_key)
        .bind(account_id)
        .bind(etag)
        .bind(body_json)
        .bind(fetched_at)
        .execute(&pool)
        .await
        .map_err(|_| "Unable to save the GitHub HTTP cache entry.".to_owned())?;
        Ok(())
    }

    /// Refreshes the timestamp (and optionally `ETag`) of an existing cached entry after HTTP 304.
    ///
    /// # Errors
    /// Returns an error if the database update fails.
    pub async fn touch_http_cache(
        &self,
        cache_key: &str,
        etag: Option<&str>,
        fetched_at: &str,
    ) -> Result<(), String> {
        let Some(pool) = self.try_open_existing().await? else {
            return Ok(());
        };
        if let Some(new_etag) = etag {
            sqlx::query(
                "UPDATE github_http_cache SET etag = ?, fetched_at = ? WHERE cache_key = ?",
            )
            .bind(new_etag)
            .bind(fetched_at)
            .bind(cache_key)
            .execute(&pool)
            .await
            .map_err(|_| "Unable to refresh the GitHub HTTP cache entry.".to_owned())?;
        } else {
            sqlx::query("UPDATE github_http_cache SET fetched_at = ? WHERE cache_key = ?")
                .bind(fetched_at)
                .bind(cache_key)
                .execute(&pool)
                .await
                .map_err(|_| "Unable to refresh the GitHub HTTP cache entry.".to_owned())?;
        }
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

    /// Clears all regenerable GitHub HTTP cache rows (preserving accounts, bindings, and worktree metadata).
    ///
    /// # Errors
    /// Returns an error if the database delete fails.
    pub async fn clear_all_http_cache(&self) -> Result<u64, String> {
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
    /// Intended for `commands/storage.rs:factory_reset`.
    ///
    /// # Errors
    /// Returns an error if removing `SQLite` cache files fails.
    pub async fn purge_all_for_reset(&self) -> Result<u64, String> {
        let accounts = self.list_accounts().await.unwrap_or_default();
        let account_count = u64::try_from(accounts.len()).unwrap_or(0);
        for account in &accounts {
            if account.source != GitHubAccountSource::GhCli {
                let _ = credentials::delete_token(&account.id).await;
            }
        }
        let mut guard = self.pool.lock().await;
        if let Some(pool) = guard.take() {
            pool.close().await;
        }
        local_sqlite_cache::remove_files(&self.cache_path)
            .await
            .map_err(|_| "Unable to remove the local GitHub cache files.".to_owned())?;
        Ok(account_count)
    }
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
            )
            .await
            .unwrap();
        let cached = state.get_http_cache("k1").await.unwrap().unwrap();
        assert_eq!(cached.etag.as_deref(), Some("W/\"abc\""));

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
            .put_http_cache("k2", &acct1.id, None, "[]", "2026-12-06T00:02:00Z")
            .await
            .unwrap();
        state.remove_account(&acct1.id).await.unwrap();
        assert!(state.get_account(&acct1.id).await.unwrap().is_none());
        assert!(state.get_http_cache("k2").await.unwrap().is_none());

        // Factory reset removes sqlite file cleanly.
        state.purge_all_for_reset().await.unwrap();
        assert!(!state.cache_path().exists());
    }
}
