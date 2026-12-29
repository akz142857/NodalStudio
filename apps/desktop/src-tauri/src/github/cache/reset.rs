//! Retire the GitHub cache only for a committed workspace reset. Credential
//! retries outlive the cache and must not repeat its removal on later startups.

use snapshot_store::LocalSnapshotStore;
use tokio::sync::{RwLockReadGuard, RwLockWriteGuard};

use super::{GitHubAccountSource, GitHubState, credentials};

const RESET_PENDING: &str =
    "The previous GitHub cache could not be cleared. Check local storage and restart the app.";

pub(crate) struct GitHubResetGuard<'a> {
    state: &'a GitHubState,
    ready: RwLockWriteGuard<'a, bool>,
}

impl GitHubState {
    pub(crate) async fn begin_operation(&self) -> Result<RwLockReadGuard<'_, bool>, String> {
        let ready = self.ready.read().await;
        if !*ready {
            return Err(RESET_PENDING.into());
        }
        Ok(ready)
    }

    /// No cache or credential changes occur until the main reset commits.
    pub(crate) async fn lock_for_factory_reset(&self) -> GitHubResetGuard<'_> {
        GitHubResetGuard {
            state: self,
            ready: self.ready.write().await,
        }
    }

    /// Runs before accepting sign-ins. Never waits for the system keychain.
    pub(crate) async fn prepare_pending_reset(
        &self,
        store: &LocalSnapshotStore,
    ) -> Result<(), String> {
        self.lock_for_factory_reset().await.prepare(store).await?;
        Ok(())
    }

    pub(crate) async fn retry_pending_credentials(
        &self,
        store: &LocalSnapshotStore,
    ) -> Result<(), String> {
        self.lock_for_factory_reset().await.finish(store).await?;
        Ok(())
    }

    async fn cached_account_ids(&self, retiring: bool) -> Result<(u64, Vec<String>), String> {
        // During retirement preserve the only copy of legacy account IDs
        // until the main database has durably accepted the cleanup work.
        self.cache_path.try_exists().map_err(|_| RESET_PENDING)?;
        let Some(pool) = self.open_existing(!retiring).await? else {
            return Ok((0, Vec::new()));
        };
        let accounts: Vec<(String, String)> =
            sqlx::query_as("SELECT id, source FROM github_accounts")
                .fetch_all(&pool)
                .await
                .map_err(|_| RESET_PENDING.to_owned())?;
        let count = u64::try_from(accounts.len()).unwrap_or_default();
        let ids = accounts
            .into_iter()
            .filter_map(|(id, source)| {
                matches!(
                    GitHubAccountSource::parse(&source),
                    Some(GitHubAccountSource::Pat | GitHubAccountSource::Oauth)
                )
                .then_some(id)
            })
            .collect();
        Ok((count, ids))
    }

    async fn prepare_current_workspace(&self, store: &LocalSnapshotStore) -> Result<(), String> {
        let generation = store
            .workspace_reset_generation()
            .await
            .map_err(crate::safe_store_error)?;
        let legacy = generation.is_none();
        *self.workspace_generation.lock().await = generation;
        let (_, accounts) = self.cached_account_ids(false).await?;
        if accounts.is_empty() {
            return Ok(());
        }
        if legacy {
            store
                .register_legacy_github_accounts(&accounts)
                .await
                .map_err(crate::safe_store_error)?;
        }
        // A crash between the cache write and confirmation does not authorize
        // the login. Only a successful main-store transaction can do that.
        for id in store
            .pending_github_token_deletions()
            .await
            .map_err(crate::safe_store_error)?
        {
            if accounts.contains(&id) {
                self.remove_account(&id).await?;
            }
        }
        Ok(())
    }
}

impl GitHubResetGuard<'_> {
    async fn prepare(&mut self, store: &LocalSnapshotStore) -> Result<u64, String> {
        // Fail closed until the old cache has been retired and acknowledged:
        // a sign-in during this gap could be mistaken for a pre-reset account.
        *self.ready = false;
        let Some(generation) = store
            .pending_github_reset()
            .await
            .map_err(crate::safe_store_error)?
        else {
            self.state.prepare_current_workspace(store).await?;
            *self.ready = true;
            return Ok(0);
        };
        self.state.oauth.reset();
        self.state.token_cache.lock().await.clear();
        self.state.auth_failure_cooldown.lock().await.clear();
        let (count, retired) = self.state.cached_account_ids(true).await?;
        store
            .queue_github_token_deletions(generation, &retired)
            .await
            .map_err(crate::safe_store_error)?;
        self.state.remove_cache().await?;
        store
            .acknowledge_github_reset(generation)
            .await
            .map_err(crate::safe_store_error)?;
        *self.state.workspace_generation.lock().await = Some(generation.to_string());
        *self.ready = true;
        Ok(count)
    }

    pub(crate) async fn finish(self, store: &LocalSnapshotStore) -> Result<u64, String> {
        self.finish_with(
            store,
            |id| async move { credentials::delete_token(&id).await },
        )
        .await
    }

    async fn finish_with<F, Fut>(
        mut self,
        store: &LocalSnapshotStore,
        mut delete: F,
    ) -> Result<u64, String>
    where
        F: FnMut(String) -> Fut,
        Fut: Future<Output = Result<(), String>>,
    {
        let count = self.prepare(store).await?;
        let pending = store
            .pending_github_token_deletions()
            .await
            .map_err(crate::safe_store_error)?;
        if pending.is_empty() {
            return Ok(count);
        }
        let mut failed = false;
        for account in pending {
            // Successful reauthentication atomically removes its pending ID.
            // A restored cache row by itself cannot cancel deletion.
            if delete(account.clone()).await.is_err() {
                failed = true;
                continue;
            }
            failed |= store
                .acknowledge_github_token_deletion(&account)
                .await
                .is_err();
        }
        if failed {
            return Err("Some retired GitHub credentials require another cleanup attempt.".into());
        }
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::commands::persist_login;
    use crate::github::types::{GitHubAccountSummary, make_account_id};
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
    use zeroize::Zeroizing;

    fn account(source: GitHubAccountSource, login: &str) -> GitHubAccountSummary {
        GitHubAccountSummary {
            id: make_account_id("github.com", login, source),
            host: "github.com".into(),
            login: login.into(),
            source,
            scopes: vec![],
            avatar_url: None,
            updated_at: "2026-12-29T00:00:00Z".into(),
        }
    }

    async fn fixture_store(dir: &tempfile::TempDir) -> (LocalSnapshotStore, sqlx::SqlitePool) {
        let path = dir.path().join("main.sqlite");
        let store = LocalSnapshotStore::open_path(&path).await.unwrap();
        let control = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(SqliteConnectOptions::new().filename(path))
            .await
            .unwrap();
        (store, control)
    }

    #[tokio::test]
    async fn legacy_ids_survive_cache_eviction_and_a_restored_cache_cannot_cancel_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let (store, _control) = fixture_store(&dir).await;
        let old = GitHubState::new(dir.path());
        let pat = account(GitHubAccountSource::Pat, "alice");
        let oauth = account(GitHubAccountSource::Oauth, "bob");
        let cli = account(GitHubAccountSource::GhCli, "eve");
        for active in [&pat, &oauth, &cli] {
            old.upsert_account(active).await.unwrap();
        }
        old.prepare_pending_reset(&store).await.unwrap();
        old.pool.lock().await.take().unwrap().close().await;
        let backup = dir.path().join("old-cache.sqlite");
        std::fs::rename(old.cache_path(), &backup).unwrap();
        let state = GitHubState::new(dir.path());
        state.prepare_pending_reset(&store).await.unwrap();
        let guard = state.lock_for_factory_reset().await;
        store.factory_reset().await.unwrap();
        let expected = [oauth.id, pat.id];
        assert_eq!(
            store.pending_github_token_deletions().await.unwrap(),
            expected
        );
        assert!(
            guard
                .finish_with(&store, |_| async { Err("locked".into()) })
                .await
                .is_err()
        );
        std::fs::rename(backup, old.cache_path()).unwrap();
        let restarted = GitHubState::new(dir.path());
        restarted.prepare_pending_reset(&store).await.unwrap();
        assert!(restarted.list_accounts().await.unwrap().is_empty());
        let mut retired = vec![];
        restarted
            .lock_for_factory_reset()
            .await
            .finish_with(&store, |id| {
                retired.push(id);
                std::future::ready(Ok(()))
            })
            .await
            .unwrap();
        assert_eq!(retired, expected);
    }

    #[tokio::test]
    async fn timed_out_first_sign_in_and_interrupted_confirmation_remain_retriable() {
        let dir = tempfile::tempdir().unwrap();
        let state = GitHubState::new(dir.path());
        let (store, control) = fixture_store(&dir).await;
        let pat = account(GitHubAccountSource::Pat, "alice");
        let secret = Zeroizing::new("fixture".into());
        let attempt = persist_login(&state, &store, &pat, &secret, async {
            assert_eq!(
                store.pending_github_token_deletions().await.unwrap(),
                std::slice::from_ref(&pat.id)
            );
            Err("Keychain write timed out.".into())
        });
        assert!(attempt.await.is_err());
        assert!(state.list_accounts().await.unwrap().is_empty());
        sqlx::query(
            "CREATE TRIGGER fail_registration BEFORE INSERT ON github_credential_accounts
             BEGIN SELECT RAISE(ABORT, 'fixture disk full'); END",
        )
        .execute(&control)
        .await
        .unwrap();
        assert!(
            persist_login(&state, &store, &pat, &secret, async { Ok(()) })
                .await
                .is_err()
        );
        assert!(state.list_accounts().await.unwrap().is_empty());
        assert_eq!(
            store.pending_github_token_deletions().await.unwrap(),
            std::slice::from_ref(&pat.id)
        );
        sqlx::query("DROP TRIGGER fail_registration")
            .execute(&control)
            .await
            .unwrap();
        // Simulate the process exiting immediately after upsert, before registration.
        state.upsert_account(&pat).await.unwrap();
        state.prepare_pending_reset(&store).await.unwrap();
        assert!(state.list_accounts().await.unwrap().is_empty());
        let mut retired = vec![];
        state
            .lock_for_factory_reset()
            .await
            .finish_with(&store, |id| {
                retired.push(id);
                std::future::ready(Ok(()))
            })
            .await
            .unwrap();
        assert_eq!(retired, [pat.id]);
    }

    #[tokio::test]
    async fn ordinary_startup_and_rolled_back_reset_leave_github_intact() {
        let dir = tempfile::tempdir().unwrap();
        let state = GitHubState::new(dir.path());
        let (store, control) = fixture_store(&dir).await;
        let active = account(GitHubAccountSource::Pat, "alice");
        state.upsert_account(&active).await.unwrap();
        state
            .put_cached_token(&active.id, active.source, &Zeroizing::new("fixture".into()))
            .await;
        sqlx::query(
            "CREATE TRIGGER fail_reset AFTER INSERT ON local_reset_state
                     BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END",
        )
        .execute(&control)
        .await
        .unwrap();
        let guard = state.lock_for_factory_reset().await;
        assert!(store.factory_reset().await.is_err());
        drop(guard);

        state.prepare_pending_reset(&store).await.unwrap();
        state
            .lock_for_factory_reset()
            .await
            .finish_with(&store, |_| async { panic!("no committed reset") })
            .await
            .unwrap();
        assert!(state.cache_path().exists());
        assert!(state.get_cached_token(&active.id).await.is_some());
        assert_eq!(state.list_accounts().await.unwrap(), [active]);
        assert!(
            store
                .pending_github_token_deletions()
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn github_retry_preserves_recreated_accounts_and_only_retries_retired_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("main.sqlite");
        let store = LocalSnapshotStore::open_path(&path).await.unwrap();
        let state = GitHubState::new(dir.path());
        let login = account(GitHubAccountSource::Pat, "alice");
        let retry = account(GitHubAccountSource::Pat, "bob");
        let last = account(GitHubAccountSource::Pat, "carol");
        let oauth = account(GitHubAccountSource::Oauth, "eve");
        let cli = account(GitHubAccountSource::GhCli, "dave");
        for active in [&login, &retry, &last, &oauth, &cli] {
            state.upsert_account(active).await.unwrap();
        }
        state
            .put_cached_token(&login.id, login.source, &Zeroizing::new("old".into()))
            .await;
        let guard = state.lock_for_factory_reset().await;
        store.factory_reset().await.unwrap();
        let mut attempts = Vec::new();
        let result = guard
            .finish_with(&store, |id| {
                let failed = id == login.id || id == retry.id;
                attempts.push(id);
                std::future::ready(if failed { Err("locked".into()) } else { Ok(()) })
            })
            .await;
        assert!(result.is_err());
        assert_eq!(
            attempts,
            [&oauth.id, &login.id, &retry.id, &last.id].map(Clone::clone)
        );
        assert!(!state.cache_path().exists());
        assert!(state.get_cached_token(&login.id).await.is_none());
        assert!(store.pending_github_reset().await.unwrap().is_none());
        assert_eq!(
            store.pending_github_token_deletions().await.unwrap(),
            [login.id.clone(), retry.id.clone()]
        );
        store.close().await;

        let reopened = LocalSnapshotStore::open_path(&path).await.unwrap();
        let state = GitHubState::new(dir.path());
        state.prepare_pending_reset(&reopened).await.unwrap();
        // Explicitly log back in before the background retry.
        let secret = Zeroizing::new("new".into());
        persist_login(&state, &reopened, &login, &secret, async { Ok(()) })
            .await
            .unwrap();
        state.upsert_account(&cli).await.unwrap();
        attempts.clear();
        state
            .lock_for_factory_reset()
            .await
            .finish_with(&reopened, |id| {
                attempts.push(id);
                std::future::ready(Ok(()))
            })
            .await
            .unwrap();
        assert_eq!(attempts, [retry.id]);
        assert!(
            reopened
                .pending_github_token_deletions()
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            state.get_account(&login.id).await.unwrap().as_ref(),
            Some(&login)
        );
        assert_eq!(
            state.get_cached_token(&login.id).await.unwrap().as_str(),
            "new"
        );
        assert_eq!(state.list_accounts().await.unwrap().len(), 2);
        state.pool.lock().await.take().unwrap().close().await;
        let restarted = GitHubState::new(dir.path());
        restarted.prepare_pending_reset(&reopened).await.unwrap();
        assert_eq!(restarted.list_accounts().await.unwrap().len(), 2);
        restarted.remove_cache().await.unwrap();
        reopened.factory_reset().await.unwrap();
        assert_eq!(
            reopened.pending_github_token_deletions().await.unwrap(),
            [login.id]
        );
    }

    #[tokio::test]
    async fn github_prepare_failure_blocks_new_login_until_the_cache_is_safely_retired() {
        let dir = tempfile::tempdir().unwrap();
        let state = GitHubState::new(dir.path());
        let (store, control) = fixture_store(&dir).await;
        let old = account(GitHubAccountSource::Oauth, "eve");
        state.upsert_account(&old).await.unwrap();
        store.factory_reset().await.unwrap();
        sqlx::query(
            "CREATE TRIGGER fail_queue BEFORE INSERT ON github_pending_token_deletions
                     BEGIN SELECT RAISE(ABORT, 'fixture disk full'); END",
        )
        .execute(&control)
        .await
        .unwrap();
        assert!(state.prepare_pending_reset(&store).await.is_err());
        assert!(state.begin_operation().await.is_err());
        assert!(state.cache_path().exists());
        assert!(store.pending_github_reset().await.unwrap().is_some());
        sqlx::query("DROP TRIGGER fail_queue")
            .execute(&control)
            .await
            .unwrap();
        state.prepare_pending_reset(&store).await.unwrap();
        assert!(state.begin_operation().await.is_ok());
        assert!(!state.cache_path().exists());
        assert_eq!(
            store.pending_github_token_deletions().await.unwrap(),
            [old.id]
        );
    }
}
