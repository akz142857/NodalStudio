//! Durable handoff from a committed workspace reset to the disposable GitHub cache.

use sqlx::{Sqlite, Transaction};
use uuid::Uuid;

use crate::{LocalSnapshotStore, SnapshotStoreError};

pub(crate) async fn ensure_tables_in(
    tx: &mut Transaction<'_, Sqlite>,
) -> Result<(), SnapshotStoreError> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS github_credential_accounts (
            account_id TEXT PRIMARY KEY NOT NULL
        )",
    )
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS github_pending_token_deletions (
            account_id TEXT PRIMARY KEY NOT NULL
        )",
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(crate) async fn queue_reset_credentials_in(
    tx: &mut Transaction<'_, Sqlite>,
) -> Result<(), SnapshotStoreError> {
    sqlx::query(
        "INSERT OR IGNORE INTO github_pending_token_deletions (account_id)
         SELECT account_id FROM github_credential_accounts",
    )
    .execute(&mut **tx)
    .await?;
    sqlx::query("DELETE FROM github_credential_accounts")
        .execute(&mut **tx)
        .await?;
    Ok(())
}

impl LocalSnapshotStore {
    /// Backfill account IDs from installations that predate the registry. A
    /// restored cache must never establish ownership after a factory reset.
    ///
    /// # Errors
    /// Returns an error if the account registry cannot be updated.
    pub async fn register_legacy_github_accounts(
        &self,
        accounts: &[String],
    ) -> Result<(), SnapshotStoreError> {
        if accounts.is_empty() {
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        for id in accounts {
            sqlx::query(
                "INSERT OR IGNORE INTO github_credential_accounts (account_id)
                 SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM local_reset_state WHERE id = 1)
                 AND NOT EXISTS (SELECT 1 FROM github_pending_token_deletions WHERE account_id = ?1)",
            )
            .bind(id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Track a first sign-in before the OS call, which may outlive its timeout.
    /// Returns false when replacing a live token, which must not be retired.
    ///
    /// # Errors
    /// Returns an error if the recovery record cannot be persisted.
    pub async fn stage_github_credential_write(
        &self,
        account: &str,
    ) -> Result<bool, SnapshotStoreError> {
        let result = sqlx::query(
            "INSERT OR REPLACE INTO github_pending_token_deletions (account_id)
             SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM github_credential_accounts WHERE account_id = ?1)",
        )
        .bind(account)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    /// A successful sign-in replaces any previous retry for the same keychain slot.
    ///
    /// # Errors
    /// Returns an error if ownership and the retry cannot be changed atomically.
    pub async fn confirm_github_credential_write(
        &self,
        account: &str,
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("INSERT OR IGNORE INTO github_credential_accounts (account_id) VALUES (?)")
            .bind(account)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM github_pending_token_deletions WHERE account_id = ?")
            .bind(account)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Forget an explicitly disconnected account after its keychain entry is gone.
    ///
    /// # Errors
    /// Returns an error if the account registry cannot be updated.
    pub async fn forget_github_credential(&self, account: &str) -> Result<(), SnapshotStoreError> {
        sqlx::query("DELETE FROM github_credential_accounts WHERE account_id = ?")
            .bind(account)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Acknowledging cache retirement leaves individual credential retries intact.
    ///
    /// # Errors
    /// Returns an error if the reset state is unreadable or malformed.
    pub async fn pending_github_reset(&self) -> Result<Option<Uuid>, SnapshotStoreError> {
        let generation: Option<String> = sqlx::query_scalar(
            "SELECT generation FROM local_reset_state WHERE id = 1 AND github_pending = 1",
        )
        .fetch_optional(&self.pool)
        .await?;
        Ok(generation.as_deref().map(Uuid::parse_str).transpose()?)
    }

    /// Persist only account IDs before removing the cache that owns those IDs.
    ///
    /// # Errors
    /// Returns an error on a stale generation or if the queue cannot be committed.
    pub async fn queue_github_token_deletions(
        &self,
        generation: Uuid,
        accounts: &[String],
    ) -> Result<(), SnapshotStoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let pending: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM local_reset_state
                           WHERE id = 1 AND generation = ? AND github_pending = 1)",
        )
        .bind(generation.to_string())
        .fetch_one(&mut *tx)
        .await?;
        if !pending {
            return Err(SnapshotStoreError::StaleWorkspace);
        }
        for account in accounts {
            sqlx::query("INSERT OR IGNORE INTO github_pending_token_deletions VALUES (?)")
                .bind(account)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Mark only the given generation's GitHub cache as retired.
    ///
    /// # Errors
    /// Returns an error if the generation changed or the update failed.
    pub async fn acknowledge_github_reset(
        &self,
        generation: Uuid,
    ) -> Result<(), SnapshotStoreError> {
        let result = sqlx::query(
            "UPDATE local_reset_state SET github_pending = 0
             WHERE id = 1 AND generation = ? AND github_pending = 1",
        )
        .bind(generation.to_string())
        .execute(&self.pool)
        .await?;
        if result.rows_affected() != 1 {
            return Err(SnapshotStoreError::StaleWorkspace);
        }
        Ok(())
    }

    /// List retired GitHub accounts still awaiting keychain cleanup.
    ///
    /// # Errors
    /// Returns an error if the queue cannot be read.
    pub async fn pending_github_token_deletions(&self) -> Result<Vec<String>, SnapshotStoreError> {
        Ok(sqlx::query_scalar(
            "SELECT account_id FROM github_pending_token_deletions ORDER BY account_id",
        )
        .fetch_all(&self.pool)
        .await?)
    }

    /// Retire a retry after a successful keychain deletion.
    ///
    /// # Errors
    /// Returns an error if the queue cannot be updated.
    pub async fn acknowledge_github_token_deletion(
        &self,
        account: &str,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query("DELETE FROM github_pending_token_deletions WHERE account_id = ?")
            .bind(account)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn github_ownership_moves_only_on_successful_writes_and_committed_resets() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let id = "pat:github.com:one";
        let disconnected = "oauth:github.com:two";
        assert!(store.stage_github_credential_write(id).await.unwrap());
        assert!(store.stage_github_credential_write(id).await.unwrap());
        assert_eq!(store.pending_github_token_deletions().await.unwrap(), [id]);
        store.confirm_github_credential_write(id).await.unwrap();
        assert!(!store.stage_github_credential_write(id).await.unwrap());
        store
            .register_legacy_github_accounts(&[disconnected.into()])
            .await
            .unwrap();
        store.forget_github_credential(disconnected).await.unwrap();

        sqlx::query(
            "CREATE TRIGGER fail_queue BEFORE INSERT ON github_pending_token_deletions
             BEGIN SELECT RAISE(ABORT, 'fixture disk full'); END",
        )
        .execute(&store.pool)
        .await
        .unwrap();
        assert!(store.factory_reset().await.is_err());
        assert!(store.pending_github_reset().await.unwrap().is_none());
        assert!(
            store
                .pending_github_token_deletions()
                .await
                .unwrap()
                .is_empty()
        );
        sqlx::query("DROP TRIGGER fail_queue")
            .execute(&store.pool)
            .await
            .unwrap();
        store.factory_reset().await.unwrap();
        assert_eq!(store.pending_github_token_deletions().await.unwrap(), [id]);
        store
            .register_legacy_github_accounts(&[id.into(), disconnected.into()])
            .await
            .unwrap();
        assert!(store.stage_github_credential_write(id).await.unwrap());
        store.confirm_github_credential_write(id).await.unwrap();
        assert!(
            store
                .pending_github_token_deletions()
                .await
                .unwrap()
                .is_empty()
        );
        store.factory_reset().await.unwrap();
        assert_eq!(store.pending_github_token_deletions().await.unwrap(), [id]);
    }

    #[tokio::test]
    async fn github_retries_survive_another_reset_without_acknowledging_the_new_generation() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        assert!(store.pending_github_reset().await.unwrap().is_none());
        store.factory_reset().await.unwrap();
        let first = store.pending_github_reset().await.unwrap().unwrap();
        let ids = vec!["pat:github.com:one".into(), "oauth:github.com:two".into()];
        store
            .queue_github_token_deletions(first, &ids)
            .await
            .unwrap();
        store.factory_reset().await.unwrap();
        let second = store.pending_github_reset().await.unwrap().unwrap();
        assert_ne!(first, second);
        assert!(matches!(
            store.acknowledge_github_reset(first).await,
            Err(SnapshotStoreError::StaleWorkspace)
        ));
        assert!(matches!(
            store
                .queue_github_token_deletions(first, &["stale".into()])
                .await,
            Err(SnapshotStoreError::StaleWorkspace)
        ));
        store
            .queue_github_token_deletions(second, &ids)
            .await
            .unwrap();
        store.acknowledge_github_reset(second).await.unwrap();
        assert!(store.pending_github_reset().await.unwrap().is_none());
        store
            .acknowledge_github_token_deletion(&ids[0])
            .await
            .unwrap();
        assert_eq!(
            store.pending_github_token_deletions().await.unwrap(),
            &ids[1..]
        );
    }
}
