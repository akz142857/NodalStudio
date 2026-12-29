//! Durable factory-reset work for per-source keychain accounts and folder unlock keys.
//! The queue stores neither secrets nor service names supplied by the database.

use sqlx::{Sqlite, Transaction};
use uuid::Uuid;

use crate::{LocalSnapshotStore, SnapshotStoreError};

/// Stable on-disk account identifiers. New variants must use a new value.
#[derive(Clone, Copy, Debug, PartialEq, Eq, sqlx::Type)]
#[repr(i32)]
pub enum CredentialKind {
    Database = 0,
    Ssh = 1,
    Ai = 2,
    Cloud = 3,
    CloudRefresh = 4,
    Folder = 5,
}

pub(crate) async fn ensure_tables_in(
    tx: &mut Transaction<'_, Sqlite>,
) -> Result<(), SnapshotStoreError> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS pending_credential_deletions (
            account_id TEXT NOT NULL,
            kind INTEGER NOT NULL CHECK(kind BETWEEN 0 AND 5),
            PRIMARY KEY (account_id, kind)
        )",
    )
    .execute(&mut **tx)
    .await?;
    // A portable restore can create an offline profile without replacing any
    // secrets. Never hand a previous workspace's keychain slots to that ID.
    // Folder keys have an independent, randomly assigned slot namespace.
    sqlx::query(
        "CREATE TRIGGER IF NOT EXISTS block_pending_credential_restore
         BEFORE INSERT ON data_sources
         WHEN EXISTS (
             SELECT 1 FROM pending_credential_deletions WHERE account_id = NEW.id AND kind <> 5
         )
         BEGIN
             SELECT RAISE(ABORT, 'Credential cleanup is pending for this source. Unlock the system keychain, restart Nodal Studio and retry the import.');
         END",
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(crate) async fn queue_reset_credentials_in(
    tx: &mut Transaction<'_, Sqlite>,
) -> Result<(), SnapshotStoreError> {
    for kind in [
        CredentialKind::Database,
        CredentialKind::Ssh,
        CredentialKind::Ai,
        CredentialKind::Cloud,
        CredentialKind::CloudRefresh,
    ] {
        sqlx::query(
            "INSERT OR IGNORE INTO pending_credential_deletions (account_id, kind)
             SELECT id, ? FROM data_sources",
        )
        .bind(kind)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

pub(super) async fn enqueue_folder_keys_in(
    tx: &mut Transaction<'_, Sqlite>,
    slots: &[Uuid],
) -> Result<(), SnapshotStoreError> {
    for id in slots {
        sqlx::query(
            "INSERT OR IGNORE INTO pending_credential_deletions (account_id, kind) VALUES (?, ?)",
        )
        .bind(id.to_string())
        .bind(CredentialKind::Folder)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

impl LocalSnapshotStore {
    /// Returns the unacknowledged accounts in deterministic order.
    ///
    /// # Errors
    /// Returns an error if the queue cannot be read or contains invalid identifiers.
    pub async fn pending_credential_deletions(
        &self,
    ) -> Result<Vec<(Uuid, CredentialKind)>, SnapshotStoreError> {
        let rows: Vec<(String, CredentialKind)> = sqlx::query_as(
            "SELECT account_id, kind FROM pending_credential_deletions ORDER BY account_id, kind",
        )
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|(id, kind)| Ok((Uuid::parse_str(&id)?, kind)))
            .collect()
    }

    /// Revalidate a queued item under the desktop credential lock before deleting it.
    ///
    /// # Errors
    /// Returns an error if either the profile or the queue cannot be checked.
    pub async fn credential_deletion_pending(
        &self,
        id: Uuid,
        kind: CredentialKind,
    ) -> Result<bool, SnapshotStoreError> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS (
                SELECT 1 FROM pending_credential_deletions AS pending
                WHERE account_id = ? AND kind = ?
                  AND (kind = 5 OR NOT EXISTS (SELECT 1 FROM data_sources WHERE id = pending.account_id))
            )",
        )
        .bind(id.to_string())
        .bind(kind)
        .fetch_one(&self.pool)
        .await?)
    }

    /// Acknowledge exactly one deleted or already-absent keychain entry.
    ///
    /// # Errors
    /// Returns an error if the queue cannot be updated.
    pub async fn acknowledge_credential_deletion(
        &self,
        id: Uuid,
        kind: CredentialKind,
    ) -> Result<(), SnapshotStoreError> {
        sqlx::query("DELETE FROM pending_credential_deletions WHERE account_id = ? AND kind = ?")
            .bind(id.to_string())
            .bind(kind)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn insert_source(store: &LocalSnapshotStore, id: Uuid) -> Result<(), sqlx::Error> {
        sqlx::query(
            "INSERT INTO data_sources (id, display_name, updated_at, payload_json)
             VALUES (?, 'example', '2026-12-29T00:00:00Z', '{}')",
        )
        .bind(id.to_string())
        .execute(&store.pool)
        .await?;
        Ok(())
    }

    #[tokio::test]
    async fn factory_reset_keeps_folder_slots_separate_from_restored_sources() {
        let store = LocalSnapshotStore::open("sqlite::memory:").await.unwrap();
        let id = Uuid::new_v4();
        insert_source(&store, id).await.unwrap();
        store.factory_reset_with_folders(&[id, id]).await.unwrap();
        let pending = store.pending_credential_deletions().await.unwrap();
        assert_eq!(pending.len(), 6);
        insert_source(&store, Uuid::new_v4()).await.unwrap();
        for (_, kind) in pending {
            if kind != CredentialKind::Folder {
                assert!(insert_source(&store, id).await.is_err());
                store
                    .acknowledge_credential_deletion(id, kind)
                    .await
                    .unwrap();
            }
        }
        insert_source(&store, id).await.unwrap();
        assert_eq!(
            store.pending_credential_deletions().await.unwrap(),
            [(id, CredentialKind::Folder)]
        );
        assert!(
            store
                .credential_deletion_pending(id, CredentialKind::Folder)
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn factory_reset_queue_migrates_rolls_back_and_survives_restarts() {
        let root = std::env::temp_dir().join(format!("reset-credentials-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("local.sqlite");
        let initial = LocalSnapshotStore::open_path(&database).await.unwrap();
        let id = Uuid::new_v4();
        insert_source(&initial, id).await.unwrap();
        for statement in [
            "DROP TRIGGER block_pending_credential_restore",
            "DROP TABLE pending_credential_deletions",
            "DELETE FROM local_schema_migrations WHERE version > 21",
            "PRAGMA user_version = 21",
        ] {
            sqlx::query(statement).execute(&initial.pool).await.unwrap();
        }
        initial.close().await;
        let store = LocalSnapshotStore::open_path(&database).await.unwrap();
        assert!(database.with_extension("pre-v21.bak").exists());
        let columns: Vec<String> = sqlx::query_scalar(
            "SELECT name FROM pragma_table_info('pending_credential_deletions')",
        )
        .fetch_all(&store.pool)
        .await
        .unwrap();
        assert_eq!(columns, ["account_id", "kind"]);
        sqlx::query("CREATE TRIGGER fail_reset BEFORE DELETE ON data_sources BEGIN SELECT RAISE(ABORT, 'failed'); END")
            .execute(&store.pool).await.unwrap();
        assert!(store.factory_reset().await.is_err());
        assert!(
            store
                .pending_credential_deletions()
                .await
                .unwrap()
                .is_empty()
        );
        sqlx::query("DROP TRIGGER fail_reset")
            .execute(&store.pool)
            .await
            .unwrap();
        store.factory_reset().await.unwrap();
        assert_eq!(store.pending_credential_deletions().await.unwrap().len(), 5);
        store
            .acknowledge_credential_deletion(id, CredentialKind::Database)
            .await
            .unwrap();
        store.close().await;

        let reopened = LocalSnapshotStore::open_path(&database).await.unwrap();
        reopened.factory_reset().await.unwrap();
        let pending = reopened.pending_credential_deletions().await.unwrap();
        assert_eq!(pending.len(), 4);
        assert_eq!(pending[0], (id, CredentialKind::Ssh));
        assert!(
            reopened
                .credential_deletion_pending(id, CredentialKind::Ssh)
                .await
                .unwrap()
        );
        let err = insert_source(&reopened, id).await.unwrap_err();
        assert!(err.to_string().contains("Credential cleanup is pending"));
        assert_eq!(
            reopened.pending_credential_deletions().await.unwrap(),
            pending
        );
        for (_, kind) in pending {
            reopened
                .acknowledge_credential_deletion(id, kind)
                .await
                .unwrap();
        }
        insert_source(&reopened, id).await.unwrap();
        assert!(
            reopened
                .pending_credential_deletions()
                .await
                .unwrap()
                .is_empty()
        );
        reopened.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }
}
